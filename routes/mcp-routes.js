/*
 * Native Express Streamable HTTP MCP Server (POST /api/mcp, JSON-RPC 2.0).
 * Exposes 8 token-efficient tools across notepads, thoughts, instant drafts,
 * keypoints, and canvases with actor guardrails and self-healing error hints.
 */

const crypto = require('crypto');
const {
    buildOutline,
    buildDetailedOutline,
    readSection,
    applyNoteEdits
} = require('../scripts/note-edits');
const {
    createKeypointRecord,
    locateKeypoint,
    summarizeKeypoints
} = require('../scripts/keypoints');
const { projectCanvasToTopology } = require('../scripts/canvas-projection');
const { createIdempotencyStore } = require('../scripts/coauthor/idempotency-store');
const {
    createLedgerEntry,
    appendNotepadLedgerEntry,
    buildEditHistoryView
} = require('../scripts/coauthor/edit-ledger');
const {
    shouldRouteToProposal,
    buildProposalRecord,
    saveNewProposal
} = require('../scripts/coauthor/proposal-service');
const { resolveNewItemStatus } = require('../scripts/coauthor/metadata-org');

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_SERVER_INFO = Object.freeze({ name: 'dumbpad-mcp', version: '1.0.0' });
const ALLOWED_NOTE_TYPES = new Set(['scratch', 'project', 'reference', 'log']);
const ALLOWED_NOTE_STATUSES = new Set(['inbox', 'active', 'archived']);
const LOG_ALLOWED_AGENT_ACTIONS = new Set(['append', 'append_to_section']);

function normalizeList(list, { maxItems = 10, maxLength = 60 } = {}) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const clean = String(raw || '').trim().slice(0, maxLength);
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
        if (out.length >= maxItems) break;
    }
    return out;
}

function hashContent(content) {
    return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

function localDayKey(date = new Date()) {
    return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0')
    ].join('-');
}

const TOOL_DEFINITIONS = [
    {
        name: 'get_workspace_overview',
        description: 'Get a compact overview of the DumbPad workspace: project collections, item counts by type, 10 most recently updated documents/canvases/thoughts, and pending proposal count. Call this first to orient yourself cheaply.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false
        }
    },
    {
        name: 'search_workspace',
        description: 'Search across DumbPad notepads (articles), thoughts, instant drafts, and canvases by keywords and/or metadata filters (project, kind, type, status).',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search keywords (space-separated AND matching).' },
                project: { type: 'string', description: 'Filter by project collection name.' },
                kind: { type: 'string', enum: ['all', 'notepads', 'thoughts', 'instant_drafts', 'canvases'], description: 'Restrict search domain.' },
                type: { type: 'string', enum: ['scratch', 'project', 'reference', 'log'], description: 'Filter notes by document type.' },
                status: { type: 'string', enum: ['inbox', 'active', 'archived'], description: 'Filter by status (archived excluded by default).' },
                limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum results to return (default 20).' }
            },
            additionalProperties: false
        }
    },
    {
        name: 'get_document_outline',
        description: 'Fetch a token-efficient structural outline before reading body text. For notepads, returns headings with char/todo/keypoint counts and keypoints summary. For canvases, returns semantic topology projection (nodes, directed edges, notes) without raw coordinates.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['notepad', 'canvas'], description: 'Document kind.' },
                id: { type: 'string', description: 'Notepad ID or Canvas ID.' }
            },
            required: ['kind', 'id'],
            additionalProperties: false
        }
    },
    {
        name: 'read_targeted_content',
        description: 'PREFERRED over read_full_content: read a single Markdown section by slug, inspect one keypoint with self-healing location, or query keypoints across notes by project/role/keyword. Saves tokens on long articles.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: { type: 'string', description: 'Target notepad ID for section or keypoint read.' },
                sectionSlug: { type: 'string', description: 'Exact heading slug from get_document_outline.' },
                keypointId: { type: 'string', description: 'Specific keypoint ID within noteId.' },
                includeChildren: { type: 'boolean', description: 'When true, include child subheadings under sectionSlug.' },
                queryKeypoints: {
                    type: 'object',
                    properties: {
                        project: { type: 'string' },
                        role: { type: 'string', enum: ['decision', 'fact', 'todo', 'keypoint'] },
                        q: { type: 'string' },
                        limit: { type: 'integer', minimum: 1, maximum: 100 }
                    },
                    additionalProperties: false
                }
            },
            additionalProperties: false
        }
    },
    {
        name: 'read_full_content',
        description: 'Fallback to read the entire raw content of a notepad or thought. Prefer get_document_outline + read_targeted_content first for long articles.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['notepad', 'thought'] },
                id: { type: 'string' }
            },
            required: ['kind', 'id'],
            additionalProperties: false
        }
    },
    {
        name: 'capture_content',
        description: 'Capture new content as a notepad, thought, instant draft, or safe append to an existing note/log. Supports idempotencyKey to prevent duplicate writes on retry.',
        inputSchema: {
            type: 'object',
            properties: {
                target: { type: 'string', enum: ['notepad', 'thought', 'instant_draft', 'log_append'] },
                title: { type: 'string', description: 'Optional title when creating a notepad.' },
                content: { type: 'string', description: 'Text or Markdown content to capture.' },
                noteId: { type: 'string', description: 'Target notepad ID when target is log_append.' },
                sectionSlug: { type: 'string', description: 'Optional heading slug when target is log_append.' },
                type: { type: 'string', enum: ['scratch', 'project', 'reference', 'log'] },
                projects: { type: 'array', items: { type: 'string' } },
                tags: { type: 'array', items: { type: 'string' } },
                idempotencyKey: { type: 'string' }
            },
            required: ['target', 'content'],
            additionalProperties: false
        }
    },
    {
        name: 'update_metadata_and_keypoints',
        description: 'Update sidecar organization metadata (type, projects, tags, status) and/or add/remove sidecar keypoints without modifying note Markdown or bumping content version.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['notepad', 'thought', 'canvas'] },
                id: { type: 'string' },
                type: { type: 'string' },
                projects: { type: 'array', items: { type: 'string' } },
                tags: { type: 'array', items: { type: 'string' } },
                status: { type: 'string', enum: ['inbox', 'active', 'archived'] },
                addKeypoints: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            label: { type: 'string' },
                            role: { type: 'string', enum: ['decision', 'fact', 'todo', 'keypoint'] },
                            quote: { type: 'string' },
                            sectionSlug: { type: 'string' }
                        },
                        required: ['quote'],
                        additionalProperties: false
                    }
                },
                removeKeypointIds: { type: 'array', items: { type: 'string' } }
            },
            required: ['kind', 'id'],
            additionalProperties: false
        }
    },
    {
        name: 'edit_article_content',
        description: 'Apply fine-grained atomic edits to an article using optimistic baseVersion locking. Agents cannot overwrite whole articles or mutate historical text in log-type notes. Supports dryRun and idempotencyKey.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: { type: 'string' },
                baseVersion: { type: 'integer', minimum: 1 },
                summary: { type: 'string' },
                citations: { type: 'array', items: { type: 'object' } },
                edits: {
                    type: 'array',
                    minItems: 1,
                    items: {
                        type: 'object',
                        properties: {
                            action: {
                                type: 'string',
                                enum: ['append', 'prepend', 'overwrite', 'replace', 'replace_first', 'insert_before', 'insert_after', 'replace_section', 'append_to_section']
                            },
                            text: { type: 'string' },
                            target: { type: 'string' },
                            replacement: { type: 'string' },
                            section: { type: 'string' },
                            expectedCount: { type: 'integer', minimum: 1 }
                        },
                        required: ['action'],
                        additionalProperties: false
                    }
                },
                dryRun: { type: 'boolean' },
                idempotencyKey: { type: 'string' }
            },
            required: ['noteId', 'baseVersion', 'edits'],
            additionalProperties: false
        }
    },
    {
        name: 'get_edit_history',
        description: 'Inspect recent edit ledger history (who changed what section, when, summary, citations) plus recently rejected proposals (with rejection reasons) and pending proposals for an article.',
        inputSchema: {
            type: 'object',
            properties: {
                noteId: { type: 'string' },
                limit: { type: 'integer', minimum: 1, maximum: 50 }
            },
            required: ['noteId'],
            additionalProperties: false
        }
    }
];

function toolSuccess(payload) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: false
    };
}

function toolError(payload) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        isError: true
    };
}

function registerMcpRoutes(app, context) {
    const {
        storage,
        searchRegistry,
        findNotepadById,
        generateUniqueName,
        broadcastUpdate,
        broadcastWebSocketMessage,
        scheduleIndexNotepads,
        idempotencyStore = createIdempotencyStore()
    } = context;

    async function handleToolCall(name, args = {}, req) {
        const actor = req.actor || { kind: 'human', id: 'human', label: 'Owner', writePolicy: 'direct' };

        switch (name) {
            case 'get_workspace_overview': {
                const [notepadsMeta, canvasesMeta, thoughts, drafts, pendingProposals] = await Promise.all([
                    storage.readNotepadsMeta(),
                    storage.readCanvasesMeta(),
                    storage.readThoughts(),
                    storage.readInstantDrafts(),
                    storage.countPendingProposals()
                ]);
                const notepads = Array.isArray(notepadsMeta?.notepads) ? notepadsMeta.notepads : [];
                const canvases = Array.isArray(canvasesMeta?.canvases) ? canvasesMeta.canvases : [];
                const thoughtList = Array.isArray(thoughts) ? thoughts : [];
                const projectCounts = new Map();
                const noteTypeCounts = { scratch: 0, project: 0, reference: 0, log: 0 };

                for (const np of notepads) {
                    if ((np.status || 'active') === 'archived') continue;
                    const t = ALLOWED_NOTE_TYPES.has(np.type) ? np.type : 'scratch';
                    noteTypeCounts[t] += 1;
                    for (const p of Array.isArray(np.projects) ? np.projects : []) {
                        projectCounts.set(p, (projectCounts.get(p) || 0) + 1);
                    }
                }
                for (const cv of canvases) {
                    if ((cv.status || 'active') === 'archived') continue;
                    for (const p of Array.isArray(cv.projects) ? cv.projects : []) {
                        projectCounts.set(p, (projectCounts.get(p) || 0) + 1);
                    }
                }
                for (const th of thoughtList) {
                    if ((th.status || 'active') === 'archived') continue;
                    for (const p of Array.isArray(th.projects) ? th.projects : []) {
                        projectCounts.set(p, (projectCounts.get(p) || 0) + 1);
                    }
                }

                const recent = [
                    ...notepads.filter(n => (n.status || 'active') !== 'archived').map(n => ({
                        kind: 'notepad',
                        id: n.id,
                        title: n.name || n.id,
                        type: n.type || 'scratch',
                        status: n.status || 'active',
                        version: n.version || 1,
                        updatedAt: Number(n.updatedAt || n.createdAt || 0)
                    })),
                    ...canvases.filter(c => (c.status || 'active') !== 'archived').map(c => ({
                        kind: 'canvas',
                        id: c.id,
                        title: c.name || '未命名画布',
                        type: c.type || 'freeform',
                        status: c.status || 'active',
                        version: c.version || 1,
                        updatedAt: Number(c.updatedAt || c.createdAt || 0)
                    })),
                    ...thoughtList.filter(t => (t.status || 'active') !== 'archived').slice(0, 15).map(t => ({
                        kind: 'thought',
                        id: t.id,
                        title: String(t.text || '').split('\n')[0].slice(0, 80) || 'Thought',
                        updatedAt: Number(t.updatedAt || t.createdAt || 0)
                    }))
                ]
                    .sort((a, b) => b.updatedAt - a.updatedAt)
                    .slice(0, 10);

                return toolSuccess({
                    projects: Array.from(projectCounts.entries())
                        .map(([project, count]) => ({ name: project, count }))
                        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
                    counts: {
                        notepads: notepads.length,
                        notepadsByType: noteTypeCounts,
                        canvases: canvases.length,
                        thoughts: thoughtList.length,
                        instantDrafts: Array.isArray(drafts) ? drafts.length : 0,
                        pendingProposals
                    },
                    recentUpdates: recent
                });
            }

            case 'search_workspace': {
                const query = String(args.query || '').trim();
                const scope = String(args.kind || 'all').trim().toLowerCase();
                const projectFilter = String(args.project || '').trim().toLowerCase();
                const typeFilter = String(args.type || '').trim().toLowerCase();
                const statusFilter = String(args.status || '').trim().toLowerCase();
                const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));

                const [notepadsMeta, canvasesMeta] = await Promise.all([
                    storage.readNotepadsMeta(),
                    storage.readCanvasesMeta()
                ]);
                const notepadById = new Map((notepadsMeta?.notepads || []).map(n => [n.id, n]));
                const canvasById = new Map((canvasesMeta?.canvases || []).map(c => [c.id, c]));

                let items = [];
                if (query) {
                    const { results } = await searchRegistry.search({
                        query,
                        scope,
                        includeArchived: statusFilter === 'archived'
                    });
                    items = results.map(r => {
                        const meta = r.type === 'notepad' ? notepadById.get(r.id) : (r.type === 'canvas' ? canvasById.get(r.id) : null);
                        return {
                            kind: r.type,
                            id: r.id,
                            title: r.title || r.name || '',
                            snippet: r.snippet || '',
                            ...(r.sectionSlug ? { sectionSlug: r.sectionSlug, section: r.section || null } : {}),
                            docType: meta?.type || null,
                            projects: Array.isArray(meta?.projects) ? meta.projects : [],
                            status: meta?.status || 'active',
                            updatedAt: r.updatedAt || meta?.updatedAt || 0
                        };
                    });
                } else {
                    if (scope === 'all' || scope === 'notepads') {
                        for (const n of notepadsMeta?.notepads || []) {
                            items.push({
                                kind: 'notepad',
                                id: n.id,
                                title: n.name || n.id,
                                snippet: '',
                                docType: n.type || 'scratch',
                                projects: Array.isArray(n.projects) ? n.projects : [],
                                status: n.status || 'active',
                                updatedAt: Number(n.updatedAt || n.createdAt || 0)
                            });
                        }
                    }
                    if (scope === 'all' || scope === 'canvases') {
                        for (const c of canvasesMeta?.canvases || []) {
                            items.push({
                                kind: 'canvas',
                                id: c.id,
                                title: c.name || '未命名画布',
                                snippet: '',
                                docType: c.type || 'freeform',
                                projects: Array.isArray(c.projects) ? c.projects : [],
                                status: c.status || 'active',
                                updatedAt: Number(c.updatedAt || c.createdAt || 0)
                            });
                        }
                    }
                    items.sort((a, b) => b.updatedAt - a.updatedAt);
                }

                const filtered = items.filter(item => {
                    if (statusFilter) {
                        if (String(item.status || 'active').toLowerCase() !== statusFilter) return false;
                    } else if (String(item.status || 'active').toLowerCase() === 'archived') {
                        return false;
                    }
                    if (projectFilter && !item.projects.some(p => String(p).toLowerCase() === projectFilter)) {
                        return false;
                    }
                    if (typeFilter && String(item.docType || '').toLowerCase() !== typeFilter) {
                        return false;
                    }
                    return true;
                });

                return toolSuccess({
                    query,
                    total: filtered.length,
                    results: filtered.slice(0, limit)
                });
            }

            case 'get_document_outline': {
                const kind = String(args.kind || '').trim().toLowerCase();
                const id = String(args.id || '').trim();
                if (!id) {
                    return toolError({ code: 'INVALID_PARAMS', error: 'id is required', recoveryHint: 'Pass a valid notepad or canvas id.' });
                }

                if (kind === 'canvas') {
                    const meta = await storage.readCanvasesMeta();
                    const canvas = (meta.canvases || []).find(c => c.id === id);
                    if (!canvas) {
                        return toolError({ code: 'CANVAS_NOT_FOUND', error: 'Canvas not found', recoveryHint: 'Use search_workspace(kind="canvases") to list valid canvas IDs.' });
                    }
                    const scene = await storage.readCanvasScene(id);
                    return toolSuccess({
                        kind: 'canvas',
                        id: canvas.id,
                        name: canvas.name,
                        type: canvas.type,
                        version: canvas.version,
                        projects: canvas.projects || [],
                        tags: canvas.tags || [],
                        status: canvas.status || 'active',
                        ...projectCanvasToTopology(scene)
                    });
                }

                if (kind === 'notepad') {
                    const { notepad } = await findNotepadById(id);
                    if (!notepad) {
                        return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found', recoveryHint: 'Use get_workspace_overview or search_workspace to list valid notepad IDs.' });
                    }
                    const [content, kpDoc] = await Promise.all([
                        storage.readNoteContent(notepad),
                        storage.readNoteKeypoints(notepad.id)
                    ]);
                    const keypoints = kpDoc?.keypoints || [];
                    return toolSuccess({
                        kind: 'notepad',
                        id: notepad.id,
                        name: notepad.name,
                        version: notepad.version || 1,
                        type: notepad.type || 'scratch',
                        projects: Array.isArray(notepad.projects) ? notepad.projects : [],
                        tags: Array.isArray(notepad.tags) ? notepad.tags : [],
                        status: notepad.status || 'active',
                        outline: buildDetailedOutline(content, keypoints),
                        keypointsSummary: summarizeKeypoints(keypoints)
                    });
                }

                return toolError({ code: 'INVALID_KIND', error: 'kind must be "notepad" or "canvas"' });
            }

            case 'read_targeted_content': {
                if (args.queryKeypoints && typeof args.queryKeypoints === 'object') {
                    const qk = args.queryKeypoints;
                    const projectFilter = String(qk.project || '').trim().toLowerCase();
                    const roleFilter = String(qk.role || '').trim().toLowerCase();
                    const q = String(qk.q || '').trim().toLowerCase();
                    const limit = Math.max(1, Math.min(100, Number(qk.limit) || 30));

                    const meta = await storage.readNotepadsMeta();
                    const notepadById = new Map((meta.notepads || []).map(n => [n.id, n]));
                    const noteIds = args.noteId ? [String(args.noteId)] : await storage.listAllKeypointNoteIds();
                    const matched = [];

                    for (const noteId of noteIds) {
                        const notepad = notepadById.get(noteId);
                        if (!notepad) continue;
                        if (projectFilter && !(notepad.projects || []).some(p => String(p).toLowerCase() === projectFilter)) continue;
                        const kpDoc = await storage.readNoteKeypoints(noteId);
                        if (!kpDoc?.keypoints?.length) continue;
                        const content = await storage.readNoteContent(notepad);
                        for (const kp of kpDoc.keypoints) {
                            if (roleFilter && String(kp.role || '').toLowerCase() !== roleFilter) continue;
                            if (q && !`${kp.label || ''}\n${kp.quote || ''}\n${notepad.name || ''}`.toLowerCase().includes(q)) continue;
                            matched.push({
                                ...kp,
                                noteName: notepad.name,
                                located: locateKeypoint(content, kp)
                            });
                        }
                    }

                    return toolSuccess({ keypoints: matched.slice(0, limit), total: matched.length });
                }

                const noteId = String(args.noteId || '').trim();
                if (!noteId) {
                    return toolError({ code: 'INVALID_PARAMS', error: 'noteId or queryKeypoints is required' });
                }
                const { notepad } = await findNotepadById(noteId);
                if (!notepad) {
                    return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found', recoveryHint: 'Use search_workspace to find valid note IDs.' });
                }
                const [content, kpDoc] = await Promise.all([
                    storage.readNoteContent(notepad),
                    storage.readNoteKeypoints(notepad.id)
                ]);

                if (args.keypointId) {
                    const kp = (kpDoc?.keypoints || []).find(item => item.id === String(args.keypointId));
                    if (!kp) {
                        return toolError({
                            code: 'KEYPOINT_NOT_FOUND',
                            error: 'Keypoint not found in note',
                            keypointsSummary: summarizeKeypoints(kpDoc?.keypoints || []),
                            recoveryHint: 'Use a keypoint id from get_document_outline keypointsSummary.'
                        });
                    }
                    return toolSuccess({
                        noteId: notepad.id,
                        version: notepad.version || 1,
                        keypoint: { ...kp, located: locateKeypoint(content, kp) }
                    });
                }

                if (args.sectionSlug) {
                    const sectionRes = readSection(content, String(args.sectionSlug), { includeChildren: Boolean(args.includeChildren) });
                    if (!sectionRes.ok) {
                        return toolError({
                            code: String(sectionRes.errorCode || 'SECTION_NOT_FOUND').toUpperCase(),
                            error: sectionRes.error,
                            retryable: true,
                            outline: sectionRes.outline,
                            recoveryHint: 'Use an exact section.id slug from outline.'
                        });
                    }
                    const sectionKeypoints = (kpDoc?.keypoints || [])
                        .map(kp => ({ ...kp, located: locateKeypoint(content, kp) }))
                        .filter(item => item.located.sectionSlug === sectionRes.section.id || item.sectionSlug === sectionRes.section.id);
                    return toolSuccess({
                        noteId: notepad.id,
                        version: notepad.version || 1,
                        section: sectionRes.section,
                        content: sectionRes.content,
                        keypoints: sectionKeypoints
                    });
                }

                return toolError({
                    code: 'MISSING_TARGET_SELECTOR',
                    error: 'Provide sectionSlug, keypointId, or queryKeypoints',
                    outline: buildOutline(content),
                    recoveryHint: 'Pick a section.id from outline and pass it as sectionSlug.'
                });
            }

            case 'read_full_content': {
                const kind = String(args.kind || '').trim().toLowerCase();
                const id = String(args.id || '').trim();
                if (kind === 'notepad') {
                    const { notepad } = await findNotepadById(id);
                    if (!notepad) return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found' });
                    const content = await storage.readNoteContent(notepad);
                    return toolSuccess({
                        kind: 'notepad',
                        id: notepad.id,
                        name: notepad.name,
                        version: notepad.version || 1,
                        type: notepad.type || 'scratch',
                        content
                    });
                }
                if (kind === 'thought') {
                    const thought = await storage.readThought(id);
                    if (!thought) return toolError({ code: 'THOUGHT_NOT_FOUND', error: 'Thought not found' });
                    return toolSuccess({ kind: 'thought', thought });
                }
                return toolError({ code: 'INVALID_KIND', error: 'kind must be "notepad" or "thought"' });
            }

            case 'capture_content': {
                const target = String(args.target || '').trim().toLowerCase();
                const text = String(args.content ?? '');
                if (!text.trim()) {
                    return toolError({ code: 'EMPTY_CONTENT', error: 'content must be non-empty' });
                }

                const idemKey = idempotencyStore.buildKey({
                    actorId: actor.id,
                    method: 'MCP',
                    scope: `capture_content:${target}:${args.noteId || ''}`,
                    key: args.idempotencyKey
                });
                if (idemKey) {
                    const cached = idempotencyStore.get(idemKey);
                    if (cached) return toolSuccess({ ...cached, idempotentReplay: true });
                }

                let output = null;

                if (target === 'notepad') {
                    const created = await storage.withNotepadWriteLock(async () => {
                        const data = await storage.readNotepadsMeta();
                        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                        const desired = String(args.title || '').trim() || `Note ${data.notepads.length + 1}`;
                        const uniqueName = generateUniqueName(desired, data.notepads);
                        const now = Date.now();
                        const cleanType = ALLOWED_NOTE_TYPES.has(String(args.type || '').toLowerCase())
                            ? String(args.type).toLowerCase()
                            : 'scratch';
                        const projects = normalizeList(args.projects, { maxItems: 10, maxLength: 60 });
                        const tags = normalizeList(args.tags, { maxItems: 24, maxLength: 48 });
                        const np = {
                            id,
                            name: uniqueName,
                            type: cleanType,
                            projects,
                            tags,
                            status: resolveNewItemStatus({ projects, type: args.type }),
                            version: 1,
                            createdAt: now,
                            updatedAt: now
                        };
                        data.notepads.push(np);
                        await storage.saveNotepadsMeta(data);
                        await storage.writeNoteContent(np, text);
                        return np;
                    });
                    scheduleIndexNotepads(250);
                    broadcastWebSocketMessage?.({ type: 'notepad_change', action: 'create', notepadId: created.id, notepadName: created.name });
                    output = { target: 'notepad', notepad: created };
                } else if (target === 'thought') {
                    const created = await storage.withThoughtWriteLock(async () => {
                        const now = Date.now();
                        const thought = {
                            id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
                            text,
                            tags: normalizeList(args.tags, { maxItems: 24, maxLength: 48 }),
                            completed: false,
                            pinned: false,
                            version: 1,
                            createdAt: now,
                            updatedAt: now
                        };
                        await storage.writeThought(thought);
                        return thought;
                    });
                    broadcastWebSocketMessage?.({ type: 'thoughts_update', action: 'create', payload: created });
                    output = { target: 'thought', thought: created };
                } else if (target === 'instant_draft') {
                    const created = await storage.withInstantDraftWriteLock(async () => {
                        const list = await storage.readInstantDrafts();
                        const now = Date.now();
                        const draft = {
                            id: `draft-${now}-${Math.random().toString(36).slice(2, 6)}`,
                            text,
                            day: localDayKey(),
                            completed: false,
                            version: 1,
                            createdAt: now,
                            updatedAt: now
                        };
                        list.push(draft);
                        await storage.saveInstantDrafts(list);
                        return draft;
                    });
                    for (const wsType of ['instant_drafts_update', 'today_drafts_update']) {
                        broadcastWebSocketMessage?.({ type: wsType, action: 'create', payload: created });
                    }
                    output = { target: 'instant_draft', draft: created };
                } else if (target === 'log_append') {
                    const noteId = String(args.noteId || '').trim();
                    if (!noteId) {
                        return toolError({ code: 'MISSING_NOTE_ID', error: 'noteId is required for target="log_append"' });
                    }
                    const appendResult = await storage.withNotepadWriteLock(async () => {
                        const { data, notepad } = await findNotepadById(noteId);
                        if (!notepad) return { notFound: true };
                        const current = await storage.readNoteContent(notepad);
                        const editOp = args.sectionSlug
                            ? { action: 'append_to_section', section: String(args.sectionSlug), text }
                            : { action: 'append', text: current && !current.endsWith('\n') ? `\n${text}` : text };
                        const batch = applyNoteEdits(current, [editOp]);
                        if (!batch.ok) {
                            return { editError: batch, outline: buildOutline(current) };
                        }
                        const prevVersion = notepad.version || 1;
                        await storage.writeNoteContent(notepad, batch.content);
                        notepad.updatedAt = Date.now();
                        notepad.version = prevVersion + 1;
                        await storage.saveNotepadsMeta(data);
                        const ledgerEntry = createLedgerEntry({
                            beforeContent: current,
                            afterContent: batch.content,
                            edits: [editOp],
                            baseVersion: prevVersion,
                            version: notepad.version,
                            actor,
                            summary: 'capture_content: log_append'
                        });
                        await appendNotepadLedgerEntry(storage, notepad.id, ledgerEntry);
                        return { notepad, content: batch.content, ledgerEntryId: ledgerEntry.entryId };
                    });
                    if (appendResult.notFound) {
                        return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found' });
                    }
                    if (appendResult.editError) {
                        return toolError({
                            code: String(appendResult.editError.errorCode || 'SECTION_NOT_FOUND').toUpperCase(),
                            error: appendResult.editError.error,
                            retryable: true,
                            outline: appendResult.outline,
                            recoveryHint: 'Use an exact section.id slug from outline.'
                        });
                    }
                    broadcastUpdate?.(noteId, appendResult.content, actor.id, appendResult.notepad.version, { contentHash: hashContent(appendResult.content) });
                    scheduleIndexNotepads(250);
                    output = { target: 'log_append', noteId, version: appendResult.notepad.version };
                } else {
                    return toolError({ code: 'INVALID_TARGET', error: 'target must be notepad, thought, instant_draft, or log_append' });
                }

                if (idemKey) idempotencyStore.set(idemKey, output);
                return toolSuccess(output);
            }

            case 'update_metadata_and_keypoints': {
                const kind = String(args.kind || '').trim().toLowerCase();
                const id = String(args.id || '').trim();
                if (!id) return toolError({ code: 'INVALID_PARAMS', error: 'id is required' });

                if (kind === 'notepad') {
                    const updatedMeta = await storage.withNotepadWriteLock(async () => {
                        const { data, notepad } = await findNotepadById(id);
                        if (!notepad) return null;
                        if (args.type !== undefined && ALLOWED_NOTE_TYPES.has(String(args.type).toLowerCase())) {
                            notepad.type = String(args.type).toLowerCase();
                        }
                        if (args.projects !== undefined) {
                            notepad.projects = normalizeList(args.projects, { maxItems: 10, maxLength: 60 });
                        }
                        if (args.tags !== undefined) {
                            notepad.tags = normalizeList(args.tags, { maxItems: 24, maxLength: 48 });
                        }
                        if (args.status !== undefined && ALLOWED_NOTE_STATUSES.has(String(args.status).toLowerCase())) {
                            notepad.status = String(args.status).toLowerCase();
                        }
                        await storage.saveNotepadsMeta(data);
                        return notepad;
                    });
                    if (!updatedMeta) return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found' });

                    const added = [];
                    let removedCount = 0;
                    if ((Array.isArray(args.addKeypoints) && args.addKeypoints.length) || (Array.isArray(args.removeKeypointIds) && args.removeKeypointIds.length)) {
                        const content = await storage.readNoteContent(updatedMeta);
                        const kpResult = await storage.withKeypointWriteLock(updatedMeta.id, async () => {
                            const kpDoc = await storage.readNoteKeypoints(updatedMeta.id);
                            if (Array.isArray(args.removeKeypointIds) && args.removeKeypointIds.length) {
                                const removeSet = new Set(args.removeKeypointIds.map(String));
                                const before = kpDoc.keypoints.length;
                                kpDoc.keypoints = kpDoc.keypoints.filter(kp => !removeSet.has(kp.id));
                                removedCount = before - kpDoc.keypoints.length;
                            }
                            for (const item of Array.isArray(args.addKeypoints) ? args.addKeypoints : []) {
                                const rec = createKeypointRecord(content, updatedMeta.id, updatedMeta.version || 1, item, actor);
                                kpDoc.keypoints.push(rec);
                                added.push({ ...rec, located: locateKeypoint(content, rec) });
                            }
                            await storage.writeNoteKeypoints(updatedMeta.id, kpDoc);
                            return kpDoc.keypoints;
                        });
                        return toolSuccess({
                            kind: 'notepad',
                            id: updatedMeta.id,
                            version: updatedMeta.version || 1,
                            type: updatedMeta.type || 'scratch',
                            projects: updatedMeta.projects || [],
                            tags: updatedMeta.tags || [],
                            status: updatedMeta.status || 'active',
                            addedKeypoints: added,
                            removedCount,
                            totalKeypoints: kpResult.length
                        });
                    }

                    return toolSuccess({
                        kind: 'notepad',
                        id: updatedMeta.id,
                        version: updatedMeta.version || 1,
                        type: updatedMeta.type || 'scratch',
                        projects: updatedMeta.projects || [],
                        tags: updatedMeta.tags || [],
                        status: updatedMeta.status || 'active'
                    });
                }

                if (kind === 'canvas') {
                    const updated = await storage.withCanvasWriteLock(async () => {
                        const meta = await storage.readCanvasesMeta();
                        const canvas = (meta.canvases || []).find(c => c.id === id);
                        if (!canvas) return null;
                        if (args.type !== undefined) canvas.type = String(args.type).trim().toLowerCase() || canvas.type;
                        if (args.projects !== undefined) canvas.projects = normalizeList(args.projects, { maxItems: 10, maxLength: 60 });
                        if (args.tags !== undefined) canvas.tags = normalizeList(args.tags, { maxItems: 24, maxLength: 48 });
                        if (args.status !== undefined && ALLOWED_NOTE_STATUSES.has(String(args.status).toLowerCase())) {
                            canvas.status = String(args.status).toLowerCase();
                        }
                        await storage.saveCanvasesMeta(meta);
                        return canvas;
                    });
                    if (!updated) return toolError({ code: 'CANVAS_NOT_FOUND', error: 'Canvas not found' });
                    return toolSuccess({ kind: 'canvas', canvas: updated });
                }

                if (kind === 'thought') {
                    const updated = await storage.withThoughtWriteLock(async () => {
                        const existing = await storage.readThought(id);
                        if (!existing) return null;
                        const next = { ...existing };
                        if (args.tags !== undefined) next.tags = normalizeList(args.tags, { maxItems: 24, maxLength: 48 });
                        if (args.projects !== undefined) next.projects = normalizeList(args.projects, { maxItems: 10, maxLength: 60 });
                        if (args.status !== undefined && ALLOWED_NOTE_STATUSES.has(String(args.status).toLowerCase())) {
                            next.status = String(args.status).toLowerCase();
                        }
                        await storage.writeThought(next);
                        return next;
                    });
                    if (!updated) return toolError({ code: 'THOUGHT_NOT_FOUND', error: 'Thought not found' });
                    return toolSuccess({ kind: 'thought', thought: updated });
                }

                return toolError({ code: 'INVALID_KIND', error: 'kind must be notepad, thought, or canvas' });
            }

            case 'edit_article_content': {
                const noteId = String(args.noteId || '').trim();
                const baseVersion = Number(args.baseVersion);
                const edits = args.edits;
                const dryRun = Boolean(args.dryRun);

                if (!noteId || !Number.isInteger(baseVersion) || baseVersion < 1 || !Array.isArray(edits) || edits.length === 0) {
                    return toolError({
                        code: 'INVALID_PARAMS',
                        error: 'noteId, positive integer baseVersion, and non-empty edits[] are required'
                    });
                }

                const idemKey = !dryRun ? idempotencyStore.buildKey({
                    actorId: actor.id,
                    method: 'MCP',
                    scope: `edit_article_content:${noteId}`,
                    key: args.idempotencyKey
                }) : '';
                if (idemKey) {
                    const cached = idempotencyStore.get(idemKey);
                    if (cached) return toolSuccess({ ...cached, idempotentReplay: true });
                }

                const outcome = await storage.withNotepadWriteLock(async () => {
                    const { data, notepad } = await findNotepadById(noteId);
                    if (!notepad) return { error: { code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found' } };

                    if (actor.kind === 'agent') {
                        for (const op of edits) {
                            if (op?.action === 'overwrite') {
                                return {
                                    error: {
                                        code: 'AGENT_OVERWRITE_FORBIDDEN',
                                        error: 'Agents are not allowed to overwrite full notes',
                                        recoveryHint: 'Use targeted replace/replace_section/append_to_section edits instead.'
                                    }
                                };
                            }
                            if ((notepad.type || 'scratch') === 'log' && !LOG_ALLOWED_AGENT_ACTIONS.has(op?.action)) {
                                return {
                                    error: {
                                        code: 'LOG_APPEND_ONLY',
                                        error: 'Log documents only allow append or append_to_section operations for agents',
                                        recoveryHint: 'Use action="append" or action="append_to_section" on log documents.'
                                    }
                                };
                            }
                        }
                    }

                    const currentVersion = notepad.version || 1;
                    const currentContent = await storage.readNoteContent(notepad);

                    if (currentVersion !== baseVersion) {
                        return {
                            error: {
                                code: 'VERSION_CONFLICT',
                                error: 'Notepad has been updated since baseVersion',
                                retryable: true,
                                currentVersion,
                                outline: buildOutline(currentContent),
                                recoveryHint: 'Fetch the latest section/outline and retry with currentVersion.'
                            }
                        };
                    }

                    const batch = applyNoteEdits(currentContent, edits);
                    if (!batch.ok) {
                        return {
                            error: {
                                code: String(batch.errorCode || 'EDIT_FAILED').toUpperCase(),
                                error: batch.error,
                                index: batch.index,
                                retryable: true,
                                outline: buildOutline(currentContent),
                                recoveryHint: 'Inspect outline or target text and retry.'
                            }
                        };
                    }

                    if (dryRun) {
                        return {
                            payload: {
                                dryRun: true,
                                noteId,
                                baseVersion,
                                modified: batch.modified,
                                results: batch.results,
                                previewLength: batch.content.length
                            }
                        };
                    }

                    if (!batch.modified) {
                        return {
                            payload: {
                                success: true,
                                noteId,
                                modified: false,
                                version: currentVersion,
                                results: batch.results
                            }
                        };
                    }

                    if (shouldRouteToProposal(actor, notepad, edits)) {
                        const proposal = buildProposalRecord({
                            notepad,
                            currentContent,
                            afterContent: batch.content,
                            edits,
                            actor,
                            summary: args.summary,
                            citations: args.citations
                        });
                        await saveNewProposal(storage, proposal);
                        return {
                            proposalCreated: proposal,
                            payload: {
                                success: true,
                                mode: 'proposal',
                                proposalCreated: true,
                                noteId,
                                modified: false,
                                version: currentVersion,
                                proposal
                            }
                        };
                    }

                    await storage.writeNoteContent(notepad, batch.content);
                    notepad.updatedAt = Date.now();
                    notepad.version = currentVersion + 1;
                    await storage.saveNotepadsMeta(data);

                    const ledgerEntry = createLedgerEntry({
                        beforeContent: currentContent,
                        afterContent: batch.content,
                        edits,
                        baseVersion: currentVersion,
                        version: notepad.version,
                        actor,
                        summary: args.summary
                    });
                    await appendNotepadLedgerEntry(storage, notepad.id, ledgerEntry);

                    return {
                        broadcast: { content: batch.content, version: notepad.version },
                        payload: {
                            success: true,
                            mode: 'direct',
                            noteId,
                            modified: true,
                            version: notepad.version,
                            ledgerEntryId: ledgerEntry.entryId,
                            results: batch.results,
                            summary: String(args.summary || '').trim() || undefined
                        }
                    };
                });

                if (outcome.error) {
                    return toolError(outcome.error);
                }
                if (outcome.proposalCreated) {
                    broadcastWebSocketMessage?.({
                        type: 'proposals_update',
                        action: 'created',
                        proposal: outcome.proposalCreated
                    });
                }
                if (outcome.broadcast) {
                    broadcastUpdate?.(noteId, outcome.broadcast.content, actor.id, outcome.broadcast.version, {
                        contentHash: hashContent(outcome.broadcast.content)
                    });
                    scheduleIndexNotepads(250);
                }
                if (idemKey) idempotencyStore.set(idemKey, outcome.payload);
                return toolSuccess(outcome.payload);
            }

            case 'get_edit_history': {
                const noteId = String(args.noteId || '').trim();
                if (!noteId) return toolError({ code: 'INVALID_PARAMS', error: 'noteId is required' });
                const { notepad } = await findNotepadById(noteId);
                if (!notepad) return toolError({ code: 'NOTEPAD_NOT_FOUND', error: 'Notepad not found' });
                const history = await buildEditHistoryView(storage, notepad.id, { limit: args.limit || 12 });
                return toolSuccess({
                    noteId: notepad.id,
                    title: notepad.name || notepad.id,
                    version: notepad.version || 1,
                    ...history
                });
            }

            default:
                return null;
        }
    }

    app.post('/api/mcp', async (req, res) => {
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
            return res.status(400).json({
                jsonrpc: '2.0',
                id: body && typeof body === 'object' ? (body.id ?? null) : null,
                error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object with method' }
            });
        }

        const { id, method, params } = body;

        // Notifications (no id) return 202 Accepted with empty body
        if (id === undefined || id === null) {
            if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
                return res.status(202).end();
            }
            return res.status(202).end();
        }

        if (method === 'initialize') {
            return res.json({
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: MCP_PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: MCP_SERVER_INFO
                }
            });
        }

        if (method === 'ping') {
            return res.json({ jsonrpc: '2.0', id, result: {} });
        }

        if (method === 'tools/list') {
            return res.json({
                jsonrpc: '2.0',
                id,
                result: { tools: TOOL_DEFINITIONS }
            });
        }

        if (method === 'tools/call') {
            const toolName = String(params?.name || '').trim();
            const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
            if (!toolName) {
                return res.json({
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32602, message: 'Invalid params: tools/call requires params.name' }
                });
            }
            try {
                const result = await handleToolCall(toolName, toolArgs, req);
                if (!result) {
                    return res.json({
                        jsonrpc: '2.0',
                        id,
                        error: { code: -32601, message: `Unknown tool: ${toolName}` }
                    });
                }
                return res.json({
                    jsonrpc: '2.0',
                    id,
                    result
                });
            } catch (err) {
                if (err.statusCode) {
                    return res.json({
                        jsonrpc: '2.0',
                        id,
                        result: toolError({ code: err.code || 'TOOL_ERROR', error: err.message })
                    });
                }
                console.error(`[mcp] tool "${toolName}" failed:`, err);
                return res.json({
                    jsonrpc: '2.0',
                    id,
                    result: toolError({ code: 'INTERNAL_ERROR', error: err.message || 'Internal tool error' })
                });
            }
        }

        return res.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` }
        });
    });
}

module.exports = {
    registerMcpRoutes,
    TOOL_DEFINITIONS,
    MCP_PROTOCOL_VERSION,
    MCP_SERVER_INFO
};
