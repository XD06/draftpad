/*
 * Sidecar organization metadata normalization and cross-domain aggregation
 * for notepads, thoughts, and canvases (type / projects / tags / status).
 * Preserves legacy default 'active' while routing new unclassified items to 'inbox'.
 */
'use strict';

const ALLOWED_NOTE_TYPES = new Set(['scratch', 'project', 'reference', 'log']);
const ALLOWED_STATUSES = new Set(['inbox', 'active', 'archived']);

function normalizeSidecarList(list, { maxItems = 10, maxLength = 60 } = {}) {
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

function normalizeNoteType(value, fallback = 'scratch') {
    const clean = String(value || '').trim().toLowerCase();
    return ALLOWED_NOTE_TYPES.has(clean) ? clean : fallback;
}

function isValidNoteType(value) {
    return ALLOWED_NOTE_TYPES.has(String(value || '').trim().toLowerCase());
}

function isValidStatus(value) {
    return ALLOWED_STATUSES.has(String(value || '').trim().toLowerCase());
}

// Legacy items without an explicit status normalize to 'active' so upgrading
// does not flood the inbox. Newly created items without explicit status,
// projects, or non-scratch type default to 'inbox'.
function resolveEffectiveStatus(entry) {
    const clean = String(entry?.status || '').trim().toLowerCase();
    return ALLOWED_STATUSES.has(clean) ? clean : 'active';
}

function resolveNewItemStatus({ status, projects, type } = {}) {
    const explicit = String(status || '').trim().toLowerCase();
    if (ALLOWED_STATUSES.has(explicit)) return explicit;
    const hasProjects = Array.isArray(projects) && projects.length > 0;
    const cleanType = String(type || '').trim().toLowerCase();
    const hasExplicitNonScratchType = Boolean(cleanType && cleanType !== 'scratch' && cleanType !== 'freeform');
    return (hasProjects || hasExplicitNonScratchType) ? 'active' : 'inbox';
}

function normalizeNotepadMetaView(notepad) {
    if (!notepad || typeof notepad !== 'object') return notepad;
    return {
        ...notepad,
        type: normalizeNoteType(notepad.type, 'scratch'),
        projects: normalizeSidecarList(notepad.projects, { maxItems: 10, maxLength: 60 }),
        tags: normalizeSidecarList(notepad.tags, { maxItems: 24, maxLength: 48 }),
        status: resolveEffectiveStatus(notepad)
    };
}

function matchesOrgFilters(item, { project = '', type = '', status = '', includeArchived = false } = {}) {
    const effectiveStatus = resolveEffectiveStatus(item);
    const statusFilter = String(status || '').trim().toLowerCase();
    if (statusFilter) {
        if (effectiveStatus !== statusFilter) return false;
    } else if (!includeArchived && effectiveStatus === 'archived') {
        return false;
    }

    const typeFilter = String(type || '').trim().toLowerCase();
    if (typeFilter) {
        const effectiveType = String(item?.type || 'scratch').trim().toLowerCase();
        if (effectiveType !== typeFilter) return false;
    }

    const projectFilter = String(project || '').trim().toLowerCase();
    if (projectFilter) {
        const projects = Array.isArray(item?.projects) ? item.projects : [];
        if (!projects.some(p => String(p || '').trim().toLowerCase() === projectFilter)) return false;
    }

    return true;
}

// Aggregate notepads, thoughts, and canvases by project collection and status.
function aggregateByProjects({ notepads = [], thoughts = [], canvases = [], includeArchived = false } = {}) {
    const map = new Map();

    function ensureProject(name) {
        const key = name.toLowerCase();
        if (!map.has(key)) {
            map.set(key, {
                name,
                total: 0,
                counts: { notepads: 0, thoughts: 0, canvases: 0 },
                items: []
            });
        }
        return map.get(key);
    }

    function collect(list, kind, toSummary) {
        for (const item of Array.isArray(list) ? list : []) {
            if (!item || !item.id) continue;
            const status = resolveEffectiveStatus(item);
            if (!includeArchived && status === 'archived') continue;
            const projects = normalizeSidecarList(item.projects, { maxItems: 10, maxLength: 60 });
            for (const proj of projects) {
                const bucket = ensureProject(proj);
                bucket.total += 1;
                if (kind === 'notepad') bucket.counts.notepads += 1;
                else if (kind === 'thought') bucket.counts.thoughts += 1;
                else if (kind === 'canvas') bucket.counts.canvases += 1;
                bucket.items.push(toSummary(item, status));
            }
        }
    }

    collect(notepads, 'notepad', (n, status) => ({
        kind: 'notepad',
        id: n.id,
        title: n.name || n.id,
        type: normalizeNoteType(n.type, 'scratch'),
        status,
        version: n.version || 1,
        updatedAt: Number(n.updatedAt || n.createdAt || 0)
    }));

    collect(canvases, 'canvas', (c, status) => ({
        kind: 'canvas',
        id: c.id,
        title: c.name || '未命名画布',
        type: String(c.type || 'freeform'),
        status,
        version: c.version || 1,
        updatedAt: Number(c.updatedAt || c.createdAt || 0)
    }));

    collect(thoughts, 'thought', (t, status) => ({
        kind: 'thought',
        id: t.id,
        title: String(t.text || '').split('\n')[0].slice(0, 80) || 'Thought',
        type: 'thought',
        status,
        updatedAt: Number(t.updatedAt || t.createdAt || 0)
    }));

    const projects = Array.from(map.values()).map(bucket => {
        bucket.items.sort((a, b) => b.updatedAt - a.updatedAt);
        return bucket;
    });
    projects.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    return projects;
}

module.exports = {
    ALLOWED_NOTE_TYPES,
    ALLOWED_STATUSES,
    normalizeSidecarList,
    normalizeNoteType,
    isValidNoteType,
    isValidStatus,
    resolveEffectiveStatus,
    resolveNewItemStatus,
    normalizeNotepadMetaView,
    matchesOrgFilters,
    aggregateByProjects
};
