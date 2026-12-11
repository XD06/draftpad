/**
 * 内置文章 AI 助手右侧面板控制器（懒加载 ESM 模块，不进入首屏静态导入图）。
 * 支持真流式 SSE 增量渲染、完整安全 Markdown（引用/代码块/表格/链接/列表）、
 * 滚动位置保持、按文章 localStorage 持久化、Exa 联网工具开关与提案/关键点内嵌卡片。
 */
import { renderAiBrandIconHtml } from './ai-brand-icons.js';

const SESSIONS_STORAGE_KEY = 'dumbpad_article_ai_sessions_v1';
const PREFS_STORAGE_KEY = 'dumbpad_article_ai_prefs_v1';
const MAX_PERSISTED_NOTES = 20;
const MAX_TURNS_PER_NOTE = 30;

// Normalized currentColor linear SVGs selected via iconfont-api
const ICON_TAG_SVG = '<svg width="14" height="14" viewBox="29.51 4.01 990.48 990.48" fill="currentColor" aria-hidden="true"><path d="M842.666667 85.333333A96 96 0 0 1 938.666667 181.333333v233.045334a138.666667 138.666667 0 0 1-40.618667 98.048l-362.666667 362.794666a138.88 138.88 0 0 1-196.138666 0.042667L148.864 685.226667a138.666667 138.666667 0 0 1-0.170667-196.096l362.666667-363.093334a138.666667 138.666667 0 0 1 98.133333-40.661333h233.173334z m0 64h-233.216c-19.797333 0-38.826667 7.893333-52.821334 21.888l-363.178666 363.648a74.666667 74.666667 0 0 0 0.64 105.045334l190.336 190.037333a74.88 74.88 0 0 0 105.685333 0l362.666667-362.794667a74.666667 74.666667 0 0 0 21.888-52.778666V181.333333a32 32 0 0 0-32-32zM725.333333 234.752a64 64 0 1 1 0 128 64 64 0 0 1 0-128z"/></svg>';
const ICON_GLOBE_SVG = '<svg width="14" height="14" viewBox="-21.33 -21.33 1066.67 1066.67" fill="currentColor" aria-hidden="true"><path d="M923.3 338.22c-22.52-53.23-54.74-101.03-95.78-142.07-41.04-41.04-88.84-73.27-142.07-95.78-54.79-23.18-112.95-34.99-172.88-35.14-0.19 0-0.38-0.01-0.57-0.01h-0.56c-60.33 0-118.87 11.82-174 35.14-53.23 22.52-101.03 54.74-142.07 95.78-41.04 41.04-73.27 88.84-95.78 142.07-23.32 55.13-35.14 113.67-35.14 174s11.82 118.87 35.14 174c22.52 53.23 54.74 101.03 95.78 142.07 41.04 41.04 88.84 73.27 142.07 95.78 55.13 23.32 113.67 35.14 174 35.14h0.56c0.19 0 0.38-0.01 0.57-0.01 59.93-0.15 118.09-11.96 172.87-35.13 53.23-22.52 101.03-54.74 142.07-95.78 41.04-41.04 73.27-88.84 95.78-142.07 23.32-55.13 35.14-113.67 35.14-174s-11.81-118.86-35.13-173.99z m-411.16 557h-0.24c-37.51-0.06-76.37-37.59-106.63-102.98-9.28-20.06-17.42-41.97-24.38-65.34 41.76 6.13 85.67 9.33 130.55 9.33 45.3 0 89.6-3.25 131.71-9.5-6.97 23.44-15.13 45.4-24.43 65.51-30.24 65.36-69.08 102.88-106.58 102.98z m-0.7-223c-51.13 0-100.65-4.39-146.57-12.75-8.44-46.1-12.87-95.87-12.87-147.25s4.43-101.14 12.88-147.25c45.91-8.36 95.44-12.75 146.57-12.75 51.55 0 101.48 4.46 147.72 12.96 8.42 46.04 12.84 95.74 12.84 147.04s-4.42 100.99-12.84 147.04c-46.24 8.5-96.17 12.96-147.73 12.96z m-214-28.69c-23.62-7-45.76-15.21-66.01-24.58-65.45-30.28-102.99-69.18-102.99-106.72 0-37.54 37.54-76.44 102.99-106.72 20.25-9.37 42.38-17.58 66.01-24.58-6.21 41.99-9.44 86.15-9.44 131.3s3.23 89.31 9.44 131.3z m214.47-514.3h0.24c37.5 0.09 76.34 37.62 106.58 102.98 9.3 20.11 17.46 42.07 24.43 65.51-42.11-6.24-86.41-9.5-131.71-9.5-44.88 0-88.79 3.19-130.55 9.33 6.96-23.37 15.1-45.28 24.38-65.34 30.25-65.4 69.11-102.92 106.63-102.98z m214.7 252.04c23.19 6.93 44.93 15.02 64.84 24.23 65.45 30.28 102.99 69.18 102.99 106.72 0 37.54-37.54 76.44-102.99 106.72-19.92 9.21-41.66 17.31-64.84 24.23 6.17-41.88 9.39-85.93 9.39-130.96s-3.22-89.06-9.39-130.94z m142.61-5.78c-15.16-10.01-32.15-19.4-50.89-28.07-31.58-14.61-67.06-26.7-105.28-36.07-9.39-38.5-21.54-74.22-36.25-106.01-8.61-18.62-17.94-35.51-27.88-50.6 101.03 38.99 181.52 119.62 220.3 220.75zM375.46 154.16c-10.08 15.24-19.54 32.32-28.26 51.18-14.67 31.71-26.79 67.34-36.18 105.72-38.67 9.41-74.55 21.59-106.46 36.35-18.74 8.67-35.72 18.06-50.89 28.07 38.97-101.62 120.06-182.56 221.79-221.32z m-221.79 494.8c15.16 10.01 32.15 19.4 50.89 28.07 31.91 14.76 67.79 26.95 106.46 36.35 9.38 38.39 21.51 74.02 36.18 105.72 8.72 18.86 18.18 35.94 28.26 51.18-101.73-38.76-182.82-119.69-221.79-221.32z m495.26 220.75c9.94-15.09 19.26-31.98 27.88-50.6 14.71-31.78 26.85-67.51 36.25-106.01 38.22-9.37 73.69-21.46 105.28-36.07 18.74-8.67 35.72-18.06 50.89-28.07-38.79 101.13-119.28 181.76-220.3 220.75z"/></svg>';
const ICON_SEND_SVG = '<svg width="14" height="14" viewBox="-24.61 -21.33 1066.67 1066.67" fill="currentColor" aria-hidden="true"><path d="M540.8 924.8 540.8 169.6l236.8 230.4c12.8 12.8 32 12.8 44.8 0 12.8-12.8 12.8-32 0-44.8l-291.2-284.8c0 0-3.2 0-3.2-3.2-3.2-3.2-3.2-3.2-6.4-3.2C518.4 64 515.2 64 512 64c0 0 0 0-3.2 0 0 0 0 0 0 0-3.2 0-9.6 0-12.8 3.2-3.2 3.2-6.4 3.2-9.6 6.4l-288 288c-6.4 6.4-9.6 16-9.6 22.4s3.2 16 9.6 22.4c12.8 12.8 32 12.8 44.8 0l233.6-233.6 0 755.2c0 19.2 12.8 32 32 32S540.8 944 540.8 924.8z"/></svg>';
const ICON_STOP_SVG = '<svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2.5"/></svg>';

const QUICK_PROMPTS = [
    {
        label: '提炼关键点',
        prompt: '请通读大纲与核心小节，提炼 2-3 条最值得标记的决策、事实或待办，并调用 suggest_keypoint 给出建议。'
    },
    {
        label: '结合项目资料补充',
        prompt: '请查阅同项目下的关联碎碎念和画布，看看有哪些尚未写进本文的要点；如有合适补充，请调用 propose_article_edit 生成带来源引用的修改提案。'
    },
    {
        label: '审校当前小节',
        prompt: '请只读取我当前聚焦的小节（若未聚焦则读取最核心一节），检查逻辑与文字表达；如有更清晰的改法，请生成修改提案。'
    },
    {
        label: '回顾近期修改脉络',
        prompt: '请查阅本文变更账本与历史提案，简洁总结最近谁在什么时候改了哪些内容、为什么改，以及有没有被拒绝过的提案。'
    }
];

function escapeHtml(value = '') {
    return String(value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[ch]);
}

function formatInlineMarkdown(rawLine = '') {
    // Extract inline code spans first so markers inside code are never formatted
    const codeTokens = [];
    let work = escapeHtml(rawLine).replace(/`([^`\n]+)`/g, (_m, code) => {
        const idx = codeTokens.length;
        codeTokens.push(`<code>${code}</code>`);
        return `\u0000CODE${idx}\u0000`;
    });

    // Safe http(s) links: [label](https://...)
    work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
        return `<a class="ai-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    work = work
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');

    return work.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeTokens[Number(idx)] || '');
}

function isTableDividerLine(line) {
    return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
    return trimmed.split('|').map(cell => formatInlineMarkdown(cell.trim()));
}

export function renderArticleAiMarkdown(text = '') {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const htmlBlocks = [];

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        // 1. Fenced code block (```lang ... ```)
        const fenceMatch = line.match(/^\s*```([A-Za-z0-9_+#.-]*)\s*$/);
        if (fenceMatch) {
            const lang = fenceMatch[1] || '';
            const codeLines = [];
            i += 1;
            while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
                codeLines.push(lines[i]);
                i += 1;
            }
            const langHead = lang ? `<div class="ai-md-code-lang">${escapeHtml(lang)}</div>` : '';
            htmlBlocks.push(
                `<div class="ai-md-code-block">${langHead}<pre class="ai-md-pre"><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`
            );
            continue;
        }

        // 2. Blockquote (> ...) — merge consecutive quote lines into one blockquote
        if (/^\s*>\s?/.test(line)) {
            const quoteLines = [];
            while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
                quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
                i += 1;
            }
            i -= 1;
            const innerHtml = quoteLines
                .map(ql => (ql.trim() === '' ? '<div class="ai-md-gap"></div>' : `<div>${formatInlineMarkdown(ql)}</div>`))
                .join('');
            htmlBlocks.push(`<blockquote class="ai-md-quote">${innerHtml}</blockquote>`);
            continue;
        }

        // 3. Markdown pipe table
        if (line.includes('|') && i + 1 < lines.length && isTableDividerLine(lines[i + 1])) {
            const headers = splitTableCells(line);
            const rows = [];
            i += 2;
            while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
                rows.push(splitTableCells(lines[i]));
                i += 1;
            }
            i -= 1;
            htmlBlocks.push(
                `<div class="ai-md-table-wrap"><table class="ai-md-table">` +
                `<thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead>` +
                `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody>` +
                `</table></div>`
            );
            continue;
        }

        // 4. Horizontal rule
        if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
            htmlBlocks.push('<hr class="ai-md-hr" />');
            continue;
        }

        // 5. Headings (# .. ####)
        const headingMatch = line.match(/^\s*(#{1,4})\s+(.+)$/);
        if (headingMatch) {
            htmlBlocks.push(`<div class="ai-md-h is-h${headingMatch[1].length}">${formatInlineMarkdown(headingMatch[2])}</div>`);
            continue;
        }

        // 6. Unordered list item (- / * / +)
        const ulMatch = line.match(/^(\s*)[-*+]\s+(.+)$/);
        if (ulMatch) {
            const indent = Math.min(2, Math.floor((ulMatch[1] || '').length / 2));
            htmlBlocks.push(`<div class="ai-md-li" style="padding-left:${4 + indent * 10}px;">• ${formatInlineMarkdown(ulMatch[2])}</div>`);
            continue;
        }

        // 7. Ordered list item (1. ...)
        const olMatch = line.match(/^(\s*)(\d+)\.\s+(.+)$/);
        if (olMatch) {
            const indent = Math.min(2, Math.floor((olMatch[1] || '').length / 2));
            htmlBlocks.push(`<div class="ai-md-oli" style="padding-left:${2 + indent * 10}px;"><span class="ai-md-ol-num">${olMatch[2]}.</span><span>${formatInlineMarkdown(olMatch[3])}</span></div>`);
            continue;
        }

        // 8. Blank line or normal paragraph line
        if (line.trim() === '') {
            htmlBlocks.push('<div class="ai-md-gap"></div>');
        } else {
            htmlBlocks.push(`<div>${formatInlineMarkdown(line)}</div>`);
        }
    }

    return htmlBlocks.join('');
}

function loadPersistedPrefs() {
    try {
        const raw = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || 'null');
        return raw && typeof raw === 'object' ? raw : {};
    } catch {
        return {};
    }
}

function savePersistedPrefs(prefs) {
    try {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
        // Ignore storage quota or private-mode errors
    }
}

function sanitizeTurnForStorage(turn) {
    if (!turn || typeof turn !== 'object') return null;
    if (turn.role === 'user') {
        return {
            role: 'user',
            content: String(turn.content || '').slice(0, 4000),
            quote: String(turn.quote || '').slice(0, 600)
        };
    }
    if (turn.role === 'assistant') {
        return {
            role: 'assistant',
            model: String(turn.model || ''),
            content: String(turn.content || '').slice(0, 12000),
            tools: Array.isArray(turn.tools)
                ? turn.tools.slice(0, 12).map(t => ({
                    name: String(t.name || ''),
                    label: String(t.label || ''),
                    status: t.status === 'running' ? 'error' : String(t.status || 'ok'),
                    summary: String(t.summary || '')
                }))
                : [],
            proposals: Array.isArray(turn.proposals)
                ? turn.proposals.slice(0, 8).map(p => ({ id: p.id, summary: p.summary }))
                : [],
            keypoints: Array.isArray(turn.keypoints) ? turn.keypoints.slice(0, 12) : [],
            usage: turn.usage || null,
            error: String(turn.error || ''),
            streaming: false
        };
    }
    return null;
}

function loadPersistedSessions() {
    const map = new Map();
    try {
        const raw = JSON.parse(localStorage.getItem(SESSIONS_STORAGE_KEY) || 'null');
        if (!raw || typeof raw !== 'object') return map;
        const order = Array.isArray(raw.order) ? raw.order : Object.keys(raw.sessions || {});
        const sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
        for (const noteId of order.slice(-MAX_PERSISTED_NOTES)) {
            const list = Array.isArray(sessions[noteId]) ? sessions[noteId] : [];
            const clean = list.map(sanitizeTurnForStorage).filter(Boolean).slice(-MAX_TURNS_PER_NOTE);
            if (clean.length) map.set(String(noteId), clean);
        }
    } catch {
        // Corrupted or unavailable storage degrades cleanly to empty history
    }
    return map;
}

function savePersistedSessions(map) {
    try {
        const entries = Array.from(map.entries())
            .filter(([k, list]) => k && k !== '_none' && Array.isArray(list) && list.length > 0)
            .slice(-MAX_PERSISTED_NOTES);
        const order = entries.map(([k]) => k);
        const sessions = {};
        for (const [k, list] of entries) {
            sessions[k] = list.slice(-MAX_TURNS_PER_NOTE).map(sanitizeTurnForStorage).filter(Boolean);
        }
        localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify({ order, sessions }));
    } catch {
        // Ignore storage quota errors
    }
}

export class ArticleAiPanel {
    constructor({
        paneEl,
        coauthorManager,
        getCurrentNotepad = () => null,
        getActiveSectionSlug = () => '',
        notify = () => {}
    }) {
        this.paneEl = paneEl;
        this.coauthorManager = coauthorManager;
        this.getCurrentNotepad = getCurrentNotepad;
        this.getActiveSectionSlug = getActiveSectionSlug;
        this.notify = notify;

        const prefs = loadPersistedPrefs();
        this.config = null;
        this.configLoaded = false;
        this.selectedModelTier = typeof prefs.selectedModelTier === 'string' ? prefs.selectedModelTier : 'chat';
        this.allowCrossProject = prefs.allowCrossProject !== false;
        this.allowWebSearch = prefs.allowWebSearch !== false;
        this.attachedQuote = '';
        this.running = false;
        this.clearArmed = false;
        this.clearArmTimer = null;
        this._renderedComposerNoteId = null;
        this.abortController = null;
        this.sessionsByNoteId = loadPersistedSessions();
        this.savedKeypointQuotes = new Set();
        this.streamRafId = null;
        this.pendingStreamPatch = null;

        this.bindEvents();
    }

    persistPrefs() {
        savePersistedPrefs({
            selectedModelTier: this.selectedModelTier,
            allowCrossProject: this.allowCrossProject,
            allowWebSearch: this.allowWebSearch
        });
    }

    persistSessions() {
        savePersistedSessions(this.sessionsByNoteId);
    }

    getSession(noteId) {
        const key = String(noteId || '_none');
        if (!this.sessionsByNoteId.has(key)) {
            this.sessionsByNoteId.set(key, []);
        } else {
            // Bump LRU recency
            const existing = this.sessionsByNoteId.get(key);
            this.sessionsByNoteId.delete(key);
            this.sessionsByNoteId.set(key, existing);
        }
        return this.sessionsByNoteId.get(key);
    }

    isKeypointSaved(noteId, quote) {
        if (!quote) return false;
        if (this.savedKeypointQuotes.has(`${noteId}:${quote}`)) return true;
        const liveKps = Array.isArray(this.coauthorManager?.keypoints) ? this.coauthorManager.keypoints : [];
        return liveKps.some(kp => kp && kp.quote === quote);
    }

    async ensureConfig() {
        if (this.configLoaded) return this.config;
        try {
            const res = await fetch('/api/article-ai/config', { cache: 'no-store', credentials: 'same-origin' });
            this.config = res.ok ? await res.json() : { enabled: false, models: [], webSearch: { available: true, provider: 'exa', hasApiKey: false } };
        } catch {
            this.config = { enabled: false, models: [], webSearch: { available: true, provider: 'exa', hasApiKey: false } };
        }
        this.configLoaded = true;
        if (this.config?.models?.length && !this.config.models.some(m => m.key === this.selectedModelTier)) {
            this.selectedModelTier = this.config.models[0].key;
        }
        return this.config;
    }

    async mount() {
        await this.ensureConfig();
        this.render('preserve');
    }

    attachSelection(quote) {
        this.attachedQuote = String(quote || '').trim().slice(0, 600);
        this.render('preserve');
        setTimeout(() => {
            this.paneEl?.querySelector('#coauthor-ai-input')?.focus?.();
        }, 30);
    }

    updateActiveSectionBadge(slug) {
        if (!this.paneEl || this.paneEl.hidden) return;
        const clean = String(slug || '').trim();
        const pill = this.paneEl.querySelector('.ai-ctx-section-pill');
        if (pill) {
            if (clean) {
                pill.textContent = `§ ${clean}`;
                pill.title = `当前聚焦小节：${clean}`;
                pill.hidden = false;
            } else {
                pill.hidden = true;
            }
        } else if (clean) {
            this.render('preserve');
        }
    }

    onNoteChanged() {
        this.attachedQuote = '';
        if (this.running) this.stop();
        if (this.paneEl && !this.paneEl.hidden) {
            this.render('bottom');
        }
    }

    stop() {
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        this.running = false;
        this.render('preserve');
    }

    bindEvents() {
        if (!this.paneEl) return;
        this.paneEl.addEventListener('click', (event) => {
            const modelBtn = event.target?.closest?.('[data-ai-model-tier]');
            if (modelBtn) {
                this.selectedModelTier = modelBtn.dataset.aiModelTier || 'chat';
                this.persistPrefs();
                this.render('preserve');
                return;
            }
            const crossToggleBtn = event.target?.closest?.('[data-ai-cross-toggle]');
            if (crossToggleBtn) {
                this.allowCrossProject = !this.allowCrossProject;
                this.persistPrefs();
                this.render('preserve');
                return;
            }
            const webToggleBtn = event.target?.closest?.('[data-ai-web-toggle]');
            if (webToggleBtn) {
                this.allowWebSearch = !this.allowWebSearch;
                this.persistPrefs();
                this.render('preserve');
                return;
            }
            const openDrawerBtn = event.target?.closest?.('[data-open-proposal-drawer]');
            if (openDrawerBtn) {
                this.coauthorManager.openProposalDrawer();
                return;
            }
            const clearBtn = event.target?.closest?.('[data-ai-clear-chat]');
            if (clearBtn) {
                if (!this.clearArmed) {
                    this.clearArmed = true;
                    clearTimeout(this.clearArmTimer);
                    clearBtn.textContent = '确认清空?';
                    clearBtn.classList.add('is-danger');
                    this.clearArmTimer = setTimeout(() => {
                        this.clearArmed = false;
                        if (clearBtn.isConnected) {
                            clearBtn.textContent = '清空';
                            clearBtn.classList.remove('is-danger');
                        }
                    }, 3000);
                    return;
                }
                this.clearArmed = false;
                clearTimeout(this.clearArmTimer);
                const pad = this.getCurrentNotepad();
                if (pad?.id) {
                    this.sessionsByNoteId.set(pad.id, []);
                    this.persistSessions();
                }
                this.attachedQuote = '';
                this.render('preserve');
                return;
            }
            const copyTurnBtn = event.target?.closest?.('[data-ai-copy-turn]');
            if (copyTurnBtn) {
                const pad = this.getCurrentNotepad();
                const session = pad?.id ? this.getSession(pad.id) : [];
                const turn = session[Number(copyTurnBtn.dataset.aiCopyTurn)];
                const text = String(turn?.content || '');
                if (!text) return;
                const copyOk = () => {
                    copyTurnBtn.classList.add('is-copied');
                    copyTurnBtn.textContent = '✓ 已复制';
                    setTimeout(() => {
                        if (copyTurnBtn.isConnected) {
                            copyTurnBtn.classList.remove('is-copied');
                            copyTurnBtn.textContent = '复制';
                        }
                    }, 1200);
                };
                if (navigator.clipboard?.writeText) {
                    navigator.clipboard.writeText(text).then(copyOk).catch(() => {
                        this.notify('复制失败，请手动复制', 'error', 2200);
                    });
                } else {
                    this.notify('当前环境不支持自动复制', 'error', 2200);
                }
                return;
            }
            const clearQuoteBtn = event.target?.closest?.('[data-ai-clear-quote]');
            if (clearQuoteBtn) {
                this.attachedQuote = '';
                this.render('preserve');
                return;
            }
            const quickBtn = event.target?.closest?.('[data-ai-quick-idx]');
            if (quickBtn) {
                const idx = Number(quickBtn.dataset.aiQuickIdx);
                const item = QUICK_PROMPTS[idx];
                if (item) void this.sendMessage(item.prompt);
                return;
            }
            const stopBtn = event.target?.closest?.('[data-ai-stop]');
            if (stopBtn) {
                this.stop();
                return;
            }
            const sendBtn = event.target?.closest?.('[data-ai-send]');
            if (sendBtn) {
                const input = this.paneEl.querySelector('#coauthor-ai-input');
                const val = input?.value?.trim() || '';
                if (val) {
                    if (input) input.value = '';
                    void this.sendMessage(val);
                }
                return;
            }
            const saveKpBtn = event.target?.closest?.('[data-ai-save-kp]');
            if (saveKpBtn) {
                void this.saveSuggestedKeypoint(saveKpBtn);
                return;
            }
            // Delegate embedded proposal card buttons back to CoauthorManager (preserving scroll!)
            const acceptBtn = event.target?.closest?.('[data-accept-proposal]');
            if (acceptBtn) {
                void this.coauthorManager.acceptProposal(acceptBtn.dataset.acceptProposal).then(() => this.render('preserve'));
                return;
            }
            const editBtn = event.target?.closest?.('[data-edit-proposal]');
            if (editBtn) {
                const pid = editBtn.dataset.editProposal;
                this.coauthorManager.editingProposalId = this.coauthorManager.editingProposalId === pid ? null : pid;
                this.render('preserve');
                return;
            }
            const cancelEditBtn = event.target?.closest?.('[data-cancel-edit-proposal]');
            if (cancelEditBtn) {
                this.coauthorManager.editingProposalId = null;
                this.render('preserve');
                return;
            }
            const confirmEditBtn = event.target?.closest?.('[data-confirm-edit-proposal]');
            if (confirmEditBtn) {
                const pid = confirmEditBtn.dataset.confirmEditProposal;
                const card = confirmEditBtn.closest('.coauthor-card');
                const editedText = card?.querySelector?.('[data-edit-proposal-input]')?.value;
                if (typeof editedText === 'string') {
                    void this.coauthorManager.acceptProposal(pid, { editedText }).then(() => this.render('preserve'));
                }
                return;
            }
            const rejectBtn = event.target?.closest?.('[data-reject-proposal]');
            if (rejectBtn) {
                void this.coauthorManager.rejectProposal(rejectBtn.dataset.rejectProposal).then(() => this.render('preserve'));
                return;
            }
            const citeBtn = event.target?.closest?.('[data-jump-citation-id]');
            if (citeBtn) {
                this.coauthorManager.jumpToCitation(citeBtn.dataset.jumpCitationType, citeBtn.dataset.jumpCitationId);
            }
        });

        this.paneEl.addEventListener('input', (event) => {
            if (event.target?.id === 'coauthor-ai-input') {
                const sendBtn = this.paneEl.querySelector('[data-ai-send]');
                if (sendBtn) {
                    const enabled = Boolean(this.config?.enabled);
                    sendBtn.disabled = !enabled || !event.target.value.trim();
                }
            }
        });

        this.paneEl.addEventListener('keydown', (event) => {
            if (event.target?.id === 'coauthor-ai-input' && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                const val = event.target.value.trim();
                if (val && !this.running) {
                    event.target.value = '';
                    void this.sendMessage(val);
                }
            }
        });
    }

    async saveSuggestedKeypoint(btn) {
        const pad = this.getCurrentNotepad();
        if (!pad?.id) return;
        const label = btn.dataset.kpLabel || '';
        const role = btn.dataset.kpRole || 'keypoint';
        const quote = btn.dataset.kpQuote || '';
        const sectionSlug = btn.dataset.kpSection || '';
        if (!quote) return;

        btn.disabled = true;
        try {
            const res = await fetch(`/api/notes/${encodeURIComponent(pad.id)}/keypoints`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ label, role, quote, sectionSlug })
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                this.notify(err.error || '保存关键点失败', 'error', 2400);
                btn.disabled = false;
                return;
            }
            this.savedKeypointQuotes.add(`${pad.id}:${quote}`);
            this.notify(`已标为关键点：${label}`, 'success', 1800);
            await this.coauthorManager.refreshCurrentNoteSidecar(pad.id);
            this.render('preserve');
        } catch (err) {
            this.notify(`保存关键点失败：${err.message}`, 'error', 2400);
            btn.disabled = false;
        }
    }

    scheduleStreamPatch(turnIdx, turn) {
        this.pendingStreamPatch = { turnIdx, turn };
        if (this.streamRafId) return;
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
        this.streamRafId = schedule(() => {
            this.streamRafId = null;
            const patch = this.pendingStreamPatch;
            this.pendingStreamPatch = null;
            if (!patch || !this.paneEl) return;

            const scroller = this.paneEl.querySelector('.ai-messages-scroll');
            const wasNearBottom = scroller
                ? (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 64)
                : false;

            const slot = this.paneEl.querySelector(`.ai-msg[data-ai-turn-idx="${patch.turnIdx}"] .ai-msg-stream-slot`);
            if (!slot) {
                this.render('follow');
                return;
            }
            if (patch.turn.content) {
                slot.innerHTML = `<div class="ai-msg-body">${renderArticleAiMarkdown(patch.turn.content)}${patch.turn.streaming ? '<span class="ai-stream-caret" aria-hidden="true"></span>' : ''}</div>`;
            } else if (patch.turn.streaming) {
                slot.innerHTML = `<div class="ai-msg-thinking"><span class="ai-spinner" aria-hidden="true"></span><span>${patch.turn.tools.length ? '正在整理回复…' : '正在分析并按需调取资料…'}</span></div>`;
            }
            if (scroller && wasNearBottom) {
                scroller.scrollTop = scroller.scrollHeight;
            }
        });
    }

    async sendMessage(text) {
        if (this.running) return;
        const pad = this.getCurrentNotepad();
        if (!pad?.id) {
            this.notify('请先打开一篇文章', 'info', 1800);
            return;
        }
        await this.ensureConfig();
        if (!this.config?.enabled) {
            this.notify('未配置 AI 模型，请先在 .env 中设置 AI_BASE_URL 与 AI_API_KEY', 'error', 3000);
            return;
        }

        const session = this.getSession(pad.id);
        const historyPayload = session
            .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content)
            .slice(-8)
            .map(m => ({ role: m.role, content: m.content }));

        const attached = this.attachedQuote;
        this.attachedQuote = '';

        session.push({
            role: 'user',
            content: text,
            quote: attached || ''
        });

        const activeModel = this.config.models.find(m => m.key === this.selectedModelTier)?.id || this.config.models[0]?.id || 'AI';
        const assistantTurn = {
            role: 'assistant',
            model: activeModel,
            content: '',
            tools: [],
            proposals: [],
            keypoints: [],
            usage: null,
            error: '',
            streaming: true
        };
        const turnIdx = session.length;
        session.push(assistantTurn);
        this.persistSessions();

        this.running = true;
        this.abortController = new AbortController();
        this.render('bottom');

        try {
            const res = await fetch('/api/article-ai/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                signal: this.abortController.signal,
                body: JSON.stringify({
                    noteId: pad.id,
                    message: text,
                    history: historyPayload,
                    modelTier: this.selectedModelTier,
                    activeSectionSlug: this.getActiveSectionSlug() || '',
                    selectedText: attached || '',
                    allowCrossProject: this.allowCrossProject,
                    allowWebSearch: this.allowWebSearch
                })
            });

            if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(errData.error || `HTTP ${res.status}`);
            }

            const reader = res.body?.getReader?.();
            if (!reader) throw new Error('当前环境不支持流式响应');

            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const chunks = buffer.split('\n\n');
                buffer = chunks.pop() || '';
                for (const rawBlock of chunks) {
                    this.handleSseBlock(rawBlock, assistantTurn, turnIdx);
                }
            }
            if (buffer.trim()) {
                this.handleSseBlock(buffer, assistantTurn, turnIdx);
            }
        } catch (err) {
            if (err?.name === 'AbortError') {
                assistantTurn.content = assistantTurn.content || '已停止本次生成。';
            } else {
                assistantTurn.error = err?.message || 'AI 请求失败';
            }
        } finally {
            assistantTurn.streaming = false;
            this.running = false;
            this.abortController = null;
            this.persistSessions();
            this.render('follow');
            if (assistantTurn.proposals.length > 0) {
                void this.coauthorManager.refreshProposals();
            }
        }
    }

    handleSseBlock(block, turn, turnIdx) {
        const lines = String(block || '').split('\n');
        let eventName = 'message';
        let dataStr = '';
        for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
        }
        if (!dataStr) return;
        let payload = null;
        try { payload = JSON.parse(dataStr); } catch { return; }

        if (eventName === 'meta' && payload.model) {
            turn.model = payload.model;
        } else if (eventName === 'delta' && typeof payload.delta === 'string') {
            turn.content += payload.delta;
            this.scheduleStreamPatch(turnIdx, turn);
        } else if (eventName === 'draft_reset') {
            turn.content = '';
            this.scheduleStreamPatch(turnIdx, turn);
        } else if (eventName === 'tool_start') {
            turn.tools.push({ name: payload.name, label: payload.label || payload.name, status: 'running', summary: `${payload.label || payload.name}…` });
            this.render('follow');
        } else if (eventName === 'tool_done') {
            const last = [...turn.tools].reverse().find(t => t.name === payload.name && t.status === 'running');
            if (last) {
                last.status = payload.ok ? 'ok' : 'error';
                last.summary = payload.summary || (payload.ok ? '完成' : '失败');
            }
            this.render('follow');
        } else if (eventName === 'proposal' && payload.proposal) {
            turn.proposals.push(payload.proposal);
            if (!this.coauthorManager.proposals.some(p => p.id === payload.proposal.id)) {
                this.coauthorManager.proposals = [payload.proposal, ...this.coauthorManager.proposals];
                this.coauthorManager.updateProposalBadges();
            }
            this.render('follow');
        } else if (eventName === 'keypoint_suggestion' && payload.quote) {
            turn.keypoints.push(payload);
            this.render('follow');
        } else if (eventName === 'message' && typeof payload.content === 'string') {
            turn.content = payload.content;
            this.render('follow');
        } else if (eventName === 'usage') {
            turn.usage = payload;
        } else if (eventName === 'error') {
            turn.error = payload.error || '执行出错';
            this.render('follow');
        }
    }

    render(scrollMode = 'preserve') {
        if (!this.paneEl) return;
        // Back-compat: allow boolean true -> 'follow'
        const mode = scrollMode === true ? 'follow' : (scrollMode === false ? 'preserve' : scrollMode);
        const pad = this.getCurrentNotepad();
        if (!pad) {
            this.paneEl.innerHTML = '<div class="coauthor-empty">打开一篇文章后即可与内置 AI 共维分析</div>';
            return;
        }

        // Snapshot scroll & open <details> state BEFORE rebuilding DOM so clicks never jump to top!
        const prevScroller = this.paneEl.querySelector('.ai-messages-scroll');
        const prevScrollTop = prevScroller ? prevScroller.scrollTop : 0;
        const wasNearBottom = prevScroller
            ? (prevScroller.scrollHeight - prevScroller.scrollTop - prevScroller.clientHeight <= 64)
            : true;
        const openDetailsIndices = new Set(
            Array.from(this.paneEl.querySelectorAll('.ai-tool-details[open]'))
                .map(el => el.dataset.aiDetailsIdx)
                .filter(Boolean)
        );

        const existingInputVal = this.paneEl.querySelector('#coauthor-ai-input')?.value || '';
        const models = Array.isArray(this.config?.models) ? this.config.models : [];
        const enabled = Boolean(this.config?.enabled);
        const webSearchMeta = this.config?.webSearch || { available: true, provider: 'exa', hasApiKey: false };
        const session = this.getSession(pad.id);
        const activeSection = this.getActiveSectionSlug() || '';
        const projects = Array.isArray(pad.projects) ? pad.projects : [];

        const shortModelLabel = (m) => (m.key === 'chat' ? '快速' : (m.key === 'insight' ? '深度' : m.label));
        const activeModelObj = models.find(m => m.key === this.selectedModelTier) || models[0] || null;
        const nextModelObj = models.length > 1
            ? models[(models.findIndex(m => m.key === activeModelObj?.key) + 1) % models.length]
            : null;
        const modelBarHtml = activeModelObj
            ? `<div class="ai-model-switcher">
                <button type="button" class="ai-model-chip is-active" data-ai-model-tier="${escapeHtml(nextModelObj ? nextModelObj.key : activeModelObj.key)}" title="${escapeHtml(activeModelObj.label)}（${escapeHtml(activeModelObj.id)}）${nextModelObj ? ` · 点击切换至${nextModelObj.label}（${nextModelObj.id}）` : ''}">
                    ${renderAiBrandIconHtml(activeModelObj.id, { size: 12, fallback: '✦' })}
                    <span>${escapeHtml(shortModelLabel(activeModelObj))}</span>
                    ${nextModelObj ? '<span style="opacity:0.55;font-size:9px;">⇄</span>' : ''}
                </button>
               </div>`
            : '<span class="coauthor-tag">未配置 AI</span>';

        const contextTags = [
            `<span class="ai-ctx-pill ai-ctx-section-pill" title="当前聚焦小节：${escapeHtml(activeSection)}"${activeSection ? '' : ' hidden'}>${activeSection ? `§ ${escapeHtml(activeSection)}` : ''}</span>`,
            projects.length ? `<span class="ai-ctx-pill" title="当前文章所属项目">#${escapeHtml(projects[0])}</span>` : ''
        ].filter(Boolean).join('');

        const headHtml = (contextTags || session.length)
            ? `<div class="ai-panel-slim-bar">
                    <div class="ai-context-strip">${contextTags || '<span class="ai-ctx-pill">当前文章</span>'}</div>
                    ${session.length ? '<button type="button" class="ai-slim-clear-btn" data-ai-clear-chat title="清空当前对话记录">清空</button>' : ''}
               </div>`
            : '';

        const roleLabelMap = { decision: '决策', fact: '事实', todo: '待办', keypoint: '要点' };
        let messagesHtml = '';
        if (!enabled) {
            messagesHtml = '<div class="coauthor-empty">未检测到 AI 模型配置，请在 <code>.env</code> 中配置 <code>AI_BASE_URL</code>、<code>AI_API_KEY</code> 与 <code>AI_CHAT_MODEL</code>。</div>';
        } else if (session.length === 0) {
            messagesHtml = `
                <div class="ai-empty-guide">
                    <div class="ai-empty-title">✦ 与本文共维对话</div>
                    <div class="ai-empty-sub">按需读取小节与变更账本，支持 Exa 联网核实资料；正文改写一律生成待审提案卡，绝不静默覆写。</div>
                    <div class="ai-quick-grid">
                        ${QUICK_PROMPTS.map((q, idx) => `<button type="button" class="ai-quick-btn" data-ai-quick-idx="${idx}">${escapeHtml(q.label)}</button>`).join('')}
                    </div>
                </div>
            `;
        } else {
            messagesHtml = session.map((turn, idx) => {
                if (turn.role === 'user') {
                    return `
                        <div class="ai-msg is-user" data-ai-turn-idx="${idx}">
                            ${turn.quote ? `<div class="ai-user-quote">“${escapeHtml(turn.quote.slice(0, 140))}${turn.quote.length > 140 ? '…' : ''}”</div>` : ''}
                            <div>${escapeHtml(turn.content)}</div>
                        </div>
                    `;
                }

                let toolsHtml = '';
                if (turn.tools.length) {
                    const stepsMarkup = turn.tools.map(t => `
                        <div class="ai-tool-step is-${t.status}">
                            <span class="ai-tool-glyph">${t.status === 'running' ? '<span class="ai-spinner" aria-hidden="true"></span>' : (t.status === 'ok' ? '✓' : '✕')}</span>
                            <span>${escapeHtml(t.summary || t.label)}</span>
                        </div>`).join('');
                    if (!turn.streaming && turn.tools.length >= 2) {
                        const okCount = turn.tools.filter(t => t.status === 'ok').length;
                        const errCount = turn.tools.filter(t => t.status === 'error').length;
                        const summaryLabel = errCount > 0
                            ? `已执行 ${turn.tools.length} 步工具（${okCount} 成功 · ${errCount} 次重试）`
                            : `已执行 ${turn.tools.length} 步工具调用`;
                        const isOpen = openDetailsIndices.has(String(idx));
                        toolsHtml = `
                            <details class="ai-tool-details" data-ai-details-idx="${idx}" ${isOpen ? 'open' : ''}>
                                <summary class="ai-tool-summary">
                                    <span class="ai-tool-summary-icon">✓</span>
                                    <span>${escapeHtml(summaryLabel)}</span>
                                </summary>
                                <div class="ai-tool-trace">${stepsMarkup}</div>
                            </details>`;
                    } else {
                        toolsHtml = `<div class="ai-tool-trace">${stepsMarkup}</div>`;
                    }
                }

                const proposalsHtml = turn.proposals.length
                    ? turn.proposals.map(p => {
                        const liveProp = this.coauthorManager.proposals.find(item => item.id === p.id);
                        if (!liveProp) {
                            return `<div class="ai-prop-resolved">✓ 提案「${escapeHtml(p.summary)}」已处理</div>`;
                        }
                        return this.coauthorManager.renderProposalCardHtml(liveProp, { showNoteJump: false, compact: true });
                    }).join('')
                    : '';

                const kpsHtml = turn.keypoints.length
                    ? turn.keypoints.map(kp => {
                        const saved = this.isKeypointSaved(pad.id, kp.quote);
                        return `
                            <div class="ai-kp-suggest-card">
                                <div class="ai-kp-card-head">
                                    <span class="coauthor-tag is-accent ai-kp-role-pill">${escapeHtml(roleLabelMap[kp.role] || '要点')}</span>
                                    <span class="ai-kp-card-label">${escapeHtml(kp.label)}</span>
                                </div>
                                <div class="ai-kp-quote">“${escapeHtml(kp.quote)}”</div>
                                <div class="ai-kp-card-foot">
                                    ${saved
                                        ? '<span class="coauthor-tag">✓ 已标记为关键点</span>'
                                        : `<button type="button" class="coauthor-btn is-primary ai-kp-save-btn" data-ai-save-kp data-kp-label="${escapeHtml(kp.label)}" data-kp-role="${escapeHtml(kp.role)}" data-kp-quote="${escapeHtml(kp.quote)}" data-kp-section="${escapeHtml(kp.sectionSlug || '')}">+ 标为关键点</button>`}
                                </div>
                            </div>
                        `;
                    }).join('')
                    : '';

                const usageBadge = turn.usage?.totalTokens
                    ? `<span class="ai-usage-chip" title="输入 ${turn.usage.promptTokens} / 输出 ${turn.usage.completionTokens} tokens">${turn.usage.totalTokens} tok</span>`
                    : '';
                const copyBtnHtml = (!turn.streaming && turn.content)
                    ? `<button type="button" class="ai-msg-copy-btn" data-ai-copy-turn="${idx}" title="复制回复" aria-label="复制回复">复制</button>`
                    : '';

                const streamInnerHtml = turn.content
                    ? `<div class="ai-msg-body">${renderArticleAiMarkdown(turn.content)}${turn.streaming ? '<span class="ai-stream-caret" aria-hidden="true"></span>' : ''}</div>`
                    : (turn.streaming
                        ? `<div class="ai-msg-thinking"><span class="ai-spinner" aria-hidden="true"></span><span>${turn.tools.length ? '正在整理回复…' : '正在分析并按需调取资料…'}</span></div>`
                        : '');

                return `
                    <div class="ai-msg is-assistant" data-ai-turn-idx="${idx}">
                        <div class="ai-msg-head">
                            <span class="coauthor-tag is-accent">${renderAiBrandIconHtml(turn.model, { size: 12, fallback: '✦' })}<span>${escapeHtml(turn.model || 'AI')}</span></span>
                            <div class="ai-msg-head-right">${usageBadge}${copyBtnHtml}</div>
                        </div>
                        ${toolsHtml}
                        ${turn.error ? `<div class="ai-msg-error">⚠ ${escapeHtml(turn.error)}</div>` : ''}
                        <div class="ai-msg-stream-slot">${streamInnerHtml}</div>
                        ${kpsHtml}
                        ${proposalsHtml}
                    </div>
                `;
            }).join('');
        }

        const quoteBannerHtml = this.attachedQuote
            ? `<div class="ai-attached-quote"><span>✂️ “${escapeHtml(this.attachedQuote.slice(0, 72))}${this.attachedQuote.length > 72 ? '…' : ''}”</span><button type="button" data-ai-clear-quote aria-label="移除引用">×</button></div>`
            : '';

        const webTip = this.allowWebSearch
            ? (webSearchMeta.hasApiKey ? '已开启 Exa 联网搜索（已配置 EXA_API_KEY）' : '已开启 Exa 免费联网搜索（配 EXA_API_KEY 可享更高额度）')
            : '已关闭联网搜索（点击开启 Exa 免费联网检索）';

        const composerLeftHtml = `
            ${modelBarHtml}
            <button type="button" class="ai-tool-icon-btn ${this.allowCrossProject ? 'is-active' : ''}" data-ai-cross-toggle aria-pressed="${this.allowCrossProject}" aria-label="${this.allowCrossProject ? '跨项目检索已开启' : '跨项目检索已关闭'}" title="${this.allowCrossProject ? '跨项目检索：已开启（含同项目画布与碎碎念）' : '跨项目检索：已关闭（点击开启）'}">${ICON_TAG_SVG}</button>
            <button type="button" class="ai-tool-icon-btn ${this.allowWebSearch ? 'is-active' : ''}" data-ai-web-toggle aria-pressed="${this.allowWebSearch}" aria-label="${escapeHtml(webTip)}" title="${escapeHtml(webTip)}">${ICON_GLOBE_SVG}</button>
        `;
        const canSend = enabled && Boolean(existingInputVal.trim());
        const actionBtnHtml = this.running
            ? `<button type="button" class="coauthor-btn is-danger ai-send-icon-btn" data-ai-stop aria-label="停止生成" title="停止生成">${ICON_STOP_SVG}</button>`
            : `<button type="button" class="coauthor-btn is-primary ai-send-icon-btn" data-ai-send aria-label="发送消息" title="发送（Enter）" ${!canSend ? 'disabled' : ''}>${ICON_SEND_SVG}</button>`;

        const composerHtml = `
            <div class="ai-composer">
                <div class="ai-composer-card">
                    <div data-ai-quote-slot>${quoteBannerHtml}</div>
                    <textarea id="coauthor-ai-input" class="ai-composer-input" rows="2" placeholder="${enabled ? '问当前文章，或让 AI 提修改提案…' : '请先配置 AI 模型'}" ${!enabled ? 'disabled' : ''}>${escapeHtml(existingInputVal)}</textarea>
                    <div class="ai-composer-toolbar">
                        <div class="ai-composer-left">${composerLeftHtml}</div>
                        <div data-ai-action-slot>${actionBtnHtml}</div>
                    </div>
                </div>
            </div>
        `;

        const dynamicSlot = this.paneEl.querySelector('.ai-panel-dynamic-slot');
        const existingInput = this.paneEl.querySelector('#coauthor-ai-input');
        const canReuseComposer = Boolean(dynamicSlot && existingInput && this._renderedComposerNoteId === pad.id);
        if (!canReuseComposer) {
            this.paneEl.innerHTML = `<div class="ai-panel-dynamic-slot"></div>${composerHtml}`;
            this._renderedComposerNoteId = pad.id;
        } else {
            // Update composer chrome cleanly without destroying #coauthor-ai-input (keeps user draft & caret intact during SSE)
            const quoteSlot = this.paneEl.querySelector('[data-ai-quote-slot]');
            if (quoteSlot) quoteSlot.innerHTML = quoteBannerHtml;
            const leftBar = this.paneEl.querySelector('.ai-composer-left');
            if (leftBar) leftBar.innerHTML = composerLeftHtml;
            const actionSlot = this.paneEl.querySelector('[data-ai-action-slot]');
            if (actionSlot) actionSlot.innerHTML = actionBtnHtml;
            if (existingInput) existingInput.disabled = !enabled;
        }
        const liveSlot = this.paneEl.querySelector('.ai-panel-dynamic-slot');
        if (liveSlot) liveSlot.innerHTML = `${headHtml}<div class="ai-messages-scroll">${messagesHtml}</div>`;
        const nextScroller = this.paneEl.querySelector('.ai-messages-scroll');
        if (nextScroller) {
            if (mode === 'bottom' || (mode === 'follow' && wasNearBottom)) {
                nextScroller.scrollTop = nextScroller.scrollHeight;
            } else {
                nextScroller.scrollTop = prevScrollTop;
            }
        }
    }
}
