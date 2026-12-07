/*
 * Stage 3C Plan & Reflections intelligence service (rule-first + optional AI track).
 * Aggregates open Markdown todos, sidecar keypoints, Thoughts, Instant Drafts,
 * inbox triage clusters, recent decisions/edit-ledger highlights, and AI reviews.
 */
'use strict';

const { buildOutline } = require('../note-edits');
const { getArticleAiConfig } = require('./article-ai-service');
const { normalizeSidecarList, resolveEffectiveStatus } = require('./metadata-org');

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_INBOX_DAYS = 3;
const STOP_WORDS = new Set([
    'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'into',
    'about', 'your', 'note', 'todo', 'done', 'item', 'list', 'http', 'https',
    '我们', '可以', '需要', '进行', '一个', '使用', '通过', '已经', '目前', '应该',
    '以及', '或者', '因为', '所以', '如果', '这个', '那个', '一些', '相关', '内容',
    '文章', '记录', '整理', '功能', '测试', '默认', '当前', '后续', '方案', '问题'
]);

const TASK_LINE_RE = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX/])\]\s+(.+)$/;

function cleanInlineMarkdown(text) {
    return String(text || '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/~~([^~]+)~~/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractArticleTasks(content) {
    const raw = String(content || '');
    const lines = raw.split(/\r?\n/);
    const outline = buildOutline(raw);
    const headingByLine = new Map();
    for (const h of outline) {
        if (Number.isInteger(h.line)) {
            headingByLine.set(h.line, {
                slug: h.id || '',
                title: cleanInlineMarkdown(h.text || '')
            });
        }
    }

    const todos = [];
    let currentSectionSlug = '';
    let currentSectionTitle = '';
    let inFence = false;
    let fenceChar = '';

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fenceMatch) {
            const ch = fenceMatch[1][0];
            if (!inFence) {
                inFence = true;
                fenceChar = ch;
            } else if (ch === fenceChar) {
                inFence = false;
                fenceChar = '';
            }
            continue;
        }
        if (inFence) continue;

        const heading = headingByLine.get(i);
        if (heading) {
            currentSectionSlug = heading.slug;
            currentSectionTitle = heading.title;
            continue;
        }

        const taskMatch = line.match(TASK_LINE_RE);
        if (!taskMatch) continue;
        const marker = taskMatch[1];
        if (marker === 'x' || marker === 'X') continue;
        const text = cleanInlineMarkdown(taskMatch[2]);
        if (!text) continue;
        todos.push({
            state: marker === '/' ? 'in_progress' : 'open',
            text: text.slice(0, 220),
            lineNumber: i + 1,
            sectionSlug: currentSectionSlug,
            sectionTitle: currentSectionTitle
        });
    }

    return todos;
}

function extractKeywords(text) {
    const clean = cleanInlineMarkdown(text).toLowerCase();
    const terms = new Set();

    // Latin words / identifiers (>= 3 chars)
    const latinMatches = clean.match(/[a-z0-9][a-z0-9_-]{2,24}/g) || [];
    for (const token of latinMatches) {
        if (/^\d+$/.test(token) || STOP_WORDS.has(token)) continue;
        terms.add(token);
    }

    // CJK runs -> 2-char and 3-char meaningful slices
    const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
        if (run.length <= 4) {
            if (!STOP_WORDS.has(run)) terms.add(run);
        }
        const limit = Math.min(run.length - 1, 16);
        for (let i = 0; i < limit; i += 1) {
            const bg = run.slice(i, i + 2);
            if (!STOP_WORDS.has(bg)) terms.add(bg);
        }
    }

    return terms;
}

function matchesProjectFilter(itemProjects, projectFilter) {
    if (!projectFilter) return true;
    const list = Array.isArray(itemProjects) ? itemProjects : [];
    return list.some(p => String(p || '').toLowerCase() === projectFilter);
}

function normalizeProjectFilter(raw) {
    return String(raw || '').trim().replace(/^#/, '').toLowerCase();
}

function collectAllProjects(notepads, canvases, thoughts) {
    const counts = new Map();
    const bump = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const p of arr) {
            const clean = String(p || '').trim();
            if (!clean) continue;
            const key = clean.toLowerCase();
            const existing = counts.get(key);
            if (existing) existing.count += 1;
            else counts.set(key, { name: clean, count: 1 });
        }
    };
    for (const n of notepads) bump(n.projects);
    for (const c of canvases) bump(c.projects);
    for (const t of thoughts) bump(t.projects);
    return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Aggregate Plan snapshot: open Markdown todos, todo keypoints, open Thoughts,
 * and active Instant Drafts grouped by #project.
 */
async function buildPlanSnapshot({ storage, project = '' } = {}) {
    const projectFilter = normalizeProjectFilter(project);

    const [notepadsMeta, canvasesMeta, thoughtsRaw, draftsRaw] = await Promise.all([
        storage.readNotepadsMeta(),
        storage.readCanvasesMeta(),
        storage.readThoughts(),
        storage.readInstantDrafts()
    ]);

    const notepads = Array.isArray(notepadsMeta?.notepads) ? notepadsMeta.notepads : [];
    const canvases = Array.isArray(canvasesMeta?.canvases) ? canvasesMeta.canvases : [];
    const thoughts = Array.isArray(thoughtsRaw) ? thoughtsRaw : [];
    const drafts = Array.isArray(draftsRaw) ? draftsRaw : [];

    const availableProjects = collectAllProjects(notepads, canvases, thoughts);
    const activeNotes = notepads.filter(n => n && String(n.status || 'active').toLowerCase() !== 'archived');

    const articleTodos = [];
    const keypointTodos = [];

    await Promise.all(activeNotes.map(async (note) => {
        if (!matchesProjectFilter(note.projects, projectFilter)) return;
        const [content, kpSidecar] = await Promise.all([
            storage.readNoteContent(note).catch(() => ''),
            storage.readNoteKeypoints(note.id).catch(() => null)
        ]);
        const noteProjects = Array.isArray(note.projects) ? note.projects : [];
        const updatedAt = Number(note.updatedAt || note.createdAt || 0);

        const extracted = extractArticleTasks(content);
        for (const task of extracted) {
            articleTodos.push({
                id: `nt_${note.id}_${task.lineNumber}`,
                source: 'article_todo',
                state: task.state,
                text: task.text,
                noteId: note.id,
                noteName: note.name || note.id,
                sectionSlug: task.sectionSlug,
                sectionTitle: task.sectionTitle,
                lineNumber: task.lineNumber,
                projects: noteProjects,
                updatedAt
            });
        }

        const kpItems = Array.isArray(kpSidecar?.keypoints) ? kpSidecar.keypoints : [];
        for (const kp of kpItems) {
            if (String(kp?.role || '').toLowerCase() !== 'todo') continue;
            keypointTodos.push({
                id: `kp_${note.id}_${kp.id}`,
                keypointId: kp.id,
                source: 'keypoint_todo',
                state: 'open',
                text: String(kp.label || kp.quote || '').trim().slice(0, 220),
                quote: String(kp.quote || '').trim().slice(0, 160),
                noteId: note.id,
                noteName: note.name || note.id,
                sectionSlug: kp.sectionSlug || '',
                projects: noteProjects,
                updatedAt: Number(kp.updatedAt || kp.createdAt || updatedAt)
            });
        }
    }));

    const openThoughts = [];
    for (const t of thoughts) {
        if (!t || t.completed) continue;
        if (String(t.status || 'active').toLowerCase() === 'archived') continue;
        if (!matchesProjectFilter(t.projects, projectFilter)) continue;
        const openSubs = (Array.isArray(t.subItems) ? t.subItems : [])
            .filter(sub => sub && !sub.completed && String(sub.text || '').trim());
        const text = cleanInlineMarkdown(t.text || '');
        if (!text && openSubs.length === 0) continue;
        openThoughts.push({
            id: `th_${t.id}`,
            thoughtId: t.id,
            source: 'thought',
            state: t.pinned ? 'in_progress' : 'open',
            text: (text || openSubs[0].text).slice(0, 220),
            subTasksOpen: openSubs.length,
            tags: Array.isArray(t.tags) ? t.tags : [],
            projects: Array.isArray(t.projects) ? t.projects : [],
            pinned: Boolean(t.pinned),
            updatedAt: Number(t.updatedAt || t.createdAt || 0)
        });
    }

    const todayDrafts = [];
    if (!projectFilter) {
        for (const d of drafts) {
            const text = cleanInlineMarkdown(d?.text || '');
            if (!text) continue;
            todayDrafts.push({
                id: `dr_${d.id}`,
                draftId: d.id,
                source: 'today_draft',
                state: 'open',
                text: text.slice(0, 200),
                day: d.day || '',
                projects: [],
                updatedAt: Number(d.updatedAt || d.createdAt || 0)
            });
        }
    }

    articleTodos.sort((a, b) => {
        if (a.state !== b.state) return a.state === 'in_progress' ? -1 : 1;
        return (b.updatedAt - a.updatedAt) || (a.lineNumber - b.lineNumber);
    });
    keypointTodos.sort((a, b) => b.updatedAt - a.updatedAt);
    openThoughts.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.updatedAt - a.updatedAt));
    todayDrafts.sort((a, b) => b.updatedAt - a.updatedAt);

    // Group all actionable items by #project
    const groupMap = new Map();
    const pushToGroup = (item) => {
        const primaryProject = Array.isArray(item.projects) && item.projects.length > 0
            ? item.projects[0]
            : '';
        const key = primaryProject ? primaryProject.toLowerCase() : '__unassigned__';
        if (!groupMap.has(key)) {
            groupMap.set(key, {
                project: primaryProject || null,
                label: primaryProject ? `#${primaryProject}` : '未归属项目',
                items: []
            });
        }
        groupMap.get(key).items.push(item);
    };

    for (const item of [...articleTodos, ...keypointTodos, ...openThoughts.slice(0, 40)]) {
        pushToGroup(item);
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => {
        if (a.project === null && b.project !== null) return 1;
        if (a.project !== null && b.project === null) return -1;
        return b.items.length - a.items.length;
    });

    const inProgressCount = articleTodos.filter(item => item.state === 'in_progress').length;

    return {
        generatedAt: Date.now(),
        projectFilter: projectFilter || null,
        availableProjects,
        stats: {
            openArticleTodos: articleTodos.length,
            inProgressArticleTodos: inProgressCount,
            keypointTodos: keypointTodos.length,
            openThoughts: openThoughts.length,
            todayDrafts: todayDrafts.length
        },
        groups,
        articleTodos,
        keypointTodos,
        openThoughts: openThoughts.slice(0, 60),
        todayDrafts: todayDrafts.slice(0, 20)
    };
}

/**
 * Build deterministic rule-based clustering across inbox / unorganized items
 * using shared tags, project matches, and keyword overlap (zero LLM needed).
 */
function buildRuleClusters({ notepads, canvases, thoughts, availableProjects }) {
    const projectNames = new Set(availableProjects.map(p => p.name.toLowerCase()));
    const candidates = [];

    for (const n of notepads) {
        if (String(n.status || 'active').toLowerCase() === 'archived') continue;
        const isInboxOrUnassigned = String(n.status || 'active').toLowerCase() === 'inbox'
            || !Array.isArray(n.projects) || n.projects.length === 0;
        if (!isInboxOrUnassigned) continue;
        candidates.push({
            domain: 'notepad',
            id: n.id,
            title: n.name || n.id,
            status: n.status || 'active',
            projects: Array.isArray(n.projects) ? n.projects : [],
            tags: Array.isArray(n.tags) ? n.tags : [],
            keywords: extractKeywords(`${n.name || ''} ${(n.tags || []).join(' ')}`),
            updatedAt: Number(n.updatedAt || n.createdAt || 0)
        });
    }

    for (const c of canvases) {
        if (String(c.status || 'active').toLowerCase() === 'archived') continue;
        const isInboxOrUnassigned = String(c.status || 'active').toLowerCase() === 'inbox'
            || !Array.isArray(c.projects) || c.projects.length === 0;
        if (!isInboxOrUnassigned) continue;
        candidates.push({
            domain: 'canvas',
            id: c.id,
            title: c.name || c.id,
            status: c.status || 'active',
            projects: Array.isArray(c.projects) ? c.projects : [],
            tags: Array.isArray(c.tags) ? c.tags : [],
            keywords: extractKeywords(`${c.name || ''} ${(c.tags || []).join(' ')}`),
            updatedAt: Number(c.updatedAt || c.createdAt || 0)
        });
    }

    for (const t of thoughts.slice(0, 120)) {
        if (!t || t.completed) continue;
        if (String(t.status || 'active').toLowerCase() === 'archived') continue;
        if (Array.isArray(t.projects) && t.projects.length > 0) continue;
        const text = cleanInlineMarkdown(t.text || '');
        if (!text) continue;
        candidates.push({
            domain: 'thought',
            id: t.id,
            title: text.slice(0, 68),
            status: t.status || 'active',
            projects: [],
            tags: Array.isArray(t.tags) ? t.tags : [],
            keywords: extractKeywords(`${text} ${(t.tags || []).join(' ')}`),
            updatedAt: Number(t.updatedAt || t.createdAt || 0)
        });
    }

    const clusters = [];
    const clusteredKeys = new Set();
    const usedClusterNames = new Set();

    // Pass 1: Shared tag clusters
    const byTag = new Map();
    for (const item of candidates) {
        for (const rawTag of item.tags) {
            const clean = String(rawTag || '').trim().replace(/^#/, '');
            if (!clean) continue;
            const key = clean.toLowerCase();
            if (!byTag.has(key)) byTag.set(key, { tag: clean, items: [] });
            byTag.get(key).items.push(item);
        }
    }
    for (const group of byTag.values()) {
        if (group.items.length < 2) continue;
        const uniqueItems = group.items.slice(0, 8);
        for (const it of uniqueItems) clusteredKeys.add(`${it.domain}:${it.id}`);
        usedClusterNames.add(group.tag.toLowerCase());
        clusters.push({
            id: `cluster_tag_${group.tag.toLowerCase()}`,
            reason: `共享标签 #${group.tag}`,
            suggestedProject: group.tag,
            existingProject: projectNames.has(group.tag.toLowerCase()),
            items: uniqueItems.map(({ keywords: _kw, ...rest }) => rest)
        });
    }

    // Pass 2: Shared keyword overlap among remaining unclustered items
    const remaining = candidates.filter(c => !clusteredKeys.has(`${c.domain}:${c.id}`));
    const termBuckets = new Map();
    for (const item of remaining) {
        for (const term of item.keywords) {
            if (term.length < 2) continue;
            if (usedClusterNames.has(term.toLowerCase())) continue;
            if (!termBuckets.has(term)) termBuckets.set(term, []);
            termBuckets.get(term).push(item);
        }
    }

    const sortedTerms = Array.from(termBuckets.entries())
        .filter(([, list]) => list.length >= 2)
        .sort((a, b) => b[1].length - a[1].length || b[0].length - a[0].length);

    for (const [term, list] of sortedTerms) {
        if (clusters.length >= 6) break;
        if (usedClusterNames.has(term.toLowerCase())) continue;
        const fresh = list.filter(it => !clusteredKeys.has(`${it.domain}:${it.id}`));
        if (fresh.length < 2) continue;
        const picked = fresh.slice(0, 6);
        for (const it of picked) clusteredKeys.add(`${it.domain}:${it.id}`);
        usedClusterNames.add(term.toLowerCase());
        clusters.push({
            id: `cluster_kw_${term}`,
            reason: `主题关键词「${term}」相近`,
            suggestedProject: term.slice(0, 24),
            existingProject: projectNames.has(term.toLowerCase()),
            items: picked.map(({ keywords: _kw, ...rest }) => rest)
        });
    }

    return clusters.slice(0, 6);
}

/**
 * Aggregate Reflections & Inbox Triage snapshot:
 * inbox items, rule-based clusters, recent decisions, recent human/AI edit-ledger
 * activity, and stale/pending reminders.
 */
async function buildReflectionsSnapshot({ storage, days = 14, project = '' } = {}) {
    const windowDays = Math.min(90, Math.max(1, Number(days) || 14));
    const cutoffTs = Date.now() - windowDays * DAY_MS;
    const staleInboxCutoff = Date.now() - STALE_INBOX_DAYS * DAY_MS;
    const projectFilter = normalizeProjectFilter(project);

    const [notepadsMeta, canvasesMeta, thoughtsRaw, allPendingProposals] = await Promise.all([
        storage.readNotepadsMeta(),
        storage.readCanvasesMeta(),
        storage.readThoughts(),
        storage.listProposals({ status: 'pending' }).catch(() => [])
    ]);

    const notepads = Array.isArray(notepadsMeta?.notepads) ? notepadsMeta.notepads : [];
    const canvases = Array.isArray(canvasesMeta?.canvases) ? canvasesMeta.canvases : [];
    const thoughts = Array.isArray(thoughtsRaw) ? thoughtsRaw : [];
    const pendingProposals = Array.isArray(allPendingProposals) ? allPendingProposals : [];
    const availableProjects = collectAllProjects(notepads, canvases, thoughts);

    // 1. Inbox items (articles + canvases explicitly in inbox, plus unorganized recent thoughts)
    const inboxItems = [];
    for (const n of notepads) {
        if (String(n.status || 'active').toLowerCase() !== 'inbox') continue;
        if (!matchesProjectFilter(n.projects, projectFilter)) continue;
        const ts = Number(n.updatedAt || n.createdAt || 0);
        inboxItems.push({
            domain: 'notepad',
            id: n.id,
            title: n.name || n.id,
            docType: n.type || 'scratch',
            projects: Array.isArray(n.projects) ? n.projects : [],
            tags: Array.isArray(n.tags) ? n.tags : [],
            updatedAt: ts,
            stale: ts > 0 && ts < staleInboxCutoff
        });
    }
    for (const c of canvases) {
        if (String(c.status || 'active').toLowerCase() !== 'inbox') continue;
        if (!matchesProjectFilter(c.projects, projectFilter)) continue;
        const ts = Number(c.updatedAt || c.createdAt || 0);
        inboxItems.push({
            domain: 'canvas',
            id: c.id,
            title: c.name || c.id,
            docType: c.type || 'freeform',
            projects: Array.isArray(c.projects) ? c.projects : [],
            tags: Array.isArray(c.tags) ? c.tags : [],
            updatedAt: ts,
            stale: ts > 0 && ts < staleInboxCutoff
        });
    }
    if (!projectFilter) {
        for (const t of thoughts) {
            if (!t || t.completed) continue;
            if (String(t.status || 'active').toLowerCase() === 'archived') continue;
            const hasProject = Array.isArray(t.projects) && t.projects.length > 0;
            const isInbox = String(t.status || '').toLowerCase() === 'inbox' || !hasProject;
            if (!isInbox) continue;
            const text = cleanInlineMarkdown(t.text || '');
            if (!text) continue;
            const ts = Number(t.updatedAt || t.createdAt || 0);
            inboxItems.push({
                domain: 'thought',
                id: t.id,
                title: text.slice(0, 88),
                docType: 'thought',
                projects: [],
                tags: Array.isArray(t.tags) ? t.tags : [],
                updatedAt: ts,
                stale: ts > 0 && ts < staleInboxCutoff
            });
            if (inboxItems.filter(i => i.domain === 'thought').length >= 12) break;
        }
    }
    inboxItems.sort((a, b) => b.updatedAt - a.updatedAt);

    // 2. Recent decisions & edit-ledger highlights across active notes
    const activeNotes = notepads.filter(n => n && String(n.status || 'active').toLowerCase() !== 'archived');
    const decisions = [];
    const recentActivity = [];
    let aiEditCount = 0;
    let humanEditCount = 0;

    await Promise.all(activeNotes.map(async (note) => {
        if (!matchesProjectFilter(note.projects, projectFilter)) return;
        const [kpSidecar, ledger] = await Promise.all([
            storage.readNoteKeypoints(note.id).catch(() => null),
            storage.readEditLedger('notepad', note.id).catch(() => null)
        ]);
        const kpItems = Array.isArray(kpSidecar?.keypoints) ? kpSidecar.keypoints : [];
        for (const kp of kpItems) {
            const role = String(kp?.role || '').toLowerCase();
            if (role !== 'decision' && role !== 'keypoint') continue;
            const ts = Number(kp.updatedAt || kp.createdAt || note.updatedAt || 0);
            decisions.push({
                id: `dec_${note.id}_${kp.id}`,
                role,
                label: String(kp.label || '').trim() || String(kp.quote || '').slice(0, 60),
                quote: String(kp.quote || '').trim().slice(0, 140),
                noteId: note.id,
                noteName: note.name || note.id,
                sectionSlug: kp.sectionSlug || '',
                projects: Array.isArray(note.projects) ? note.projects : [],
                updatedAt: ts
            });
        }

        const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
        for (const entry of entries) {
            const ts = Number(entry?.createdAt || 0);
            if (ts < cutoffTs) continue;
            const actorKind = String(entry.actor || '').startsWith('agent:') ? 'agent' : 'human';
            if (actorKind === 'agent') aiEditCount += 1;
            else humanEditCount += 1;
            recentActivity.push({
                id: entry.id || `${note.id}_${entry.version}`,
                noteId: note.id,
                noteName: note.name || note.id,
                actor: entry.actor || 'human',
                actorKind,
                opType: entry.opType || 'edit',
                summary: String(entry.summary || entry.opType || '更新正文').slice(0, 140),
                sectionSlug: entry.sectionSlug || '',
                baseVersion: entry.baseVersion ?? null,
                version: entry.version,
                reverted: Boolean(entry.revertedAt),
                createdAt: ts
            });
        }
    }));

    decisions.sort((a, b) => {
        if (a.role !== b.role) return a.role === 'decision' ? -1 : 1;
        return b.updatedAt - a.updatedAt;
    });
    recentActivity.sort((a, b) => b.createdAt - a.createdAt);

    // 3. Rule-based clusters
    const clusters = buildRuleClusters({ notepads, canvases, thoughts, availableProjects });

    // 4. Actionable reminders & pending AI proposal details
    const noteNameById = new Map(notepads.map(n => [n.id, n.name || n.id]));
    const pendingProposalItems = pendingProposals.slice(0, 20).map(p => ({
        id: p.id,
        noteId: p.noteId || p.targetId || '',
        noteName: noteNameById.get(p.noteId || p.targetId) || p.noteId || p.targetId || '未命名文章',
        actor: p.actor || 'agent',
        summary: String(p.summary || 'AI 建议修改').slice(0, 160),
        sectionSlug: p.sectionSlug || '',
        createdAt: Number(p.createdAt || 0)
    }));

    const reminders = [];
    if (pendingProposals.length > 0) {
        const firstNoteId = pendingProposalItems[0]?.noteId || '';
        reminders.push({
            id: 'rem_pending_proposals',
            severity: 'attention',
            kind: 'pending_proposals',
            title: `${pendingProposals.length} 条 AI 修改提案待你确认`,
            detail: `涉及「${noteNameById.get(firstNoteId) || firstNoteId}」${pendingProposals.length > 1 ? '等文档' : ''}`,
            target: { domain: 'notepad', id: firstNoteId, tab: 'proposals' }
        });
    }
    const staleInboxCount = inboxItems.filter(i => i.stale).length;
    if (staleInboxCount > 0) {
        reminders.push({
            id: 'rem_stale_inbox',
            severity: 'info',
            kind: 'stale_inbox',
            title: `${staleInboxCount} 条收件箱条目超过 ${STALE_INBOX_DAYS} 天未归类`,
            detail: '可一键归入 #项目、移入活跃或归档保持清爽'
        });
    }
    if (clusters.length > 0) {
        reminders.push({
            id: 'rem_clusters',
            severity: 'tip',
            kind: 'clusters_found',
            title: `发现 ${clusters.length} 组主题相近的未归类内容`,
            detail: `建议优先整理「#${clusters[0].suggestedProject}」（${clusters[0].items.length} 条）`
        });
    }

    const aiCfg = getArticleAiConfig();

    return {
        generatedAt: Date.now(),
        windowDays,
        projectFilter: projectFilter || null,
        availableProjects,
        aiAvailable: Boolean(aiCfg.enabled && aiCfg.baseUrl && aiCfg.models?.length),
        stats: {
            inboxCount: inboxItems.length,
            staleInboxCount,
            clusterCount: clusters.length,
            decisionCount: decisions.length,
            pendingProposalsCount: pendingProposals.length,
            aiEditCount,
            humanEditCount
        },
        reminders,
        pendingProposals: pendingProposalItems,
        inbox: inboxItems.slice(0, 30),
        clusters,
        decisions: decisions.slice(0, 20),
        recentActivity: recentActivity.slice(0, 40)
    };
}

/**
 * Apply a 1-click triage mutation (activate / archive / assign_project)
 * across notepad, canvas, or thought using each domain's dedicated write lock.
 */
async function applyTriageAction({ storage, domain, id, action, project = '' } = {}) {
    const cleanDomain = String(domain || '').trim().toLowerCase();
    const cleanId = String(id || '').trim();
    const cleanAction = String(action || '').trim().toLowerCase();
    const cleanProject = String(project || '').trim().replace(/^#/, '').slice(0, 48);

    if (!cleanId) {
        const err = new Error('Target id is required');
        err.statusCode = 400;
        throw err;
    }
    if (!['activate', 'archive', 'assign_project'].includes(cleanAction)) {
        const err = new Error('Unsupported triage action');
        err.statusCode = 400;
        throw err;
    }
    if (cleanAction === 'assign_project' && !cleanProject) {
        const err = new Error('Project name is required for assign_project');
        err.statusCode = 400;
        throw err;
    }

    const now = Date.now();

    if (cleanDomain === 'notepad') {
        return storage.withNotepadWriteLock(async () => {
            const meta = await storage.readNotepadsMeta();
            const list = Array.isArray(meta?.notepads) ? meta.notepads : [];
            const idx = list.findIndex(n => n && n.id === cleanId);
            if (idx === -1) {
                const err = new Error('Notepad not found');
                err.statusCode = 404;
                throw err;
            }
            const next = { ...list[idx] };
            if (cleanAction === 'activate') {
                next.status = 'active';
            } else if (cleanAction === 'archive') {
                next.status = 'archived';
            } else if (cleanAction === 'assign_project') {
                next.projects = normalizeSidecarList([...(next.projects || []), cleanProject]);
                if (resolveEffectiveStatus(next) === 'inbox') next.status = 'active';
            }
            next.updatedAt = now;
            next.version = (Number(next.version) || 1) + 1;
            list[idx] = next;
            await storage.saveNotepadsMeta({ ...meta, notepads: list });
            return { domain: 'notepad', item: next };
        });
    }

    if (cleanDomain === 'canvas') {
        return storage.withCanvasWriteLock(async () => {
            const meta = await storage.readCanvasesMeta();
            const list = Array.isArray(meta?.canvases) ? meta.canvases : [];
            const idx = list.findIndex(c => c && c.id === cleanId);
            if (idx === -1) {
                const err = new Error('Canvas not found');
                err.statusCode = 404;
                throw err;
            }
            const next = { ...list[idx] };
            if (cleanAction === 'activate') {
                next.status = 'active';
            } else if (cleanAction === 'archive') {
                next.status = 'archived';
            } else if (cleanAction === 'assign_project') {
                next.projects = normalizeSidecarList([...(next.projects || []), cleanProject]);
                if (String(next.status || 'active').toLowerCase() === 'inbox') next.status = 'active';
            }
            next.updatedAt = now;
            next.version = (Number(next.version) || 1) + 1;
            list[idx] = next;
            await storage.saveCanvasesMeta({ ...meta, canvases: list });
            return { domain: 'canvas', item: next };
        });
    }

    if (cleanDomain === 'thought') {
        return storage.withThoughtWriteLock(async () => {
            const thoughts = await storage.readThoughts();
            const idx = thoughts.findIndex(t => t && t.id === cleanId);
            if (idx === -1) {
                const err = new Error('Thought not found');
                err.statusCode = 404;
                throw err;
            }
            const next = { ...thoughts[idx] };
            if (cleanAction === 'activate') {
                next.status = 'active';
            } else if (cleanAction === 'archive') {
                next.status = 'archived';
            } else if (cleanAction === 'assign_project') {
                next.projects = normalizeSidecarList([...(next.projects || []), cleanProject]);
                next.status = 'active';
            }
            next.updatedAt = now;
            next.version = (Number(next.version) || 1) + 1;
            thoughts[idx] = next;
            await storage.saveThoughts(thoughts);
            return { domain: 'thought', item: next };
        });
    }

    const err = new Error('Unsupported triage domain (expected notepad, canvas, or thought)');
    err.statusCode = 400;
    throw err;
}

/**
 * Optional AI track: generate a concise periodic reflection & inbox organization
 * memo from the compact rule snapshot (low token cost, never reads full bodies).
 */
async function generateReflectionAiSummary({ storage, days = 14, project = '', mode = 'chat' } = {}) {
    const cfg = getArticleAiConfig();
    if (!cfg.enabled || !cfg.baseUrl || !cfg.models?.length) {
        const err = new Error('当前环境未配置 AI 模型（AI_BASE_URL / AI_API_KEY），规则聚类与收件箱整理仍可离线使用。');
        err.statusCode = 503;
        err.code = 'AI_NOT_CONFIGURED';
        throw err;
    }

    const [plan, reflections] = await Promise.all([
        buildPlanSnapshot({ storage, project }),
        buildReflectionsSnapshot({ storage, days, project })
    ]);

    const modelEntry = cfg.models.find(m => m.key === mode) || cfg.models[0];
    const modelId = modelEntry.id;

    const compactContext = {
        windowDays: reflections.windowDays,
        projectFilter: reflections.projectFilter,
        planStats: plan.stats,
        topOpenTodos: plan.articleTodos.slice(0, 12).map(t => ({
            state: t.state,
            text: t.text,
            note: t.noteName,
            projects: t.projects
        })),
        keypointTodos: plan.keypointTodos.slice(0, 8).map(t => ({
            text: t.text,
            note: t.noteName
        })),
        inboxSample: reflections.inbox.slice(0, 12).map(i => ({
            domain: i.domain,
            title: i.title,
            tags: i.tags,
            stale: i.stale
        })),
        ruleClusters: reflections.clusters.map(c => ({
            reason: c.reason,
            suggestedProject: c.suggestedProject,
            titles: c.items.map(it => it.title)
        })),
        recentDecisions: reflections.decisions.slice(0, 8).map(d => ({
            role: d.role,
            label: d.label,
            note: d.noteName
        })),
        recentRevisions: reflections.recentActivity.slice(0, 10).map(a => ({
            note: a.noteName,
            actor: a.actorKind,
            summary: a.summary
        }))
    };

    const messages = [
        {
            role: 'system',
            content: [
                '你是 DumbPad 用户的个人知识反思与整理助手。',
                '请基于以下紧凑的工作区规则快照，输出一份简洁、可执行、克制的中文 Markdown 周期复盘：',
                '1. **本期推进与决策亮点**（2-4 条，引用具体文档或决策名）',
                '2. **下阶段优先行动建议**（从待办与进行中任务里挑出最值得优先收尾的 3-5 项）',
                '3. **收件箱与主题聚类整理建议**（结合规则聚类，建议归入哪些 `#项目` 或归档哪些过时项）',
                '要求：只依据提供的事实，不编造不存在的文档或任务，控制在 450 字以内。'
            ].join('\n')
        },
        {
            role: 'user',
            content: JSON.stringify(compactContext, null, 2)
        }
    ];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
        const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {})
            },
            body: JSON.stringify({
                model: modelId,
                messages,
                temperature: 0.35,
                max_tokens: 1400
            }),
            signal: controller.signal
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const err = new Error(data?.error?.message || `AI 请求失败 (${response.status})`);
            err.statusCode = 502;
            throw err;
        }
        const summary = String(data?.choices?.[0]?.message?.content || '').trim();
        return {
            model: modelId,
            windowDays: reflections.windowDays,
            projectFilter: reflections.projectFilter,
            summary: summary || '暂未生成复盘内容。',
            usage: data?.usage || null,
            generatedAt: Date.now()
        };
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    extractArticleTasks,
    extractKeywords,
    buildPlanSnapshot,
    buildReflectionsSnapshot,
    applyTriageAction,
    generateReflectionAiSummary
};
