/**
 * Retains local note snapshots, merge bases and editing activity across reloads.
 * Editing session identifiers are statistics only, separate from sync versions.
 * Preserves session activity with the existing startup cache.
 */
const DEFAULT_STARTUP_CACHE_KEY = 'dumbpad_startup_cache_v1';
const EDIT_SESSION_IDLE_MS = 60000;
const CACHE_RETRY_INTERVAL_MS = 30000;
const CACHE_WRITE_DEBOUNCE_MS = 250;
const CACHE_TYPING_DEBOUNCE_MS = 450;
const CACHE_TYPING_MAX_WAIT_MS = 1500;
// 缓存格式版本：2。升版一次性作废 v1 缓存（含编辑器内核切换期间
// 写入的假脏笔记），loadStartupCache 对旧版本返回 null 即完成迁移。
const STARTUP_CACHE_VERSION = 2;

export default class NoteSyncController {
    constructor({ storageManager, key = DEFAULT_STARTUP_CACHE_KEY } = {}) {
        if (!storageManager) throw new Error('NoteSyncController requires storageManager');
        this.storageManager = storageManager;
        this.key = key;
        this.cache = undefined;
        this.cacheRetryAt = 0;
        this.cacheWriteTimer = null;
        this.cacheFirstDeferredAt = 0;
        this.cacheNeedsPersist = false;
    }

    loadStartupCache() {
        if (this.cache !== undefined) return this.cache;
        let cache = null;
        if (this.key === DEFAULT_STARTUP_CACHE_KEY && globalThis.__dumbpadBootCache?.startupCache) {
            cache = globalThis.__dumbpadBootCache.startupCache;
            delete globalThis.__dumbpadBootCache.startupCache;
        } else {
            cache = this.storageManager.load(this.key);
        }
        if (!cache || cache.version !== STARTUP_CACHE_VERSION || !Array.isArray(cache.notepads)) {
            this.cache = null;
            return this.cache;
        }
        this.cache = {
            ...cache,
            notes: cache.notes && typeof cache.notes === 'object' ? cache.notes : {}
        };
        return this.cache;
    }

    saveStartupCache(patch = {}, { defer = false, immediate = true, debounceMs = CACHE_WRITE_DEBOUNCE_MS } = {}) {
        if (!defer) this.flushPendingCacheWrite();
        const previous = this.loadStartupCache() || { version: STARTUP_CACHE_VERSION, notes: {}, notepads: [] };
        const next = {
            ...previous,
            ...patch,
            version: STARTUP_CACHE_VERSION,
            notes: {
                ...(previous.notes || {}),
                ...(patch.notes || {})
            },
            savedAt: Date.now()
        };
        this.cache = next;
        if (defer) {
            this.cacheNeedsPersist = true;
            const now = Date.now();
            if (!this.cacheFirstDeferredAt) this.cacheFirstDeferredAt = now;
            if (!this.cacheWriteTimer && immediate) {
                this.persistCachedState();
                this.cacheFirstDeferredAt = 0;
            }
            if (typeof globalThis.setTimeout !== 'function') return this.cache;
            if (this.cacheWriteTimer) {
                if (typeof globalThis.clearTimeout === 'function') {
                    globalThis.clearTimeout(this.cacheWriteTimer);
                }
                this.cacheWriteTimer = null;
            }
            const elapsed = now - this.cacheFirstDeferredAt;
            const delay = elapsed >= CACHE_TYPING_MAX_WAIT_MS
                ? 0
                : Math.min(debounceMs, Math.max(0, CACHE_TYPING_MAX_WAIT_MS - elapsed));
            this.cacheWriteTimer = globalThis.setTimeout(() => {
                this.cacheWriteTimer = null;
                this.cacheFirstDeferredAt = 0;
                if (this.cacheNeedsPersist) this.persistCachedState();
            }, delay);
            return this.cache;
        }
        this.persistCachedState();
        return this.cache;
    }

    flushPendingCacheWrite() {
        if (this.cacheWriteTimer) {
            if (typeof globalThis.clearTimeout === 'function') {
                globalThis.clearTimeout(this.cacheWriteTimer);
            }
            this.cacheWriteTimer = null;
        }
        this.cacheFirstDeferredAt = 0;
        if (this.cacheNeedsPersist) this.persistCachedState();
    }

    persistCachedState() {
        if (!this.cache) return;
        const persisted = this.persistStartupCache(this.cache);
        // Quota recovery only compacts the disk snapshot. Keep loaded articles
        // in memory so switching back does not need another network request.
        this.cacheNeedsPersist = !persisted;
    }

    persistStartupCache(cache) {
        if (Date.now() < this.cacheRetryAt) return null;
        if (this.trySaveStartupCache(cache)) return cache;

        const compacted = this.compactStartupCache(cache, true);
        if (compacted !== cache && this.trySaveStartupCache(compacted)) return compacted;

        const minimal = this.compactStartupCache(cache, false);
        if (minimal !== compacted && this.trySaveStartupCache(minimal)) return minimal;

        this.cacheRetryAt = Date.now() + CACHE_RETRY_INTERVAL_MS;
        return null;
    }

    trySaveStartupCache(cache) {
        try {
            return this.storageManager.save(this.key, cache) !== false;
        } catch (error) {
            return false;
        }
    }

    compactStartupCache(cache, keepCurrentClean) {
        const currentNotepadId = cache.currentNotepadId;
        const notes = Object.fromEntries(Object.entries(cache.notes || {}).filter(([id, note]) => {
            if (note?.dirty || note?.conflict) return true;
            return keepCurrentClean && id === currentNotepadId;
        }));
        if (Object.keys(notes).length === Object.keys(cache.notes || {}).length) return cache;
        return { ...cache, notes };
    }

    cacheNotepads({ currentNotepadId, noteHistory, notepads, deferPersist = false }) {
        if (!Array.isArray(notepads) || notepads.length === 0) return null;
        return this.saveStartupCache({
            currentNotepadId,
            noteHistory,
            notepads: notepads.map(notepad => ({
                id: notepad.id,
                name: notepad.name,
                createdAt: notepad.createdAt,
                updatedAt: notepad.updatedAt,
                version: notepad.version,
                editCount: notepad.editCount,
                editCountStartedAt: notepad.editCountStartedAt
            })),
        }, { defer: deferPersist, immediate: !deferPersist });
    }

    cacheNote(notepadId, content, options = {}, { notepads = [] } = {}) {
        const previous = this.loadStartupCache() || { version: STARTUP_CACHE_VERSION, notes: {}, notepads };
        const previousNote = previous.notes?.[notepadId] || {};
        const dirty = !!options.dirty;
        const nextNote = {
            content: content || '',
            version: Number.isFinite(options.version) ? options.version : previousNote.version,
            dirty,
            savedAt: Date.now()
        };
        if (previousNote.editSessionId) nextNote.editSessionId = previousNote.editSessionId;
        if (previousNote.previousEditSessionId) nextNote.previousEditSessionId = previousNote.previousEditSessionId;
        if (Number.isFinite(previousNote.lastEditedAt)) nextNote.lastEditedAt = previousNote.lastEditedAt;
        if (options.recordActivity && previousNote.content !== nextNote.content) {
            const now = Date.now();
            if (!nextNote.editSessionId || !Number.isFinite(nextNote.lastEditedAt)
                || now - nextNote.lastEditedAt >= EDIT_SESSION_IDLE_MS || now < nextNote.lastEditedAt) {
                nextNote.previousEditSessionId = nextNote.editSessionId;
                nextNote.editSessionId = globalThis.crypto?.randomUUID?.()
                    || `${now}-${Math.random().toString(36).slice(2)}`;
            }
            nextNote.lastEditedAt = now;
        }
        const explicitBase = typeof options.baseContent === 'string' ? options.baseContent : null;
        const retainedBase = previousNote.dirty && typeof previousNote.baseContent === 'string'
            ? previousNote.baseContent
            : (!previousNote.dirty && typeof previousNote.content === 'string' ? previousNote.content : null);
        const baseContent = dirty ? (explicitBase ?? retainedBase) : nextNote.content;
        if (typeof baseContent === 'string') nextNote.baseContent = baseContent;
        const preserveExistingConflict = dirty
            && options.clearConflict !== true
            && !Number.isFinite(options.version)
            && previousNote.conflict === true;
        const effectiveRemoteVersion = Number.isFinite(options.remoteVersion)
            ? Number(options.remoteVersion)
            : (preserveExistingConflict && Number.isFinite(previousNote.remoteVersion) ? Number(previousNote.remoteVersion) : null);
        if (effectiveRemoteVersion !== null) nextNote.remoteVersion = effectiveRemoteVersion;
        const effectiveRemoteContent = typeof options.remoteContent === 'string'
            ? options.remoteContent
            : (preserveExistingConflict && typeof previousNote.remoteContent === 'string' ? previousNote.remoteContent : null);
        if (typeof effectiveRemoteContent === 'string') nextNote.remoteContent = effectiveRemoteContent;
        const effectiveConflictReason = typeof options.conflictReason === 'string' && options.conflictReason
            ? options.conflictReason
            : (preserveExistingConflict && typeof previousNote.conflictReason === 'string' ? previousNote.conflictReason : null);
        if (effectiveConflictReason) nextNote.conflictReason = effectiveConflictReason;
        if (options.conflict || preserveExistingConflict) {
            nextNote.conflict = true;
            nextNote.conflictDetectedAt = Number.isFinite(options.conflictDetectedAt)
                ? Number(options.conflictDetectedAt)
                : (Number.isFinite(previousNote.conflictDetectedAt) ? Number(previousNote.conflictDetectedAt) : Date.now());
        }
        return this.saveStartupCache({
            currentNotepadId: notepadId,
            notepads: Array.isArray(notepads) && notepads.length ? notepads : previous.notepads,
            notes: {
                ...(previous.notes || {}),
                [notepadId]: nextNote
            }
        }, {
            defer: options.deferPersist === true,
            // 输入期 recordActivity 走纯异步尾随防抖（不阻塞打字主线程做整库 JSON.stringify）；
            // pagehide / visibilitychange / save 前会通过 flushPendingCacheWrite 立刻落盘。
            immediate: !options.deferPersist,
            debounceMs: options.recordActivity ? CACHE_TYPING_DEBOUNCE_MS : CACHE_WRITE_DEBOUNCE_MS
        });
    }

    cacheDirtyNote(notepadId, content, { version, baseContent, recordActivity = false, notepads = [] } = {}) {
        return this.cacheNote(notepadId, content, {
            version,
            baseContent,
            recordActivity,
            dirty: true,
            deferPersist: recordActivity
        }, { notepads });
    }

    cacheSyncedNote(notepadId, content, { version, notepads = [] } = {}) {
        return this.cacheNote(notepadId, content, {
            version,
            dirty: false
        }, { notepads });
    }

    cacheConflictNote(notepadId, content, { localVersion, remoteVersion, remoteContent, conflictReason, notepads = [] } = {}) {
        return this.cacheNote(notepadId, content, {
            version: localVersion,
            dirty: true,
            remoteVersion,
            remoteContent,
            conflictReason,
            conflict: true
        }, { notepads });
    }

    mergeContents({ base, local, remote } = {}) {
        if (typeof local !== 'string' || typeof remote !== 'string') {
            return { ok: false, reason: 'missing_base' };
        }
        const normLocal = local.replace(/\r\n/g, '\n');
        const normRemote = remote.replace(/\r\n/g, '\n');
        // Identical contents never conflict, even when the base snapshot is
        // missing (first edit, cleared cache), so check before requiring base.
        if (normLocal === normRemote) return { ok: true, content: remote, reason: 'identical' };
        if (typeof base !== 'string') {
            return { ok: false, reason: 'missing_base' };
        }
        const normBase = base.replace(/\r\n/g, '\n');
        if (normLocal === normBase) return { ok: true, content: remote, reason: 'remote_only' };
        if (normRemote === normBase) return { ok: true, content: local, reason: 'local_only' };

        const localEdit = this.findSingleEdit(normBase, normLocal);
        const remoteEdit = this.findSingleEdit(normBase, normRemote);
        const sameInsertionPoint = localEdit.start === localEdit.end
            && remoteEdit.start === remoteEdit.end
            && localEdit.start === remoteEdit.start;
        const disjoint = !sameInsertionPoint && (
            localEdit.end <= remoteEdit.start || remoteEdit.end <= localEdit.start
        );
        if (disjoint) {
            const edits = [localEdit, remoteEdit].sort((a, b) => b.start - a.start);
            let content = normBase;
            for (const edit of edits) {
                content = content.slice(0, edit.start) + edit.replacement + content.slice(edit.end);
            }
            return { ok: true, content, reason: 'disjoint' };
        }

        // Multi-hunk edits across different lines/paragraphs (e.g. PC edited top and
        // bottom while mobile checked an item in the middle): single-span character
        // bounds overlap falsely. Perform line-level LCS 3-way merge so all disjoint
        // line edits merge cleanly without raising a false conflict.
        return this.mergeByLines(normBase, normLocal, normRemote);
    }

    computeLineDiffOps(baseLines, targetLines) {
        let prefix = 0;
        const minLen = Math.min(baseLines.length, targetLines.length);
        while (prefix < minLen && baseLines[prefix] === targetLines[prefix]) prefix += 1;

        let baseEnd = baseLines.length;
        let targetEnd = targetLines.length;
        while (baseEnd > prefix && targetEnd > prefix && baseLines[baseEnd - 1] === targetLines[targetEnd - 1]) {
            baseEnd -= 1;
            targetEnd -= 1;
        }

        const midBase = baseLines.slice(prefix, baseEnd);
        const midTarget = targetLines.slice(prefix, targetEnd);
        if (midBase.length === 0 && midTarget.length === 0) return [];

        const m = midBase.length;
        const n = midTarget.length;
        // Guard against pathological O(m*n) memory on massive multi-thousand-line rewrites.
        if (m * n > 2500000) {
            return [{ start: prefix, end: baseEnd, lines: midTarget }];
        }

        const cols = n + 1;
        const dp = new Int32Array((m + 1) * cols);
        for (let i = m - 1; i >= 0; i -= 1) {
            const row = i * cols;
            const nextRow = (i + 1) * cols;
            const bLine = midBase[i];
            const weight = bLine.trim().length > 0 ? 4 : 1;
            for (let j = n - 1; j >= 0; j -= 1) {
                if (bLine === midTarget[j]) {
                    dp[row + j] = dp[nextRow + j + 1] + weight;
                } else {
                    const down = dp[nextRow + j];
                    const right = dp[row + j + 1];
                    dp[row + j] = down >= right ? down : right;
                }
            }
        }

        const ops = [];
        let i = 0;
        let j = 0;
        while (i < m || j < n) {
            if (i < m && j < n && midBase[i] === midTarget[j]) {
                i += 1;
                j += 1;
                continue;
            }
            const opStart = prefix + i;
            const replacement = [];
            while (i < m || j < n) {
                if (i < m && j < n && midBase[i] === midTarget[j]) {
                    if (midBase[i].trim().length === 0 && dp[i * cols + (j + 1)] === dp[i * cols + j]) {
                        replacement.push(midTarget[j]);
                        j += 1;
                        continue;
                    }
                    break;
                }
                const down = i < m ? dp[(i + 1) * cols + j] : -1;
                const right = j < n ? dp[i * cols + (j + 1)] : -1;
                const preferInsertBlank = down === right
                    && i < m && j < n
                    && midBase[i].trim().length > 0
                    && midTarget[j].trim().length === 0;
                if (i < m && (j >= n || (down >= right && !preferInsertBlank))) {
                    i += 1;
                } else {
                    replacement.push(midTarget[j]);
                    j += 1;
                }
            }
            ops.push({ start: opStart, end: prefix + i, lines: replacement });
        }
        return ops;
    }

    mergeByLines(base, local, remote) {
        const baseLines = base.split('\n');
        const localLines = local.split('\n');
        const remoteLines = remote.split('\n');

        const localOps = this.computeLineDiffOps(baseLines, localLines);
        const remoteOps = this.computeLineDiffOps(baseLines, remoteLines);

        const merged = [];
        let cursor = 0;
        let li = 0;
        let ri = 0;

        while (li < localOps.length || ri < remoteOps.length) {
            const lOp = localOps[li] || null;
            const rOp = remoteOps[ri] || null;

            if (lOp && (!rOp || (lOp.end < rOp.start || (lOp.end === rOp.start && !(lOp.start === lOp.end && rOp.start === rOp.end && lOp.start === rOp.start) && lOp.start < rOp.start)))) {
                while (cursor < lOp.start) merged.push(baseLines[cursor++]);
                merged.push(...lOp.lines);
                cursor = lOp.end;
                li += 1;
                continue;
            }
            if (rOp && (!lOp || (rOp.end < lOp.start || (rOp.end === lOp.start && !(lOp.start === lOp.end && rOp.start === rOp.end && lOp.start === rOp.start) && rOp.start < lOp.start)))) {
                while (cursor < rOp.start) merged.push(baseLines[cursor++]);
                merged.push(...rOp.lines);
                cursor = rOp.end;
                ri += 1;
                continue;
            }

            // Collect maximal overlapping cluster of local and remote ops on base lines.
            let clusterStart = Math.min(lOp.start, rOp.start);
            let clusterEnd = Math.max(lOp.end, rOp.end);
            const clusterLocal = [];
            const clusterRemote = [];
            let grew = true;
            while (grew) {
                grew = false;
                while (li < localOps.length && (
                    localOps[li].start < clusterEnd
                    || (localOps[li].start === clusterEnd && (localOps[li].start === localOps[li].end || clusterStart === clusterEnd))
                )) {
                    const op = localOps[li++];
                    clusterLocal.push(op);
                    if (op.end > clusterEnd) {
                        clusterEnd = op.end;
                        grew = true;
                    }
                }
                while (ri < remoteOps.length && (
                    remoteOps[ri].start < clusterEnd
                    || (remoteOps[ri].start === clusterEnd && (remoteOps[ri].start === remoteOps[ri].end || clusterStart === clusterEnd))
                )) {
                    const op = remoteOps[ri++];
                    clusterRemote.push(op);
                    if (op.end > clusterEnd) {
                        clusterEnd = op.end;
                        grew = true;
                    }
                }
            }

            const applyCluster = (ops) => {
                const out = [];
                let c = clusterStart;
                for (const op of ops) {
                    while (c < op.start) out.push(baseLines[c++]);
                    out.push(...op.lines);
                    c = op.end;
                }
                while (c < clusterEnd) out.push(baseLines[c++]);
                return out;
            };

            const localClusterLines = applyCluster(clusterLocal);
            const remoteClusterLines = applyCluster(clusterRemote);
            const identicalCluster = localClusterLines.length === remoteClusterLines.length
                && localClusterLines.every((line, idx) => line === remoteClusterLines[idx]);
            if (!identicalCluster) {
                return { ok: false, reason: 'overlap' };
            }

            while (cursor < clusterStart) merged.push(baseLines[cursor++]);
            merged.push(...localClusterLines);
            cursor = clusterEnd;
        }

        while (cursor < baseLines.length) merged.push(baseLines[cursor++]);
        return { ok: true, content: merged.join('\n'), reason: 'line_merge' };
    }

    findSingleEdit(base, next) {
        let start = 0;
        while (start < base.length && start < next.length && base[start] === next[start]) start += 1;

        let baseEnd = base.length;
        let nextEnd = next.length;
        while (baseEnd > start && nextEnd > start && base[baseEnd - 1] === next[nextEnd - 1]) {
            baseEnd -= 1;
            nextEnd -= 1;
        }
        return {
            start,
            end: baseEnd,
            replacement: next.slice(start, nextEnd)
        };
    }

    getCachedNote(notepadId) {
        return this.loadStartupCache()?.notes?.[notepadId] || null;
    }

    getDirtyCachedNotes({ currentNotepads = [], conflictIds = new Set() } = {}) {
        const cache = this.loadStartupCache();
        if (!cache?.notes || typeof cache.notes !== 'object') return [];
        const knownNotepads = [
            ...(Array.isArray(currentNotepads) ? currentNotepads : []),
            ...(Array.isArray(cache.notepads) ? cache.notepads : [])
        ];
        const names = new Map();
        for (const notepad of knownNotepads) {
            if (notepad?.id && !names.has(notepad.id)) {
                names.set(notepad.id, notepad.name || notepad.id);
            }
        }
        return Object.entries(cache.notes)
            .filter(([id, note]) => id && note?.dirty)
            .map(([id, note]) => ({
                id,
                name: names.get(id) || id,
                savedAt: note.savedAt || 0,
                conflict: !!note.conflict || conflictIds.has(id)
            }))
            .sort((a, b) => Number(b.savedAt || 0) - Number(a.savedAt || 0));
    }

    canSyncDirtyNote({
        notepadId,
        cachedNote,
        editorContent,
        isOnline = true,
        notepadExists = true,
        conflictIds = new Set()
    } = {}) {
        if (!isOnline) return { ok: false, reason: 'offline' };
        if (!notepadId) return { ok: false, reason: 'invalid_notepad' };
        if (!cachedNote?.dirty) return { ok: false, reason: 'no_dirty' };
        if (editorContent !== cachedNote.content) return { ok: false, reason: 'editor_changed' };
        if (!notepadExists) return { ok: false, reason: 'notepad_missing' };
        if (conflictIds.has(notepadId) || cachedNote.conflict) {
            return { ok: false, reason: 'conflict' };
        }
        return { ok: true, reason: 'ready' };
    }
}
