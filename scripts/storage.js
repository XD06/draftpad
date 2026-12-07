const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const {
    sanitizeFilename,
    getNotepadFilePath,
    migrateDefaultNotepad
} = require('./notepad-migration');
const s3 = require('./s3-service');
const {
    assertValidAgentRun,
    assertValidTerminalAgentRun,
    hashIdempotencyKey,
    isAgentRunStatus,
    isSha256,
    isTerminalAgentRunStatus,
    toActiveAgentRunIndexEntry,
    validateSourceRef
} = require('./agent/agent-contracts');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const NOTEPADS_FILE = path.join(DATA_DIR, 'notepads.json');
const THOUGHTS_FILE = path.join(DATA_DIR, 'thoughts.json');
const INSTANT_DRAFTS_FILE = path.join(DATA_DIR, 'today-drafts.json');
const INSTANT_DRAFT_ARCHIVE_FILE = path.join(DATA_DIR, 'instant-drafts-archive.json');
const THOUGHTS_DIR = path.join(DATA_DIR, 'thoughts');
const META_DIR = path.join(DATA_DIR, 'thoughts.meta');
const RELATIONS_DIR = path.join(DATA_DIR, 'relations');
const SUPPRESSED_RELATIONS_DIR = path.join(DATA_DIR, 'relations.suppressed');
const INDEX_DIR = path.join(DATA_DIR, 'indexes');
const AGENT_RUNS_DIR = path.join(DATA_DIR, 'agent-runs');
const AGENT_RUNS_ACTIVE_INDEX_FILE = path.join(AGENT_RUNS_DIR, 'active-index.json');
const TRASH_DIR = path.join(DATA_DIR, 'trash');
const TRASH_NOTEPADS_DIR = path.join(TRASH_DIR, 'notepads');
const TRASH_THOUGHTS_DIR = path.join(TRASH_DIR, 'thoughts');
const TRASH_CANVASES_DIR = path.join(TRASH_DIR, 'canvases');
const TRASH_INDEX_FILE = path.join(TRASH_DIR, 'index.json');
const CANVASES_META_FILE = path.join(DATA_DIR, 'canvases-meta.json');
const CANVASES_DIR = path.join(DATA_DIR, 'canvases');
const CANVAS_PREVIEWS_DIR = path.join(DATA_DIR, 'canvases.previews');
const KEYPOINTS_DIR = path.join(DATA_DIR, 'keypoints');
const EDIT_LEDGER_DIR = path.join(DATA_DIR, 'edit-ledger');
const PROPOSALS_DIR = path.join(DATA_DIR, 'proposals');
const SHARE_THEME_FILE = path.join(DATA_DIR, 'share-theme.json');
const STORAGE_LAYOUT = process.env.STORAGE_LAYOUT === 'split' ? 'split' : 'legacy';
const STORAGE_BACKEND = process.env.STORAGE_BACKEND === 's3' ? 's3' : 'local';
const STORAGE_STATE_FILE = path.join(__dirname, '..', 'config', 'storage-state.json');

function cleanPrefix(prefix) {
    return String(prefix || '').replace(/^\/+|\/+$/g, '');
}

function readStorageState() {
    try {
        return JSON.parse(fsSync.readFileSync(STORAGE_STATE_FILE, 'utf8'));
    } catch {
        return {};
    }
}

let activeS3Prefix = cleanPrefix(readStorageState().activeS3Prefix || process.env.S3_PREFIX || '');
const s3NotepadKeyCache = new Map();
let storageInitialized = false;
let storageInitPromise = null;

// Async mutex for serializing Thought read-modify-write operations.
// Without this, concurrent POST/PATCH/DELETE requests can lose data
// because they each read the full thoughts array, mutate it, and save
// it back — the last writer wins and intermediate writes are lost.
let thoughtWriteLock = Promise.resolve();

async function withThoughtWriteLock(task) {
    const run = thoughtWriteLock.then(task, task);
    thoughtWriteLock = run.catch(() => {});
    return run;
}

// Async mutex for serializing Notepad/Note metadata read-modify-write.
// Without this, concurrent POST/PATCH/DELETE on notepads/notes can lose
// version numbers and content: each handler reads meta, mutates, and saves,
// so the last writer wins and intermediate writes are lost.
let notepadWriteLock = Promise.resolve();
async function withNotepadWriteLock(task) {
    const run = notepadWriteLock.then(task, task);
    notepadWriteLock = run.catch(() => {});
    return run;
}

let instantDraftWriteLock = Promise.resolve();
async function withInstantDraftWriteLock(task) {
    const run = instantDraftWriteLock.then(task, task);
    instantDraftWriteLock = run.catch(() => {});
    return run;
}

// Async mutex for serializing Canvas metadata + scene read-modify-write.
// Acyclic lock order: withCanvasWriteLock -> withTrashWriteLock (never reverse).
let canvasWriteLock = Promise.resolve();
async function withCanvasWriteLock(task) {
    const run = canvasWriteLock.then(task, task);
    canvasWriteLock = run.catch(() => {});
    return run;
}

// Per-note async mutex for sidecar keypoints/<noteId>.json writes.
// Acyclic lock order: withNotepadWriteLock -> withKeypointWriteLock -> withTrashWriteLock.
const keypointWriteLocks = new Map();
async function withKeypointWriteLock(noteId, task) {
    const key = safeId(noteId) || '__global__';
    const prev = keypointWriteLocks.get(key) || Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.catch(() => {});
    keypointWriteLocks.set(key, tail);
    tail.finally(() => {
        if (keypointWriteLocks.get(key) === tail) {
            keypointWriteLocks.delete(key);
        }
    });
    return run;
}

// Async mutex for co-authoring proposal read-modify-write operations.
// Acyclic lock order: withNotepadWriteLock / withThoughtWriteLock / withCanvasWriteLock
// -> withProposalWriteLock -> withRelationWriteLock -> withTrashWriteLock.
let proposalWriteLock = Promise.resolve();
async function withProposalWriteLock(task) {
    const run = proposalWriteLock.then(task, task);
    proposalWriteLock = run.catch(() => {});
    return run;
}

// AgentRun data is derived and must not block user content writes. Keep a
// dedicated single-process lock for the small run record + active index
// transaction; it intentionally does not promise cross-process S3 atomicity.
let agentRunWriteLock = Promise.resolve();
async function withAgentRunWriteLock(task) {
    const run = agentRunWriteLock.then(task, task);
    agentRunWriteLock = run.catch(() => {});
    return run;
}

// Trash index entries are read-modify-written by three different callers:
// the notepad/thought delete routes (holding their own locks) and the trash
// routes directly. Without its own mutex those writers last-wins each other:
// a fresh deletion can vanish from the index or an emptied entry reappear.
// This is the innermost lock: acquired below the notepad/thought/relation
// locks, never the reverse.
let trashWriteLock = Promise.resolve();
async function withTrashWriteLock(task) {
    const run = trashWriteLock.then(task, task);
    trashWriteLock = run.catch(() => {});
    return run;
}

function isS3Backend() {
    return STORAGE_BACKEND === 's3';
}

async function pathExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

async function readJSON(filePath, fallback) {
    try {
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return fallback;
        throw error;
    }
}

async function writeJSON(filePath, value) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(value, null, 2), 'utf8');
    // On Windows, fs.rename can fail with EPERM if the target file is briefly
    // locked by another concurrent operation or antivirus scan. Retry a few
    // times with a short delay before giving up.
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rename(tempPath, filePath);
            return;
        } catch (err) {
            if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
            if (attempt === 4) throw err;
            await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        }
    }
}

function s3Key(key) {
    const cleanKey = String(key || '').replace(/^\/+/, '');
    return activeS3Prefix ? `${activeS3Prefix}/${cleanKey}` : cleanKey;
}

async function setS3Prefix(prefix) {
    const clean = cleanPrefix(prefix);
    if (!clean) throw new Error('S3 prefix is required');
    activeS3Prefix = clean;
    s3NotepadKeyCache.clear();
    storageInitialized = false;
    storageInitPromise = null;
    await fs.mkdir(path.dirname(STORAGE_STATE_FILE), { recursive: true });
    await fs.writeFile(STORAGE_STATE_FILE, JSON.stringify({ activeS3Prefix: clean, updatedAt: Date.now() }, null, 2), 'utf8');
    return activeS3Prefix;
}

function getS3Prefix() {
    return activeS3Prefix;
}

async function s3ReadJSON(key, fallback) {
    return s3.getJSONObject(s3Key(key), fallback);
}

async function s3WriteJSON(key, value) {
    await s3.putObject(s3Key(key), JSON.stringify(value, null, 2), 'application/json');
}

async function s3PathExists(key) {
    return !!await s3.headObject(s3Key(key));
}

function safeId(id) {
    // Keep only filename-safe characters. This also neutralizes path traversal:
    // '../' becomes '___' (no dots, no separators), so the result can never
    // escape the target directory when used in path.join or as an S3 key.
    return String(id || '').replace(/[^A-Za-z0-9_-]/g, '_').trim();
}

function thoughtPath(id) {
    const filename = safeId(id);
    if (!filename) throw new Error('Thought id is required');
    return path.join(THOUGHTS_DIR, `${filename}.json`);
}

function agentRunPath(id) {
    const filename = safeId(id);
    if (!filename) throw new Error('AgentRun id is required');
    if (filename === 'active-index') throw new Error('AgentRun id is reserved');
    return path.join(AGENT_RUNS_DIR, `${filename}.json`);
}

function agentRunKey(id) {
    const filename = safeId(id);
    if (!filename) throw new Error('AgentRun id is required');
    if (filename === 'active-index') throw new Error('AgentRun id is reserved');
    return `agent-runs/${filename}.json`;
}

function normalizeAgentRunActiveIndex(index) {
    const deduped = new Map();
    for (const item of Array.isArray(index?.items) ? index.items : []) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || '').trim();
        const workflowId = String(item.workflowId || '').trim();
        const actorId = String(item.actorId || '').trim();
        const objectScope = String(item.objectScope || '').trim();
        const status = String(item.status || '').trim();
        const createdAt = Number(item.createdAt);
        const updatedAt = Number(item.updatedAt);
        const sourceValidation = validateSourceRef(item.primarySource);
        if (
            !id || safeId(id) !== id || id === 'active-index' || !workflowId || !actorId || !objectScope ||
            !isAgentRunStatus(status) || isTerminalAgentRunStatus(status) ||
            !Number.isSafeInteger(createdAt) || createdAt < 0 ||
            !Number.isSafeInteger(updatedAt) || updatedAt < createdAt ||
            !sourceValidation.valid
        ) {
            continue;
        }
        const idempotencyKeyHash = String(item.idempotencyKeyHash || '').trim();
        if (idempotencyKeyHash && !isSha256(idempotencyKeyHash)) continue;
        const normalized = {
            id,
            workflowId,
            actorId,
            objectScope,
            primarySource: sourceValidation.value,
            status,
            createdAt,
            updatedAt,
            ...(idempotencyKeyHash ? { idempotencyKeyHash } : {})
        };
        const existing = deduped.get(id);
        if (!existing || normalized.updatedAt >= existing.updatedAt) deduped.set(id, normalized);
    }
    return {
        version: 1,
        updatedAt: Number.isSafeInteger(Number(index?.updatedAt)) ? Number(index.updatedAt) : Date.now(),
        items: Array.from(deduped.values()).sort((left, right) => (
            right.updatedAt - left.updatedAt || String(left.id).localeCompare(String(right.id))
        ))
    };
}

function prepareAgentRunForStorage(run) {
    if (!run || typeof run !== 'object') throw new Error('AgentRun is required');
    const candidate = { ...run };
    if (candidate.idempotencyKey !== undefined) {
        const derivedHash = hashIdempotencyKey(candidate.idempotencyKey);
        if (candidate.idempotencyKeyHash && candidate.idempotencyKeyHash !== derivedHash) {
            throw new Error('AgentRun idempotencyKeyHash does not match idempotencyKey');
        }
        candidate.idempotencyKeyHash = derivedHash;
        delete candidate.idempotencyKey;
    }
    return isTerminalAgentRunStatus(candidate.status)
        ? assertValidTerminalAgentRun(candidate)
        : assertValidAgentRun(candidate);
}

// Timeline surfaces Thoughts being actively worked through (some subtasks
// done, some pending) above idle ones. Must stay in sync with the comparator
// in routes/thought-routes.js.
function thoughtSubtaskPartial(thought) {
    const items = Array.isArray(thought?.subItems) ? thought.subItems : [];
    if (items.length < 2) return false;
    const done = items.filter(item => item?.completed === true).length;
    return done > 0 && done < items.length;
}

function thoughtIndexEntryFrom(thought) {
    const subText = (Array.isArray(thought.subItems) ? thought.subItems : [])
        .map(item => String(item?.text || ''))
        .join('\n');
    const tagText = (Array.isArray(thought.tags) ? thought.tags : [])
        .map(tag => String(tag || ''))
        .join('\n');
    return {
        id: thought.id,
        type: 'thought',
        textPreview: String(thought.text || '').slice(0, 300),
        // Full search corpus (text + subtasks + tags, lowercased) so keyword
        // search can filter on the index alone instead of reading every
        // Thought object (S3: one GET per Thought).
        searchText: [String(thought.text || ''), subText, tagText]
            .filter(Boolean)
            .join('\n')
            .toLowerCase(),
        tags: Array.isArray(thought.tags) ? thought.tags : [],
        completed: !!thought.completed,
        pinned: thought.pinned === true,
        pinnedAt: Number(thought.pinnedAt || 0),
        subtaskPartial: thoughtSubtaskPartial(thought),
        createdAt: thought.createdAt || 0,
        updatedAt: thought.updatedAt || 0
    };
}

function thoughtIndexFrom(thoughts) {
    return {
        items: thoughts.map(thought => thoughtIndexEntryFrom(thought)),
        updatedAt: Date.now()
    };
}

function compareThoughtPageEntries(left, right, sort = 'updated') {
    if (sort === 'timeline') {
        const leftPinned = left.pinned === true;
        const rightPinned = right.pinned === true;
        if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
        if (leftPinned && rightPinned) {
            const pinnedAtDifference = Number(right.pinnedAt || 0) - Number(left.pinnedAt || 0);
            if (pinnedAtDifference) return pinnedAtDifference;
        }
        if ((left.completed === true) !== (right.completed === true)) {
            return left.completed === true ? 1 : -1;
        }
        const leftPartial = left.subtaskPartial === true;
        const rightPartial = right.subtaskPartial === true;
        if (leftPartial !== rightPartial) return leftPartial ? -1 : 1;
        return Number(right.createdAt || 0) - Number(left.createdAt || 0)
            || String(right.id).localeCompare(String(left.id));
    }
    return Number(right.updatedAt || right.createdAt || 0) - Number(left.updatedAt || left.createdAt || 0)
        || String(right.id).localeCompare(String(left.id));
}

function hasUsableThoughtPageIndex(index, sort = 'updated') {
    if (!Array.isArray(index?.items)) return false;
    return index.items.every(item => (
        item
        && typeof item.id === 'string'
        && Number.isFinite(Number(item.createdAt || 0))
        && Number.isFinite(Number(item.updatedAt || item.createdAt || 0))
        && (sort !== 'timeline' || (
            typeof item.pinned === 'boolean'
            && Number.isFinite(Number(item.pinnedAt || 0))
            && typeof item.completed === 'boolean'
            && typeof item.subtaskPartial === 'boolean'
        ))
    ));
}

function thoughtPageMatchesFilters(thought, { date = '', tag = '', status = 'all', updatedSince = null } = {}) {
    if (tag) {
        const expectedTag = String(tag).toLowerCase();
        if (!Array.isArray(thought.tags) || !thought.tags.some(value => String(value).toLowerCase() === expectedTag)) {
            return false;
        }
    }
    if (date) {
        const value = new Date(thought.createdAt || 0);
        const dateValue = `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
        if (dateValue !== date) return false;
    }
    if (status === 'todo' && thought.completed === true) return false;
    if (status === 'done' && thought.completed !== true) return false;
    if (updatedSince !== null && Number(thought.updatedAt || thought.createdAt || 0) <= updatedSince) return false;
    return true;
}

function createTrashId(type, sourceId) {
    return `${Date.now()}-${type}-${safeId(sourceId) || 'item'}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeTrashIndex(index) {
    const items = Array.isArray(index?.items) ? index.items.filter(item => item && item.trashId && item.type) : [];
    return {
        version: 1,
        updatedAt: Number.isFinite(Number(index?.updatedAt)) ? Number(index.updatedAt) : Date.now(),
        items: items.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0))
    };
}

function trashPayloadKey(type, trashId) {
    const folder = type === 'thought' ? 'thoughts' : (type === 'canvas' ? 'canvases' : 'notepads');
    return `trash/${folder}/${safeId(trashId)}.json`;
}

function trashPayloadPath(type, trashId) {
    const dir = type === 'thought' ? TRASH_THOUGHTS_DIR : (type === 'canvas' ? TRASH_CANVASES_DIR : TRASH_NOTEPADS_DIR);
    return path.join(dir, `${safeId(trashId)}.json`);
}

async function readTrashIndex() {
    await init();
    if (isS3Backend()) return normalizeTrashIndex(await s3ReadJSON('trash/index.json', { version: 1, items: [] }));
    return normalizeTrashIndex(await readJSON(TRASH_INDEX_FILE, { version: 1, items: [] }));
}

async function writeTrashIndex(index) {
    const payload = normalizeTrashIndex({ ...index, updatedAt: Date.now() });
    if (isS3Backend()) {
        await s3WriteJSON('trash/index.json', payload);
        return payload;
    }
    await writeJSON(TRASH_INDEX_FILE, payload);
    return payload;
}

async function writeTrashPayload(type, trashId, payload) {
    if (isS3Backend()) {
        await s3WriteJSON(trashPayloadKey(type, trashId), payload);
        return;
    }
    await writeJSON(trashPayloadPath(type, trashId), payload);
}

async function readTrashPayload(type, trashId) {
    if (isS3Backend()) return s3ReadJSON(trashPayloadKey(type, trashId), null);
    return readJSON(trashPayloadPath(type, trashId), null);
}

async function deleteTrashPayload(type, trashId) {
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(trashPayloadKey(type, trashId)));
        return;
    }
    await fs.rm(trashPayloadPath(type, trashId), { force: true });
}

function trashPreview(text) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

async function addTrashItem({ type, sourceId, title, preview, payload }) {
    return withTrashWriteLock(async () => {
        const now = Date.now();
        const trashId = createTrashId(type, sourceId);
        const item = {
            trashId,
            type,
            sourceId: String(sourceId || ''),
            title: String(title || 'Untitled'),
            preview: trashPreview(preview),
            deletedAt: now,
            originalUpdatedAt: payload?.notepad?.updatedAt || payload?.thought?.updatedAt || payload?.canvas?.updatedAt || payload?.draft?.updatedAt || payload?.notepad?.createdAt || payload?.thought?.createdAt || payload?.canvas?.createdAt || payload?.draft?.createdAt || 0,
            payloadKey: trashPayloadKey(type, trashId)
        };
        await writeTrashPayload(type, trashId, {
            version: 1,
            trashId,
            type,
            sourceId: item.sourceId,
            deletedAt: now,
            payload
        });
        const index = await readTrashIndex();
        index.items = [item, ...index.items.filter(existing => existing.trashId !== trashId)];
        await writeTrashIndex(index);
        return item;
    });
}

async function listTrashItems() {
    const index = await readTrashIndex();
    return index.items;
}

async function getTrashItem(trashId) {
    const index = await readTrashIndex();
    const item = index.items.find(entry => entry.trashId === trashId);
    if (!item) return null;
    const payload = await readTrashPayload(item.type, item.trashId);
    return payload ? { item, payload } : null;
}

async function deleteTrashItem(trashId) {
    return withTrashWriteLock(async () => {
        const index = await readTrashIndex();
        const item = index.items.find(entry => entry.trashId === trashId);
        if (!item) return false;
        await deleteTrashPayload(item.type, item.trashId);
        index.items = index.items.filter(entry => entry.trashId !== trashId);
        await writeTrashIndex(index);
        return true;
    });
}

async function emptyTrash() {
    return withTrashWriteLock(async () => {
        const index = await readTrashIndex();
        for (const item of index.items) {
            await deleteTrashPayload(item.type, item.trashId);
        }
        await writeTrashIndex({ version: 1, items: [] });
        return { success: true, deleted: index.items.length };
    });
}

async function writeThoughtIndex(thoughts) {
    await writeIndex('thoughts-index', thoughtIndexFrom(thoughts));
}

// Incrementally upsert a single entry in the thoughts index. Falls back to a
// full rebuild only when the existing index is missing or unusable, so single
// thought writes stay O(1) instead of re-reading every thought (S3: N GETs).
async function upsertThoughtIndexEntry(thought) {
    const index = await readIndex('thoughts-index');
    if (!hasUsableThoughtPageIndex(index, 'timeline')) {
        await writeThoughtIndex(await readThoughts());
        return;
    }
    const items = index.items.filter(item => item.id !== thought.id);
    items.unshift(thoughtIndexEntryFrom(thought));
    await writeIndex('thoughts-index', { items, updatedAt: Date.now() });
}

async function removeThoughtIndexEntry(id) {
    const index = await readIndex('thoughts-index');
    if (!hasUsableThoughtPageIndex(index, 'timeline')) {
        await writeThoughtIndex(await readThoughts());
        return;
    }
    await writeIndex('thoughts-index', {
        items: index.items.filter(item => item.id !== id),
        updatedAt: Date.now()
    });
}

async function readSplitThoughts() {
await fs.mkdir(THOUGHTS_DIR, { recursive: true });
const entries = await fs.readdir(THOUGHTS_DIR, { withFileTypes: true });

const thoughtEntries = entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'));
const thoughts = await Promise.all(
thoughtEntries.map(entry => readJSON(path.join(THOUGHTS_DIR, entry.name), null))
);

return thoughts
.filter(thought => thought && thought.id)
.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

async function readS3SplitThoughts() {
const entries = await s3.listObjects(s3Key('thoughts/'));

const thoughtEntries = entries.filter(entry => entry.key.endsWith('.json'));
const thoughts = await Promise.all(
thoughtEntries.map(entry => s3.getJSONObject(entry.key, null))
);

return thoughts
.filter(thought => thought && thought.id)
.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

async function saveSplitThoughts(thoughts) {
    await fs.mkdir(THOUGHTS_DIR, { recursive: true });
    const nextThoughts = Array.isArray(thoughts) ? thoughts.filter(thought => thought && thought.id) : [];
    const nextIds = new Set(nextThoughts.map(thought => `${safeId(thought.id)}.json`));
    const entries = await fs.readdir(THOUGHTS_DIR, { withFileTypes: true });

    for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.json') && !nextIds.has(entry.name)) {
            await fs.rm(path.join(THOUGHTS_DIR, entry.name), { force: true });
        }
    }

    for (const thought of nextThoughts) {
        await writeJSON(thoughtPath(thought.id), thought);
    }

    await writeThoughtIndex(nextThoughts);
}

async function saveS3SplitThoughts(thoughts) {
    const nextThoughts = Array.isArray(thoughts) ? thoughts.filter(thought => thought && thought.id) : [];
    const nextKeys = new Set(nextThoughts.map(thought => s3Key(`thoughts/${safeId(thought.id)}.json`)));
    const entries = await s3.listObjects(s3Key('thoughts/'));

    for (const entry of entries) {
        if (entry.key.endsWith('.json') && !nextKeys.has(entry.key)) {
            await s3.deleteObject(entry.key);
        }
    }

    for (const thought of nextThoughts) {
        await s3WriteJSON(`thoughts/${safeId(thought.id)}.json`, thought);
    }

    await writeThoughtIndex(nextThoughts);
}

async function initStorage() {
    if (isS3Backend()) {
        s3.initS3();

        if (!await s3PathExists('notepads.json')) {
            const now = Date.now();
            await s3WriteJSON('notepads.json', {
                notepads: [{ id: 'default', name: 'Default Notepad', createdAt: now, updatedAt: now }]
            });
        }

        if (!await s3PathExists('thoughts.json')) {
            await s3WriteJSON('thoughts.json', []);
        }

        if (!await s3PathExists('today-drafts.json')) {
            await s3WriteJSON('today-drafts.json', []);
        }

        if (!await s3PathExists('default.txt')) {
            await s3.putObject(s3Key('default.txt'), '', 'text/plain; charset=utf-8');
        }

        return;
    }

    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.mkdir(THOUGHTS_DIR, { recursive: true });
    await fs.mkdir(META_DIR, { recursive: true });
    await fs.mkdir(RELATIONS_DIR, { recursive: true });
    await fs.mkdir(SUPPRESSED_RELATIONS_DIR, { recursive: true });
    await fs.mkdir(INDEX_DIR, { recursive: true });
    await fs.mkdir(AGENT_RUNS_DIR, { recursive: true });
    await fs.mkdir(TRASH_NOTEPADS_DIR, { recursive: true });
    await fs.mkdir(TRASH_THOUGHTS_DIR, { recursive: true });
    await fs.mkdir(TRASH_CANVASES_DIR, { recursive: true });
    await fs.mkdir(CANVASES_DIR, { recursive: true });
    await fs.mkdir(CANVAS_PREVIEWS_DIR, { recursive: true });
    await fs.mkdir(KEYPOINTS_DIR, { recursive: true });

    if (!await pathExists(NOTEPADS_FILE)) {
        const now = Date.now();
        await writeJSON(NOTEPADS_FILE, {
            notepads: [{ id: 'default', name: 'Default Notepad', createdAt: now, updatedAt: now }]
        });
    }

    await migrateDefaultNotepad(DATA_DIR);

    if (!await pathExists(THOUGHTS_FILE)) {
        await writeJSON(THOUGHTS_FILE, []);
    }

    if (!await pathExists(INSTANT_DRAFTS_FILE)) {
        await writeJSON(INSTANT_DRAFTS_FILE, []);
    }
}

async function init() {
    if (storageInitialized) return;
    if (!storageInitPromise) {
        storageInitPromise = initStorage()
            .then(() => {
                storageInitialized = true;
            })
            .catch(error => {
                storageInitPromise = null;
                throw error;
            });
    }
    await storageInitPromise;
}

async function readThoughts() {
    await init();
    if (isS3Backend()) {
        if (STORAGE_LAYOUT === 'split') {
            return readS3SplitThoughts();
        }
        const thoughts = await s3ReadJSON('thoughts.json', []);
        return Array.isArray(thoughts) ? thoughts : [];
    }

    if (STORAGE_LAYOUT === 'split') {
        return readSplitThoughts();
    }
    const thoughts = await readJSON(THOUGHTS_FILE, []);
    return Array.isArray(thoughts) ? thoughts : [];
}

async function saveThoughts(thoughts) {
    await init();
    if (isS3Backend()) {
        if (STORAGE_LAYOUT === 'split') {
            await saveS3SplitThoughts(thoughts);
            return;
        }
        await s3WriteJSON('thoughts.json', Array.isArray(thoughts) ? thoughts : []);
        return;
    }

    if (STORAGE_LAYOUT === 'split') {
        await saveSplitThoughts(thoughts);
        return;
    }
    await writeJSON(THOUGHTS_FILE, Array.isArray(thoughts) ? thoughts : []);
}

async function readThought(id) {
    await init();
    if (isS3Backend()) {
        if (STORAGE_LAYOUT === 'split') {
            return s3ReadJSON(`thoughts/${safeId(id)}.json`, null);
        }
        const thoughts = await readThoughts();
        return thoughts.find(thought => thought.id === id) || null;
    }

    if (STORAGE_LAYOUT === 'split') {
        return readJSON(thoughtPath(id), null);
    }
    const thoughts = await readThoughts();
    return thoughts.find(thought => thought.id === id) || null;
}

// Batch-load Thoughts by id (relation graphs, index-page hydration). Legacy
// layouts read the whole collection once and index it — per-id readThought
// calls there each re-read the entire file; split layouts do one targeted
// read per id so a small id set never fetches the whole dataset. Duplicate
// ids collapse to a single read.
async function readThoughtsByIds(ids) {
    const uniqueIds = Array.from(new Set(
        (Array.isArray(ids) ? ids : [])
            .map(id => String(id || '').trim())
            .filter(Boolean)
    ));
    if (!uniqueIds.length) return new Map();

    if (STORAGE_LAYOUT === 'split') {
        const thoughts = await Promise.all(uniqueIds.map(id => readThought(id)));
        return new Map(uniqueIds.map((id, index) => [id, thoughts[index]]));
    }

    const byId = new Map((await readThoughts()).map(thought => [thought.id, thought]));
    return new Map(uniqueIds.map(id => [id, byId.get(id) || null]));
}

async function listThoughtsPage({
    query = '',
    date = '',
    tag = '',
    status = 'all',
    updatedSince = null,
    sort = 'updated',
    cursor = null,
    limit = 50
} = {}) {
    await init();
    if (STORAGE_LAYOUT !== 'split' || query) return null;

    const pageSort = sort === 'timeline' ? 'timeline' : 'updated';
    let index = await readIndex('thoughts-index');
    if (!hasUsableThoughtPageIndex(index, pageSort)) {
        const thoughts = await readThoughts();
        index = thoughtIndexFrom(thoughts);
        await writeThoughtIndex(thoughts);
    }

    const pageSize = Math.max(1, Math.min(Number(limit) || 50, 50));
    let entries = index.items
        .filter(thought => thoughtPageMatchesFilters(thought, { date, tag, status, updatedSince }))
        .sort((left, right) => compareThoughtPageEntries(left, right, pageSort));
    if (cursor) {
        entries = entries.filter(thought => compareThoughtPageEntries(thought, cursor, pageSort) > 0);
    }

    const hasMore = entries.length > pageSize;
    const pageEntries = entries.slice(0, pageSize);
    const items = await Promise.all(pageEntries.map(entry => readThought(entry.id)));
    if (items.some(item => !item?.id)) {
        // A concurrent write or an older index may reference an object that no
        // longer exists. Rebuild once, then let the route use its safe full-read
        // path for this request instead of returning a partial page.
        const thoughts = await readThoughts();
        await writeThoughtIndex(thoughts);
        return null;
    }

    return { items, hasMore, usedIndex: true };
}

// Lightweight keyword search for UI quick-pickers (e.g. manual relation
// search). Filters on the thoughts index (one small JSON read, even on S3)
// and only fetches the matched objects. An index without `searchText`
// (written before the field existed) falls back to a full read: a search
// must never silently return incomplete results.
// Pass `keywords` (array) for multi-keyword AND matching (every keyword must
// appear somewhere in text / subItems / tags); `query` keeps the legacy
// single-substring semantics.
async function searchThoughtsLight({ query = '', keywords = null, limit = 8 } = {}) {
    await init();
    const keywordList = Array.isArray(keywords)
        ? keywords.map(keyword => String(keyword || '').trim().toLowerCase()).filter(Boolean).slice(0, 8)
        : null;
    const q = keywordList ? '' : String(query || '').trim().toLowerCase();
    if (!keywordList && !q) return [];
    const cappedLimit = Math.max(1, Math.min(Number(limit) || 8, 20));

    const matchesThought = (thought, keyword) => {
        if (String(thought?.text || '').toLowerCase().includes(keyword)) return true;
        if ((thought?.subItems || []).some(item => String(item?.text || '').toLowerCase().includes(keyword))) return true;
        if ((thought?.tags || []).some(tag => String(tag || '').toLowerCase().includes(keyword))) return true;
        return false;
    };
    const matchFull = (thought) => {
        if (keywordList) return keywordList.every(keyword => matchesThought(thought, keyword));
        return matchesThought(thought, q);
    };
    const toLight = thought => ({
        id: thought.id,
        text: thought.text || '',
        subItems: Array.isArray(thought.subItems) ? thought.subItems : [],
        tags: Array.isArray(thought.tags) ? thought.tags : [],
        completed: thought.completed === true,
        pinned: thought.pinned === true,
        createdAt: thought.createdAt || 0,
        updatedAt: thought.updatedAt || thought.createdAt || 0
    });

    let index = await readIndex('thoughts-index');
    const hasSearchText = Array.isArray(index?.items) && index.items.every(item => (
        item
        && typeof item.id === 'string'
        && typeof item.searchText === 'string'
        && Number.isFinite(Number(item.updatedAt || item.createdAt || 0))
    ));
    // Self-heal instead of silently degrading: an index without searchText
    // (written before the field existed, or by legacy layouts that never
    // maintained the index) is rebuilt once from a complete read, so this
    // request stays exact and every later one filters on the index instead
    // of re-reading the whole collection on each keystroke.
    let preloadedThoughts = null;
    if (!hasSearchText) {
        preloadedThoughts = await readThoughts();
        index = thoughtIndexFrom(preloadedThoughts);
        await writeIndex('thoughts-index', index);
    }

    const matched = index.items
        .filter(item => keywordList
            ? keywordList.every(keyword => item.searchText.includes(keyword))
            : item.searchText.includes(q))
        .sort((left, right) => Number(right.updatedAt || right.createdAt || 0) - Number(left.updatedAt || left.createdAt || 0))
        .slice(0, cappedLimit);
    const byId = preloadedThoughts
        ? new Map(preloadedThoughts.map(thought => [thought.id, thought]))
        : await readThoughtsByIds(matched.map(entry => entry.id));
    return matched
        .map(entry => byId.get(entry.id))
        .filter(item => item?.id)
        .filter(matchFull)
        .map(toLight);
}

async function writeThought(thought) {
    if (!thought || !thought.id) {
        throw new Error('writeThought requires a thought with an id');
    }

    await init();
    if (isS3Backend()) {
        if (STORAGE_LAYOUT === 'split') {
            await s3WriteJSON(`thoughts/${safeId(thought.id)}.json`, thought);
            await upsertThoughtIndexEntry(thought);
            return;
        }

        const thoughts = await readThoughts();
        const index = thoughts.findIndex(item => item.id === thought.id);
        if (index >= 0) thoughts[index] = thought;
        else thoughts.unshift(thought);
        await saveThoughts(thoughts);
        await upsertThoughtIndexEntry(thought);
        return;
    }

    if (STORAGE_LAYOUT === 'split') {
        await writeJSON(thoughtPath(thought.id), thought);
        await upsertThoughtIndexEntry(thought);
        return;
    }

    const thoughts = await readThoughts();
    const index = thoughts.findIndex(item => item.id === thought.id);
    if (index >= 0) thoughts[index] = thought;
    else thoughts.unshift(thought);
    await saveThoughts(thoughts);
    await upsertThoughtIndexEntry(thought);
}

async function deleteThought(id) {
    await init();
    if (isS3Backend()) {
        if (STORAGE_LAYOUT === 'split') {
            const key = `thoughts/${safeId(id)}.json`;
            const existed = await s3PathExists(key);
            await s3.deleteObject(s3Key(key));
            await removeThoughtIndexEntry(id);
            return existed;
        }

        const thoughts = await readThoughts();
        const nextThoughts = thoughts.filter(thought => thought.id !== id);
        await saveThoughts(nextThoughts);
        await removeThoughtIndexEntry(id);
        return nextThoughts.length !== thoughts.length;
    }

    if (STORAGE_LAYOUT === 'split') {
        const filePath = thoughtPath(id);
        const existed = await pathExists(filePath);
        await fs.rm(filePath, { force: true });
        await removeThoughtIndexEntry(id);
        return existed;
    }

    const thoughts = await readThoughts();
    const nextThoughts = thoughts.filter(thought => thought.id !== id);
    await saveThoughts(nextThoughts);
    await removeThoughtIndexEntry(id);
    return nextThoughts.length !== thoughts.length;
}

async function readInstantDrafts() {
    await init();
    if (isS3Backend()) {
        const drafts = await s3ReadJSON('today-drafts.json', []);
        return Array.isArray(drafts) ? drafts : [];
    }
    const drafts = await readJSON(INSTANT_DRAFTS_FILE, []);
    return Array.isArray(drafts) ? drafts : [];
}

async function saveInstantDrafts(drafts) {
    await init();
    const next = Array.isArray(drafts) ? drafts : [];
    if (isS3Backend()) {
        await s3WriteJSON('today-drafts.json', next);
        return;
    }
    await writeJSON(INSTANT_DRAFTS_FILE, next);
}

// 即时草稿归档：滑出 3 天窗口的记录不再删除，而是搬到这里长期保留。
// 界面上不展示（即时草稿视图只读窗口内数据），通过
// GET /api/instant-drafts/archive 读取；local/S3 差异与 today-drafts.json 一样
// 收敛在本文件，调用方不需要知道后端。
// ponytail: 单文件全量数组（一行草稿约 200 字节，万条仍是 MB 级）；真到十万条再按月分片。
async function readInstantDraftArchive() {
    await init();
    if (isS3Backend()) {
        const drafts = await s3ReadJSON('instant-drafts-archive.json', []);
        return Array.isArray(drafts) ? drafts : [];
    }
    const drafts = await readJSON(INSTANT_DRAFT_ARCHIVE_FILE, []);
    return Array.isArray(drafts) ? drafts : [];
}

async function saveInstantDraftArchive(drafts) {
    await init();
    const next = Array.isArray(drafts) ? drafts : [];
    if (isS3Backend()) {
        await s3WriteJSON('instant-drafts-archive.json', next);
        return;
    }
    await writeJSON(INSTANT_DRAFT_ARCHIVE_FILE, next);
}

async function readAgentRunUnsafe(id) {
    if (isS3Backend()) return s3ReadJSON(agentRunKey(id), null);
    return readJSON(agentRunPath(id), null);
}

async function writeAgentRunUnsafe(run) {
    if (isS3Backend()) {
        await s3WriteJSON(agentRunKey(run.id), run);
        return;
    }
    await writeJSON(agentRunPath(run.id), run);
}

async function readAgentRunActiveIndexUnsafe() {
    const fallback = { version: 1, items: [] };
    const index = isS3Backend()
        ? await s3ReadJSON('agent-runs/active-index.json', fallback)
        : await readJSON(AGENT_RUNS_ACTIVE_INDEX_FILE, fallback);
    return normalizeAgentRunActiveIndex(index);
}

async function writeAgentRunActiveIndexUnsafe(index) {
    const payload = normalizeAgentRunActiveIndex({ ...index, updatedAt: Date.now() });
    if (isS3Backend()) {
        await s3WriteJSON('agent-runs/active-index.json', payload);
        return payload;
    }
    await writeJSON(AGENT_RUNS_ACTIVE_INDEX_FILE, payload);
    return payload;
}

async function readAgentRun(id) {
    await init();
    return readAgentRunUnsafe(id);
}

async function readAgentRunActiveIndex() {
    await init();
    return readAgentRunActiveIndexUnsafe();
}

async function hasAgentRunActiveIndex() {
    await init();
    return isS3Backend()
        ? s3PathExists('agent-runs/active-index.json')
        : pathExists(AGENT_RUNS_ACTIVE_INDEX_FILE);
}

async function saveAgentRun(run) {
    return withAgentRunWriteLock(async () => {
        await init();
        const storedRun = prepareAgentRunForStorage(run);
        await writeAgentRunUnsafe(storedRun);

        const activeIndex = await readAgentRunActiveIndexUnsafe();
        const activeEntry = toActiveAgentRunIndexEntry(storedRun);
        activeIndex.items = activeIndex.items.filter(item => item.id !== storedRun.id);
        if (activeEntry) activeIndex.items.push(activeEntry);
        await writeAgentRunActiveIndexUnsafe(activeIndex);
        return storedRun;
    });
}

async function listActiveAgentRunSummaries() {
    const index = await readAgentRunActiveIndex();
    return index.items;
}

async function listNonterminalAgentRuns() {
    const summaries = await listActiveAgentRunSummaries();
    const runs = await Promise.all(summaries.map(summary => readAgentRun(summary.id)));
    return runs.filter((run, index) => {
        if (!run || run.id !== summaries[index].id || isTerminalAgentRunStatus(run.status)) return false;
        try {
            return !!toActiveAgentRunIndexEntry(run);
        } catch {
            return false;
        }
    });
}

async function listActiveAgentRuns() {
    return listNonterminalAgentRuns();
}

async function readStoredAgentRunsUnsafe() {
    if (isS3Backend()) {
        const activeIndexKey = s3Key('agent-runs/active-index.json');
        const entries = await s3.listObjects(s3Key('agent-runs/'));
        const runEntries = entries.filter(entry => (
            entry.key.endsWith('.json') && entry.key !== activeIndexKey
        ));
        const runs = await Promise.all(runEntries.map(entry => s3.getJSONObject(entry.key, null)));
        return runs.filter(run => run && run.id);
    }

    const entries = await fs.readdir(AGENT_RUNS_DIR, { withFileTypes: true });
    const runEntries = entries.filter(entry => (
        entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'active-index.json'
    ));
    const runs = await Promise.all(runEntries.map(entry => readJSON(path.join(AGENT_RUNS_DIR, entry.name), null)));
    return runs.filter(run => run && run.id);
}

async function rebuildAgentRunActiveIndex() {
    return withAgentRunWriteLock(async () => {
        await init();
        const runs = await readStoredAgentRunsUnsafe();
        const entries = [];
        for (const run of runs) {
            try {
                const entry = toActiveAgentRunIndexEntry(run);
                if (entry) entries.push(entry);
            } catch {
                // AgentRun records are derived data. A corrupt record must not
                // prevent valid nonterminal runs from recovering after restart.
            }
        }
        return writeAgentRunActiveIndexUnsafe({ version: 1, items: entries });
    });
}

async function readThoughtMeta(id) {
    if (isS3Backend()) return s3ReadJSON(`thoughts.meta/${safeId(id)}.json`, null);
    return readJSON(path.join(META_DIR, `${safeId(id)}.json`), null);
}

async function writeThoughtMeta(id, meta) {
    if (isS3Backend()) {
        await s3WriteJSON(`thoughts.meta/${safeId(id)}.json`, meta);
        return;
    }
    await writeJSON(path.join(META_DIR, `${safeId(id)}.json`), meta);
}

async function deleteThoughtMeta(id) {
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`thoughts.meta/${safeId(id)}.json`));
        return;
    }
    await fs.rm(path.join(META_DIR, `${safeId(id)}.json`), { force: true });
}

async function readRelations(id) {
    if (isS3Backend()) return s3ReadJSON(`relations/${safeId(id)}.json`, { id, edges: [] });
    return readJSON(path.join(RELATIONS_DIR, `${safeId(id)}.json`), { id, edges: [] });
}

async function readRelationCount(id) {
    const relations = await readRelations(id);
    return Array.isArray(relations.edges) ? relations.edges.length : 0;
}

async function writeRelations(id, relations) {
    if (isS3Backend()) {
        await s3WriteJSON(`relations/${safeId(id)}.json`, relations);
        return;
    }
    await writeJSON(path.join(RELATIONS_DIR, `${safeId(id)}.json`), relations);
}

async function deleteRelations(id) {
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`relations/${safeId(id)}.json`));
        return;
    }
    await fs.rm(path.join(RELATIONS_DIR, `${safeId(id)}.json`), { force: true });
}

async function readSuppressedRelations(id) {
    const fallback = { id, edges: [] };
    if (isS3Backend()) return s3ReadJSON(`relations.suppressed/${safeId(id)}.json`, fallback);
    return readJSON(path.join(SUPPRESSED_RELATIONS_DIR, `${safeId(id)}.json`), fallback);
}

async function writeSuppressedRelations(id, suppressed) {
    const payload = {
        id,
        edges: Array.isArray(suppressed?.edges) ? suppressed.edges : [],
        updatedAt: Date.now()
    };
    if (isS3Backend()) {
        await s3WriteJSON(`relations.suppressed/${safeId(id)}.json`, payload);
        return;
    }
    await writeJSON(path.join(SUPPRESSED_RELATIONS_DIR, `${safeId(id)}.json`), payload);
}

async function suppressRelation(sourceId, targetId, reason = 'user_deleted') {
    const source = safeId(sourceId);
    const target = safeId(targetId);
    if (!source || !target) return null;

    const suppressed = await readSuppressedRelations(source);
    const edges = Array.isArray(suppressed.edges) ? suppressed.edges : [];
    const existing = edges.find(edge => edge.targetId === target);

    if (existing) {
        existing.reason = reason;
        existing.updatedAt = Date.now();
    } else {
        edges.push({
            targetId: target,
            reason,
            createdAt: Date.now(),
            updatedAt: Date.now()
        });
    }

    const next = { id: source, edges };
    await writeSuppressedRelations(source, next);
    return next;
}

async function deleteSuppressedRelations(id) {
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`relations.suppressed/${safeId(id)}.json`));
        return;
    }
    await fs.rm(path.join(SUPPRESSED_RELATIONS_DIR, `${safeId(id)}.json`), { force: true });
}

async function removeSuppressedRelationReferences(targetId) {
    const safeTargetId = safeId(targetId);
    if (!safeTargetId) return 0;

    const cleanSuppressed = (suppressed) => {
        if (!suppressed || !Array.isArray(suppressed.edges)) return false;
        const nextEdges = suppressed.edges.filter(edge => edge.targetId !== safeTargetId);
        if (nextEdges.length !== suppressed.edges.length) {
            suppressed.edges = nextEdges;
            suppressed.updatedAt = Date.now();
            return true;
        }
        return false;
    };

    if (isS3Backend()) {
        const entries = await s3.listObjects(s3Key('relations.suppressed/'));
        const relationEntries = entries.filter(entry => entry.key.endsWith('.json'));

        const allSuppressed = await Promise.all(
            relationEntries.map(async (entry) => ({ entry, data: await s3.getJSONObject(entry.key, null) }))
        );

        const toUpdate = allSuppressed.filter(({ data }) => cleanSuppressed(data));

        await Promise.all(
            toUpdate.map(({ entry, data }) =>
                s3.putObject(entry.key, JSON.stringify(data, null, 2), 'application/json')
            )
        );

        return toUpdate.length;
    }

    await fs.mkdir(SUPPRESSED_RELATIONS_DIR, { recursive: true });
    const entries = await fs.readdir(SUPPRESSED_RELATIONS_DIR, { withFileTypes: true }).catch(() => []);

    const allLocal = await Promise.all(
        entries
            .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
            .map(async (entry) => {
                const filePath = path.join(SUPPRESSED_RELATIONS_DIR, entry.name);
                const data = await readJSON(filePath, null);
                return { filePath, data };
            })
    );

    const localToUpdate = allLocal.filter(({ data }) => cleanSuppressed(data));

    await Promise.all(
        localToUpdate.map(({ filePath, data }) => writeJSON(filePath, data))
    );

    return localToUpdate.length;
}

async function removeRelationReferences(targetId) {
const removeFromRelations = (relations) => {
const edges = Array.isArray(relations.edges) ? relations.edges : [];
const suggestions = Array.isArray(relations.suggestions) ? relations.suggestions : [];
const nextEdges = edges.filter(edge => edge.targetId !== targetId);
const nextSuggestions = suggestions.filter(edge => edge.targetId !== targetId);
const changed = nextEdges.length !== edges.length || nextSuggestions.length !== suggestions.length;
if (changed) {
relations.edges = nextEdges;
relations.suggestions = nextSuggestions;
relations.computedAt = Date.now();
}
return changed;
};

if (isS3Backend()) {
const entries = await s3.listObjects(s3Key('relations/'));
const relationEntries = entries.filter(entry => entry.key.endsWith('.json'));

// Read all relation files in parallel
const allRelations = await Promise.all(
relationEntries.map(async (entry) => ({
entry,
data: await s3.getJSONObject(entry.key, null)
}))
);

// Filter to only those that need updating
const toUpdate = allRelations.filter(({ data }) => data && removeFromRelations(data));

// Write back in parallel
await Promise.all(
toUpdate.map(({ entry, data }) =>
s3.putObject(entry.key, JSON.stringify(data, null, 2), 'application/json')
)
);

const affectedIds = toUpdate
.map(({ data }) => data.id)
.filter(Boolean);

return { updated: toUpdate.length, affectedIds };
}

await fs.mkdir(RELATIONS_DIR, { recursive: true });
const entries = await fs.readdir(RELATIONS_DIR, { withFileTypes: true }).catch(() => []);

// Read all relation files in parallel
const allLocalRelations = await Promise.all(
entries
.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
.map(async (entry) => {
const filePath = path.join(RELATIONS_DIR, entry.name);
const data = await readJSON(filePath, null);
return { filePath, data, entryName: entry.name };
})
);

// Filter to only those that need updating
const localToUpdate = allLocalRelations.filter(({ data }) => data && removeFromRelations(data));

// Write back in parallel
await Promise.all(
localToUpdate.map(({ filePath, data }) => writeJSON(filePath, data))
);

const localAffectedIds = localToUpdate
.map(({ data, entryName }) => data.id || path.basename(entryName, '.json'))
.filter(Boolean);

return { updated: localToUpdate.length, affectedIds: localAffectedIds };
}

async function readNotepadsMeta() {
    await init();
    if (isS3Backend()) {
        const data = await s3ReadJSON('notepads.json', { notepads: [] });
        return {
            notepads: Array.isArray(data.notepads) ? data.notepads : []
        };
    }

    const data = await readJSON(NOTEPADS_FILE, { notepads: [] });
    return {
        notepads: Array.isArray(data.notepads) ? data.notepads : []
    };
}

async function saveNotepadsMeta(data) {
    await init();
    if (isS3Backend()) {
        await s3WriteJSON('notepads.json', {
            notepads: Array.isArray(data?.notepads) ? data.notepads : []
        });
        return;
    }

    await writeJSON(NOTEPADS_FILE, {
        notepads: Array.isArray(data?.notepads) ? data.notepads : []
    });
}

async function getS3NotepadKey(notepad) {
    if (notepad?.id === 'default') return 'default.txt';

    const nameKey = `${sanitizeFilename(notepad.name)}.txt`;
    const idKey = `${sanitizeFilename(notepad.id)}.txt`;
    const cacheKey = `${activeS3Prefix}:${notepad?.id || ''}:${notepad?.name || ''}`;
    const cachedKey = s3NotepadKeyCache.get(cacheKey);
    if (cachedKey) return cachedKey;

    // Two HeadObject probes in parallel (not sequential): cold read drops
    // from 2 sequential RTT + 1 GET to 1 parallel RTT + 1 GET. Preference
    // order (nameKey > idKey) is preserved.
    const [nameExists, idExists] = await Promise.all([
        s3PathExists(nameKey),
        s3PathExists(idKey)
    ]);
    if (nameExists) {
        s3NotepadKeyCache.set(cacheKey, nameKey);
        return nameKey;
    }
    if (idExists) {
        s3NotepadKeyCache.set(cacheKey, idKey);
        return idKey;
    }
    s3NotepadKeyCache.set(cacheKey, nameKey);
    return nameKey;
}

async function readNoteContent(notepad) {
    await init();
    if (isS3Backend()) {
        const key = await getS3NotepadKey(notepad);
        return await s3.getObject(s3Key(key)) || '';
    }

    const notePath = await getNotepadFilePath(notepad, DATA_DIR);
    return fs.readFile(notePath, 'utf8').catch(() => '');
}

// Same content, but a failed read is an error instead of an empty article.
// Maintenance tools that treat "no content" as "no references" (orphan asset
// GC) must not silently lose a root when the disk/S3 read fails: an unreadable
// article would otherwise look like it references nothing.
async function readNoteContentStrict(notepad) {
    await init();
    if (isS3Backend()) {
        const key = await getS3NotepadKey(notepad);
        const content = await s3.getObject(s3Key(key));
        return content === null || content === undefined ? '' : content;
    }

    const notePath = await getNotepadFilePath(notepad, DATA_DIR);
    try {
        return await fs.readFile(notePath, 'utf8');
    } catch (error) {
        // A notepad created but never saved legitimately has no file yet.
        if (error.code === 'ENOENT') return '';
        throw error;
    }
}

async function writeNoteContent(notepad, content) {
    await init();
    const safeContent = content || '';
    if (isS3Backend()) {
        const key = await getS3NotepadKey(notepad);
        await s3.putObject(s3Key(key), safeContent, 'text/plain; charset=utf-8');
        if (notepad?.id && notepad.id !== 'default') {
            s3NotepadKeyCache.set(`${activeS3Prefix}:${notepad.id}:${notepad.name || ''}`, key);
        }
        return;
    }

    const notePath = await getNotepadFilePath(notepad, DATA_DIR);
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    const tempPath = `${notePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tempPath, safeContent, 'utf8');
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rename(tempPath, notePath);
            return;
        } catch (err) {
            if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
            if (attempt === 4) throw err;
            await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        }
    }
}

async function deleteNoteContent(notepad) {
    await init();
    if (isS3Backend()) {
        const key = await getS3NotepadKey(notepad);
        await s3.deleteObject(s3Key(key));

        if (notepad?.id) {
            const fallbackKey = `${sanitizeFilename(notepad.id)}.txt`;
            if (fallbackKey !== key) {
                await s3.deleteObject(s3Key(fallbackKey));
            }
        }
        return;
    }

    const notePath = await getNotepadFilePath(notepad, DATA_DIR);
    await fs.rm(notePath, { force: true });

    if (notepad?.id) {
        const fallbackPath = path.join(DATA_DIR, `${sanitizeFilename(notepad.id)}.txt`);
        if (fallbackPath !== notePath) {
            await fs.rm(fallbackPath, { force: true });
        }
    }
}

function uniqueRestoredName(name, notepads) {
    const base = String(name || 'Restored Notepad');
    if (!notepads.some(item => item.name === base)) return base;
    let counter = 1;
    let candidate = `${base} restored`;
    while (notepads.some(item => item.name === candidate)) {
        counter++;
        candidate = `${base} restored ${counter}`;
    }
    return candidate;
}

function uniqueRestoredId(id, existingIds) {
    const base = safeId(id) || `restored-${Date.now()}`;
    if (!existingIds.has(base)) return base;
    let counter = 1;
    let candidate = `${base}-restored`;
    while (existingIds.has(candidate)) {
        counter++;
        candidate = `${base}-restored-${counter}`;
    }
    return candidate;
}

async function moveNotepadToTrash(notepad) {
    if (!notepad?.id) throw new Error('moveNotepadToTrash requires a notepad');
    const content = await readNoteContent(notepad);
    return addTrashItem({
        type: 'notepad',
        sourceId: notepad.id,
        title: notepad.name || notepad.id,
        preview: content,
        payload: {
            notepad: { ...notepad },
            content: content || ''
        }
    });
}

async function moveThoughtToTrash(thought) {
    if (!thought?.id) throw new Error('moveThoughtToTrash requires a thought');
    const meta = await readThoughtMeta(thought.id);
    const relations = await readRelations(thought.id);
    const suppressed = await readSuppressedRelations(thought.id);
    const subText = (thought.subItems || []).map(item => item.text || '').join(' ');
    return addTrashItem({
        type: 'thought',
        sourceId: thought.id,
        title: String(thought.text || '').split('\n')[0].slice(0, 80) || 'Thought',
        preview: [thought.text || '', subText].filter(Boolean).join(' '),
        payload: {
            thought: { ...thought },
            meta,
            relations,
            suppressed
        }
    });
}

async function moveInstantDraftToTrash(draft) {
    if (!draft?.id) throw new Error('moveInstantDraftToTrash requires an instant draft');
    const text = String(draft.text || '');
    return addTrashItem({
        type: 'instant_draft',
        sourceId: draft.id,
        title: text.split('\n')[0].slice(0, 80) || '即时草稿',
        preview: text,
        payload: {
            draft: { ...draft }
        }
    });
}

function canvasScenePath(id) {
    const filename = safeId(id);
    if (!filename) throw new Error('Canvas id is required');
    return path.join(CANVASES_DIR, `${filename}.json`);
}

function canvasPreviewPath(id) {
    const filename = safeId(id);
    if (!filename) throw new Error('Canvas id is required');
    return path.join(CANVAS_PREVIEWS_DIR, `${filename}.webp`);
}

function normalizeCanvasMetaEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const id = safeId(entry.id);
    if (!id) return null;
    const now = Date.now();
    const createdAt = Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : now;
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : createdAt;
    const version = Number.isInteger(Number(entry.version)) && Number(entry.version) >= 1
        ? Number(entry.version)
        : 1;
    const pinned = entry.pinned === true;
    const rawStatus = String(entry.status || 'active').trim().toLowerCase();
    const normalizedStatus = (rawStatus === 'inbox' || rawStatus === 'archived' || rawStatus === 'active')
        ? rawStatus
        : 'active';
    return {
        id,
        name: String(entry.name || '未命名画布').trim().slice(0, 120) || '未命名画布',
        type: String(entry.type || 'freeform').trim().toLowerCase() || 'freeform',
        status: normalizedStatus,
        projects: Array.isArray(entry.projects) ? entry.projects.map(v => String(v || '').trim()).filter(Boolean) : [],
        tags: Array.isArray(entry.tags) ? entry.tags.map(v => String(v || '').trim()).filter(Boolean) : [],
        pinned,
        pinnedAt: pinned ? (Number.isFinite(Number(entry.pinnedAt)) ? Number(entry.pinnedAt) : updatedAt) : 0,
        elementCount: Number.isFinite(Number(entry.elementCount)) ? Math.max(0, Math.floor(Number(entry.elementCount))) : 0,
        previewUpdatedAt: Number.isFinite(Number(entry.previewUpdatedAt)) ? Number(entry.previewUpdatedAt) : 0,
        version,
        createdAt,
        updatedAt
    };
}

function normalizeCanvasesMeta(raw) {
    const list = Array.isArray(raw?.canvases) ? raw.canvases : [];
    const seen = new Set();
    const canvases = [];
    for (const item of list) {
        const normalized = normalizeCanvasMetaEntry(item);
        if (!normalized || seen.has(normalized.id)) continue;
        seen.add(normalized.id);
        canvases.push(normalized);
    }
    return { version: 1, canvases };
}

async function readCanvasesMeta() {
    await init();
    if (isS3Backend()) {
        return normalizeCanvasesMeta(await s3ReadJSON('canvases-meta.json', { version: 1, canvases: [] }));
    }
    return normalizeCanvasesMeta(await readJSON(CANVASES_META_FILE, { version: 1, canvases: [] }));
}

async function saveCanvasesMeta(meta) {
    await init();
    const normalized = normalizeCanvasesMeta(meta);
    if (isS3Backend()) {
        await s3WriteJSON('canvases-meta.json', normalized);
        return normalized;
    }
    await writeJSON(CANVASES_META_FILE, normalized);
    return normalized;
}

async function readCanvasScene(id) {
    await init();
    const filename = safeId(id);
    if (!filename) return null;
    if (isS3Backend()) {
        return s3ReadJSON(`canvases/${filename}.json`, null);
    }
    return readJSON(canvasScenePath(filename), null);
}

// Fail-closed strict reader for orphan asset GC: never swallow corrupt JSON
// or disk/S3 read failures as "empty canvas" (no references).
async function readCanvasSceneStrict(id) {
    await init();
    const filename = safeId(id);
    if (!filename) return null;
    if (isS3Backend()) {
        const raw = await s3.getObject(s3Key(`canvases/${filename}.json`));
        if (raw === null || raw === undefined) return null;
        return JSON.parse(raw);
    }
    try {
        const raw = await fs.readFile(canvasScenePath(filename), 'utf8');
        return JSON.parse(raw);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function writeCanvasScene(id, scene) {
    await init();
    const filename = safeId(id);
    if (!filename) throw new Error('Canvas id is required');
    if (isS3Backend()) {
        await s3WriteJSON(`canvases/${filename}.json`, scene);
        return;
    }
    await writeJSON(canvasScenePath(filename), scene);
}

async function deleteCanvasScene(id) {
    await init();
    const filename = safeId(id);
    if (!filename) return;
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`canvases/${filename}.json`));
        return;
    }
    await fs.rm(canvasScenePath(filename), { force: true });
}

async function readCanvasPreview(id) {
    await init();
    const filename = safeId(id);
    if (!filename) return null;
    if (isS3Backend()) {
        return s3.getObjectBuffer(s3Key(`canvases.previews/${filename}.webp`));
    }
    try {
        return await fs.readFile(canvasPreviewPath(filename));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function writeCanvasPreview(id, buffer) {
    await init();
    const filename = safeId(id);
    if (!filename) throw new Error('Canvas id is required');
    const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
    if (isS3Backend()) {
        await s3.putObject(s3Key(`canvases.previews/${filename}.webp`), data, 'image/webp');
        return;
    }
    const targetPath = canvasPreviewPath(filename);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tempPath, data);
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rename(tempPath, targetPath);
            return;
        } catch (err) {
            if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
            if (attempt === 4) throw err;
            await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        }
    }
}

async function deleteCanvasPreview(id) {
    await init();
    const filename = safeId(id);
    if (!filename) return;
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`canvases.previews/${filename}.webp`));
        return;
    }
    await fs.rm(canvasPreviewPath(filename), { force: true });
}

function keypointFilePath(noteId) {
    const filename = safeId(noteId);
    if (!filename) throw new Error('Note id is required for keypoints');
    return path.join(KEYPOINTS_DIR, `${filename}.json`);
}

function normalizeNoteKeypointsDoc(raw) {
    const list = Array.isArray(raw?.keypoints) ? raw.keypoints.filter(kp => kp && kp.id && kp.quote) : [];
    return {
        schemaVersion: 1,
        keypoints: list
    };
}

async function readNoteKeypoints(noteId) {
    await init();
    const filename = safeId(noteId);
    if (!filename) return { schemaVersion: 1, keypoints: [] };
    if (isS3Backend()) {
        return normalizeNoteKeypointsDoc(await s3ReadJSON(`keypoints/${filename}.json`, { schemaVersion: 1, keypoints: [] }));
    }
    return normalizeNoteKeypointsDoc(await readJSON(keypointFilePath(filename), { schemaVersion: 1, keypoints: [] }));
}

async function writeNoteKeypoints(noteId, doc) {
    await init();
    const filename = safeId(noteId);
    if (!filename) throw new Error('Note id is required for keypoints');
    const normalized = normalizeNoteKeypointsDoc(doc);
    if (isS3Backend()) {
        await s3WriteJSON(`keypoints/${filename}.json`, normalized);
        return normalized;
    }
    await writeJSON(keypointFilePath(filename), normalized);
    return normalized;
}

async function deleteNoteKeypoints(noteId) {
    await init();
    const filename = safeId(noteId);
    if (!filename) return;
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`keypoints/${filename}.json`));
        return;
    }
    await fs.rm(keypointFilePath(filename), { force: true });
}

async function listAllKeypointNoteIds() {
    await init();
    if (isS3Backend()) {
        const entries = await s3.listObjects(s3Key('keypoints/'));
        const prefix = s3Key('keypoints/');
        return entries
            .map(entry => String(entry.key || ''))
            .filter(key => key.startsWith(prefix) && key.endsWith('.json'))
            .map(key => key.slice(prefix.length, -5))
            .filter(Boolean);
    }
    await fs.mkdir(KEYPOINTS_DIR, { recursive: true });
    const entries = await fs.readdir(KEYPOINTS_DIR, { withFileTypes: true });
    return entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .map(entry => entry.name.slice(0, -5))
        .filter(Boolean);
}

function editLedgerPath(entityType, entityId) {
    const safeType = safeId(entityType) || 'notepad';
    const safeEntity = safeId(entityId);
    if (!safeEntity) throw new Error('Entity id is required for edit ledger');
    return path.join(EDIT_LEDGER_DIR, safeType, `${safeEntity}.json`);
}

function editLedgerKey(entityType, entityId) {
    const safeType = safeId(entityType) || 'notepad';
    const safeEntity = safeId(entityId);
    if (!safeEntity) throw new Error('Entity id is required for edit ledger');
    return `edit-ledger/${safeType}/${safeEntity}.json`;
}

function normalizeEditLedgerDoc(raw) {
    const list = Array.isArray(raw?.entries) ? raw.entries.filter(item => item && item.entryId) : [];
    return {
        schemaVersion: 1,
        entries: list
    };
}

async function readEditLedger(entityType, entityId) {
    await init();
    const safeEntity = safeId(entityId);
    if (!safeEntity) return { schemaVersion: 1, entries: [] };
    if (isS3Backend()) {
        return normalizeEditLedgerDoc(await s3ReadJSON(editLedgerKey(entityType, safeEntity), { schemaVersion: 1, entries: [] }));
    }
    return normalizeEditLedgerDoc(await readJSON(editLedgerPath(entityType, safeEntity), { schemaVersion: 1, entries: [] }));
}

async function writeEditLedger(entityType, entityId, doc) {
    await init();
    const normalized = normalizeEditLedgerDoc(doc);
    if (isS3Backend()) {
        await s3WriteJSON(editLedgerKey(entityType, entityId), normalized);
        return normalized;
    }
    await writeJSON(editLedgerPath(entityType, entityId), normalized);
    return normalized;
}

async function deleteEditLedger(entityType, entityId) {
    await init();
    const safeEntity = safeId(entityId);
    if (!safeEntity) return;
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(editLedgerKey(entityType, safeEntity)));
        return;
    }
    await fs.rm(editLedgerPath(entityType, safeEntity), { force: true });
}

function proposalFilePath(proposalId) {
    const filename = safeId(proposalId);
    if (!filename) throw new Error('Proposal id is required');
    return path.join(PROPOSALS_DIR, `${filename}.json`);
}

async function readProposal(proposalId) {
    await init();
    const filename = safeId(proposalId);
    if (!filename) return null;
    if (isS3Backend()) {
        return s3ReadJSON(`proposals/${filename}.json`, null);
    }
    return readJSON(proposalFilePath(filename), null);
}

async function writeProposal(proposal) {
    await init();
    if (!proposal || !proposal.id) throw new Error('Proposal with id is required');
    const filename = safeId(proposal.id);
    if (!filename) throw new Error('Proposal id is invalid');
    if (isS3Backend()) {
        await s3WriteJSON(`proposals/${filename}.json`, proposal);
        return proposal;
    }
    await writeJSON(proposalFilePath(filename), proposal);
    return proposal;
}

async function deleteProposal(proposalId) {
    await init();
    const filename = safeId(proposalId);
    if (!filename) return;
    if (isS3Backend()) {
        await s3.deleteObject(s3Key(`proposals/${filename}.json`));
        return;
    }
    await fs.rm(proposalFilePath(filename), { force: true });
}

async function listProposals({ status = '', targetType = '', targetId = '', limit = 100 } = {}) {
    await init();
    const statusFilter = String(status || '').trim().toLowerCase();
    const typeFilter = String(targetType || '').trim().toLowerCase();
    const idFilter = String(targetId || '').trim();
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 100));

    let ids = [];
    if (isS3Backend()) {
        const entries = await s3.listObjects(s3Key('proposals/'));
        const prefix = s3Key('proposals/');
        ids = entries
            .map(entry => String(entry.key || ''))
            .filter(key => key.startsWith(prefix) && key.endsWith('.json'))
            .map(key => key.slice(prefix.length, -5))
            .filter(Boolean);
    } else {
        await fs.mkdir(PROPOSALS_DIR, { recursive: true });
        const entries = await fs.readdir(PROPOSALS_DIR, { withFileTypes: true });
        ids = entries
            .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
            .map(entry => entry.name.slice(0, -5))
            .filter(Boolean);
    }

    const loaded = await Promise.all(ids.map(id => readProposal(id).catch(() => null)));
    const filtered = loaded.filter(item => {
        if (!item || !item.id) return false;
        if (statusFilter && statusFilter !== 'all' && String(item.status || '').toLowerCase() !== statusFilter) return false;
        if (typeFilter && String(item.targetType || '').toLowerCase() !== typeFilter) return false;
        if (idFilter && String(item.targetId || '') !== idFilter) return false;
        return true;
    });

    filtered.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    return filtered.slice(0, maxItems);
}

async function countPendingProposals() {
    const pending = await listProposals({ status: 'pending', limit: 500 });
    return pending.length;
}

async function moveCanvasToTrash(canvas) {
    if (!canvas?.id) throw new Error('moveCanvasToTrash requires a canvas');
    const scene = await readCanvasScene(canvas.id);
    const previewBuffer = await readCanvasPreview(canvas.id);
    return addTrashItem({
        type: 'canvas',
        sourceId: canvas.id,
        title: canvas.name || canvas.id,
        preview: `${canvas.type || 'freeform'} · ${Number(canvas.elementCount) || 0} 元素`,
        payload: {
            canvas: { ...canvas },
            scene: scene || { type: 'excalidraw', version: 2, source: 'dumbpad-canvas', elements: [], appState: {}, files: {} },
            ...(previewBuffer && previewBuffer.length ? { previewWebpBase64: previewBuffer.toString('base64') } : {})
        }
    });
}

function normalizeRestoredRelations(relations, ownerId, validTargetIds, now) {
    const normalized = { ...(relations || {}) };
    const cleanEdges = (items) => (Array.isArray(items) ? items : [])
        .filter(edge => edge && validTargetIds.has(String(edge.targetId)) && String(edge.targetId) !== ownerId)
        .map(edge => ({ ...edge, targetId: String(edge.targetId), restoredAt: now }));

    normalized.id = ownerId;
    normalized.edges = cleanEdges(normalized.edges);
    normalized.suggestions = cleanEdges(normalized.suggestions);
    normalized.version = normalized.version || 2;
    normalized.computedAt = now;
    normalized.restoredAt = now;
    return normalized;
}

function upsertRestoredEdge(edges, edge, targetId, now) {
    const id = String(targetId);
    const next = (Array.isArray(edges) ? edges : []).filter(existing => String(existing?.targetId || '') !== id);
    next.unshift({ ...edge, targetId: id, restoredAt: now });
    return next;
}

async function restoreReverseRelations(restoredId, relations, now) {
    const affectedIds = new Set();
    const byTarget = new Map();

    function collect(kind) {
        for (const edge of Array.isArray(relations?.[kind]) ? relations[kind] : []) {
            const targetId = String(edge.targetId || '');
            if (!targetId) continue;
            if (!byTarget.has(targetId)) byTarget.set(targetId, { edges: [], suggestions: [] });
            byTarget.get(targetId)[kind].push(edge);
        }
    }

    collect('edges');
    collect('suggestions');

    for (const [targetId, lists] of byTarget.entries()) {
        const reverse = await readRelations(targetId);
        reverse.id = targetId;
        if (lists.edges.length > 0) {
            reverse.edges = upsertRestoredEdge(reverse.edges, lists.edges[0], restoredId, now);
        }
        if (lists.suggestions.length > 0) {
            reverse.suggestions = upsertRestoredEdge(reverse.suggestions, lists.suggestions[0], restoredId, now);
        }
        reverse.computedAt = now;
        reverse.version = reverse.version || 2;
        reverse.restoredAt = now;
        await writeRelations(targetId, reverse);
        affectedIds.add(targetId);
    }

    return Array.from(affectedIds);
}

function normalizeRestoredSuppressed(suppressed, ownerId, validTargetIds, now) {
    return {
        ...(suppressed || {}),
        id: ownerId,
        edges: (Array.isArray(suppressed?.edges) ? suppressed.edges : [])
            .filter(edge => edge && validTargetIds.has(String(edge.targetId)) && String(edge.targetId) !== ownerId)
            .map(edge => ({ ...edge, targetId: String(edge.targetId), restoredAt: now, updatedAt: now })),
        updatedAt: now,
        restoredAt: now
    };
}

async function restoreReverseSuppressed(restoredId, suppressed, now) {
    for (const edge of Array.isArray(suppressed?.edges) ? suppressed.edges : []) {
        const targetId = String(edge.targetId || '');
        if (!targetId) continue;
        const reverse = await readSuppressedRelations(targetId);
        reverse.edges = upsertRestoredEdge(reverse.edges, { ...edge, updatedAt: now }, restoredId, now);
        reverse.updatedAt = now;
        reverse.restoredAt = now;
        await writeSuppressedRelations(targetId, reverse);
    }
}

// Restore mutates the notepad/thought collections (read-modify-write) plus
// relation files, so each branch runs under its domain lock; the trash route
// additionally holds the shared relation lock for thought restores.
async function restoreTrashItem(trashId) {
    const trash = await getTrashItem(trashId);
    if (!trash) return null;
    const now = Date.now();

    if (trash.item.type === 'notepad') {
        return withNotepadWriteLock(() => restoreNotepadFromTrash(trash, now));
    }

    if (trash.item.type === 'thought') {
        return withThoughtWriteLock(() => restoreThoughtFromTrash(trash, now));
    }

    if (trash.item.type === 'instant_draft') {
        return withInstantDraftWriteLock(() => restoreInstantDraftFromTrash(trash, now));
    }

    if (trash.item.type === 'canvas') {
        return withCanvasWriteLock(() => restoreCanvasFromTrash(trash, now));
    }

    return null;
}

async function restoreCanvasFromTrash(trash, now) {
    const trashId = trash.item.trashId;
    const original = trash.payload.payload?.canvas;
    if (!original?.id) return null;
    const meta = await readCanvasesMeta();
    const existingIds = new Set(meta.canvases.map(item => item.id));
    const restored = normalizeCanvasMetaEntry({
        ...original,
        id: uniqueRestoredId(original.id, existingIds),
        name: uniqueRestoredName(original.name || '未命名画布', meta.canvases),
        restoredAt: now,
        updatedAt: now,
        version: (Number(original.version) || 1) + 1
    });
    meta.canvases.push(restored);
    await saveCanvasesMeta(meta);
    const restoredScene = trash.payload.payload?.scene || {
        type: 'excalidraw',
        version: 2,
        source: 'dumbpad-canvas',
        elements: [],
        appState: { viewBackgroundColor: '#ffffff' },
        files: {}
    };
    await writeCanvasScene(restored.id, restoredScene);
    const previewBase64 = trash.payload.payload?.previewWebpBase64;
    if (typeof previewBase64 === 'string' && previewBase64.length > 0) {
        try {
            await writeCanvasPreview(restored.id, Buffer.from(previewBase64, 'base64'));
        } catch {
            // Preview is derived data; never fail restore because of preview write.
        }
    }
    await deleteTrashItem(trashId);
    return { type: 'canvas', item: restored };
}

async function restoreInstantDraftFromTrash(trash, now) {
    const trashId = trash.item.trashId;
    const original = trash.payload.payload?.draft;
    if (!original?.id) return null;
    const current = await readInstantDrafts();
    const list = Array.isArray(current) ? current : [];
    const existingIds = new Set(list.map(item => item?.id).filter(Boolean));
    const restored = {
        ...original,
        id: uniqueRestoredId(original.id, existingIds),
        restoredAt: now,
        updatedAt: now,
        version: (Number(original.version) || 1) + 1
    };
    const next = [...list, restored].sort((left, right) =>
        (Number(left?.createdAt) || 0) - (Number(right?.createdAt) || 0)
        || String(left?.id || '').localeCompare(String(right?.id || ''))
    );
    await saveInstantDrafts(next);
    await deleteTrashItem(trashId);
    return { type: 'instant_draft', item: restored };
}

async function restoreNotepadFromTrash(trash, now) {
    const trashId = trash.item.trashId;
    const original = trash.payload.payload?.notepad;
    if (!original?.id) return null;
    const meta = await readNotepadsMeta();
    const existingIds = new Set(meta.notepads.map(item => item.id));
    const restored = {
        ...original,
        id: uniqueRestoredId(original.id, existingIds),
        name: uniqueRestoredName(original.name, meta.notepads),
        restoredAt: now,
        updatedAt: now,
        version: (original.version || 1) + 1
    };
    meta.notepads.push(restored);
    await saveNotepadsMeta(meta);
    await writeNoteContent(restored, trash.payload.payload?.content || '');
    await deleteTrashItem(trashId);
    await rebuildIndexes();
    return { type: 'notepad', item: restored };
}

async function restoreThoughtFromTrash(trash, now) {
    const trashId = trash.item.trashId;
    const original = trash.payload.payload?.thought;
    if (!original?.id) return null;
    const thoughts = await readThoughts();
    const existingIds = new Set(thoughts.map(item => item.id));
    const validRelationTargetIds = new Set(thoughts.map(item => String(item.id)));
    const restored = {
        ...original,
        id: uniqueRestoredId(original.id, existingIds),
        restoredAt: now,
        updatedAt: now,
        version: (original.version || 1) + 1
    };
    await writeThought(restored);
    if (trash.payload.payload?.meta) {
        await writeThoughtMeta(restored.id, { ...trash.payload.payload.meta, id: restored.id, restoredAt: now });
    }
    const affectedRelationIds = new Set([restored.id]);
    if (trash.payload.payload?.relations) {
        const restoredRelations = normalizeRestoredRelations(
            trash.payload.payload.relations,
            restored.id,
            validRelationTargetIds,
            now
        );
        await writeRelations(restored.id, restoredRelations);
        for (const affectedId of await restoreReverseRelations(restored.id, restoredRelations, now)) {
            affectedRelationIds.add(affectedId);
        }
    }
    if (trash.payload.payload?.suppressed) {
        const restoredSuppressed = normalizeRestoredSuppressed(
            trash.payload.payload.suppressed,
            restored.id,
            validRelationTargetIds,
            now
        );
        await writeSuppressedRelations(restored.id, restoredSuppressed);
        await restoreReverseSuppressed(restored.id, restoredSuppressed, now);
    }
    await deleteTrashItem(trashId);
    await rebuildIndexes();
    return { type: 'thought', item: restored, affectedRelationIds: Array.from(affectedRelationIds) };
}

async function renameNoteContent(oldNotepad, newNotepad) {
    await init();
    if (!oldNotepad || !newNotepad) {
        throw new Error('renameNoteContent requires oldNotepad and newNotepad');
    }

    if (oldNotepad.id === 'default') return;

    if (isS3Backend()) {
        const oldKey = await getS3NotepadKey(oldNotepad);
        const newKey = `${sanitizeFilename(newNotepad.name)}.txt`;
        if (oldKey === newKey) return;

        if (await s3PathExists(oldKey)) {
            await s3.copyObject(s3Key(oldKey), s3Key(newKey));
            await s3.deleteObject(s3Key(oldKey));
        }
        const targetId = newNotepad?.id || oldNotepad?.id || '';
        if (oldNotepad?.id) {
            s3NotepadKeyCache.delete(`${activeS3Prefix}:${oldNotepad.id}:${oldNotepad.name || ''}`);
        }
        if (targetId && targetId !== 'default') {
            s3NotepadKeyCache.set(`${activeS3Prefix}:${targetId}:${newNotepad?.name || ''}`, newKey);
        }
        return;
    }

    const oldPath = await getNotepadFilePath(oldNotepad, DATA_DIR);
    const newPath = path.join(DATA_DIR, `${sanitizeFilename(newNotepad.name)}.txt`);
    if (oldPath === newPath) return;

    if (await pathExists(oldPath)) {
        await fs.rename(oldPath, newPath);
    }
}

async function readIndex(name) {
    if (isS3Backend()) return s3ReadJSON(`indexes/${safeId(name)}.json`, null);
    return readJSON(path.join(INDEX_DIR, `${name}.json`), null);
}

async function writeIndex(name, value) {
    if (isS3Backend()) {
        await s3WriteJSON(`indexes/${safeId(name)}.json`, value);
        return;
    }
    await writeJSON(path.join(INDEX_DIR, `${name}.json`), value);
}

async function rebuildIndexes() {
    const thoughts = await readThoughts();
    const notepads = await readNotepadsMeta();
    const now = Date.now();

    await writeIndex('thoughts-index', {
        ...thoughtIndexFrom(thoughts),
        updatedAt: now
    });

    await writeIndex('notepads-index', {
        items: notepads.notepads.map(notepad => ({
            id: notepad.id,
            type: 'notepad',
            title: notepad.name || '',
            createdAt: notepad.createdAt || 0,
            updatedAt: notepad.updatedAt || 0
        })),
        updatedAt: now
    });
}

async function getSearchDocuments() {
    const thoughts = await readThoughts();
    const notepads = await readNotepadsMeta();

    const thoughtDocuments = thoughts.map(thought => {
        const subText = (thought.subItems || []).map(item => item.text || '').join('\n');
        const content = [thought.text || '', subText].filter(Boolean).join('\n');
        return {
            id: thought.id,
            type: 'thought',
            title: String(thought.text || '').split('\n')[0].slice(0, 80) || 'Untitled Thought',
            content,
            tags: Array.isArray(thought.tags) ? thought.tags : [],
            projects: Array.isArray(thought.projects) ? thought.projects : [],
            status: thought.status || 'active',
            updatedAt: thought.updatedAt || thought.createdAt || 0
        };
    });

    const notepadDocuments = await Promise.all(notepads.notepads.map(async (notepad) => ({
        id: notepad.id,
        type: 'notepad',
        docType: notepad.type || 'scratch',
        title: notepad.name || '',
        content: await readNoteContent(notepad),
        tags: Array.isArray(notepad.tags) ? notepad.tags : [],
        projects: Array.isArray(notepad.projects) ? notepad.projects : [],
        status: notepad.status || 'active',
        updatedAt: notepad.updatedAt || notepad.createdAt || 0
    })));

    return [...notepadDocuments, ...thoughtDocuments];
}

async function readShareTheme() {
    if (isS3Backend()) {
        return s3ReadJSON('share-theme.json', null);
    }
    return readJSON(SHARE_THEME_FILE, null);
}

async function writeShareTheme(value) {
    if (isS3Backend()) {
        await s3WriteJSON('share-theme.json', value);
        return;
    }
    await writeJSON(SHARE_THEME_FILE, value);
}

module.exports = {
    init,
    withThoughtWriteLock,
    withInstantDraftWriteLock,
    withNotepadWriteLock,
    withCanvasWriteLock,
    withKeypointWriteLock,
    withProposalWriteLock,
    withAgentRunWriteLock,
    withTrashWriteLock,
    readThoughts,
    saveThoughts,
    readInstantDrafts,
    saveInstantDrafts,
    readInstantDraftArchive,
    saveInstantDraftArchive,
    readThought,
    readThoughtsByIds,
    listThoughtsPage,
    searchThoughtsLight,
    writeThought,
    deleteThought,
    readAgentRun,
    saveAgentRun,
    readAgentRunActiveIndex,
    hasAgentRunActiveIndex,
    listActiveAgentRunSummaries,
    listNonterminalAgentRuns,
    listActiveAgentRuns,
    rebuildAgentRunActiveIndex,
    readThoughtMeta,
    writeThoughtMeta,
    deleteThoughtMeta,
    readRelations,
    readRelationCount,
    writeRelations,
    deleteRelations,
    readSuppressedRelations,
    writeSuppressedRelations,
    suppressRelation,
    deleteSuppressedRelations,
    removeSuppressedRelationReferences,
    removeRelationReferences,
    readNotepadsMeta,
    saveNotepadsMeta,
    readNoteContent,
    readNoteContentStrict,
    writeNoteContent,
    deleteNoteContent,
    renameNoteContent,
    moveNotepadToTrash,
    moveThoughtToTrash,
    moveInstantDraftToTrash,
    moveCanvasToTrash,
    readCanvasesMeta,
    saveCanvasesMeta,
    readCanvasScene,
    readCanvasSceneStrict,
    writeCanvasScene,
    deleteCanvasScene,
    readCanvasPreview,
    writeCanvasPreview,
    deleteCanvasPreview,
    readNoteKeypoints,
    writeNoteKeypoints,
    deleteNoteKeypoints,
    listAllKeypointNoteIds,
    readEditLedger,
    writeEditLedger,
    deleteEditLedger,
    readProposal,
    writeProposal,
    deleteProposal,
    listProposals,
    countPendingProposals,
    listTrashItems,
    getTrashItem,
    readTrashPayload,
    addTrashItem,
    restoreTrashItem,
    deleteTrashItem,
    emptyTrash,
    readIndex,
    writeIndex,
    rebuildIndexes,
    getSearchDocuments,
    readShareTheme,
    writeShareTheme,
    paths: {
        DATA_DIR,
        NOTEPADS_FILE,
        THOUGHTS_FILE,
        INSTANT_DRAFTS_FILE,
        INSTANT_DRAFT_ARCHIVE_FILE,
        THOUGHTS_DIR,
        META_DIR,
        RELATIONS_DIR,
        SUPPRESSED_RELATIONS_DIR,
        INDEX_DIR,
        AGENT_RUNS_DIR,
        AGENT_RUNS_ACTIVE_INDEX_FILE,
        TRASH_DIR,
        TRASH_CANVASES_DIR,
        TRASH_INDEX_FILE,
        CANVASES_META_FILE,
        CANVASES_DIR,
        CANVAS_PREVIEWS_DIR,
        KEYPOINTS_DIR,
        EDIT_LEDGER_DIR,
        PROPOSALS_DIR,
        SHARE_THEME_FILE
    },
    getS3Prefix,
    setS3Prefix,
    layout: STORAGE_LAYOUT,
    backend: STORAGE_BACKEND
};
