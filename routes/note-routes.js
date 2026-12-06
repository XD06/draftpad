const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { sanitizeFilename } = require('../scripts/notepad-migration');
const {
    applyNoteEdit,
    applyNoteEdits,
    statusForEditError,
    buildOutline,
    buildDetailedOutline,
    readSection
} = require('../scripts/note-edits');
const {
    createKeypointRecord,
    locateKeypoint,
    normalizeKeypointRole,
    summarizeKeypoints
} = require('../scripts/keypoints');
const { createIdempotencyStore } = require('../scripts/coauthor/idempotency-store');
const {
    createLedgerEntry,
    applyLedgerRevert,
    appendNotepadLedgerEntry
} = require('../scripts/coauthor/edit-ledger');
const {
    shouldRouteToProposal,
    buildProposalRecord,
    saveNewProposal
} = require('../scripts/coauthor/proposal-service');
const { recordNoteEdit, getNoteEditStats } = require('../scripts/note-edit-stats');

const LOG_ALLOWED_AGENT_ACTIONS = new Set(['append', 'append_to_section']);

function checkAgentNoteEditPolicy(actor, notepad, actions) {
    if (actor?.kind !== 'agent') return null;
    for (const action of actions) {
        if (action === 'overwrite') {
            return {
                status: 403,
                body: {
                    error: 'Agents are not allowed to overwrite full notes',
                    code: 'AGENT_OVERWRITE_FORBIDDEN'
                }
            };
        }
        if ((notepad?.type || 'scratch') === 'log' && !LOG_ALLOWED_AGENT_ACTIONS.has(action)) {
            return {
                status: 403,
                body: {
                    error: 'Log documents only allow append or append_to_section operations for agents',
                    code: 'LOG_APPEND_ONLY'
                }
            };
        }
    }
    return null;
}

function hashContent(content) {
    return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

// 写操作的响应默认不回传整篇正文：长文 append 一次会把上百 KB 的 Markdown
// 塞回响应（实测 392 KB 的文章 append 100 字返回 132 KB），而调用方几乎都
// 只需要 version。需要全文时显式加 `?include=content`。
function wantsContent(req) {
    const value = req.query?.include;
    const list = Array.isArray(value) ? value.join(',') : String(value || '');
    return list.split(',').map(part => part.trim().toLowerCase()).includes('content');
}

function registerNoteRoutes(app, context) {
    const {
        storage,
        dataDir,
        baseUrl,
        nodeEnv,
        pageHistoryCookie,
        pageHistoryCookieAge,
        findNotepadById,
        broadcastUpdate,
        broadcastWebSocketMessage,
        scheduleIndexNotepads,
        idempotencyStore = createIdempotencyStore()
    } = context;

    app.get('/api/notes/:id', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const { id } = req.params;

            const { notepad } = await findNotepadById(id);

            let notes;
            if (notepad) {
                notes = await storage.readNoteContent(notepad);
            } else {
                const sanitizedId = sanitizeFilename(id);
                const notePath = path.join(dataDir, `${sanitizedId}.txt`);
                notes = await fs.readFile(notePath, 'utf8').catch(() => '');
            }

            res.cookie(pageHistoryCookie, id, {
                httpOnly: true,
                secure: req.secure || (baseUrl.startsWith('https') && nodeEnv === 'production'),
                sameSite: 'strict',
                maxAge: pageHistoryCookieAge
            });

            res.json({ content: notes, version: notepad?.version || 1, ...getNoteEditStats(notepad) });
        } catch (err) {
            res.status(500).json({ error: 'Error reading notes' });
        }
    });

    // Structure-aware read: return enhanced Markdown heading outline + keypoints
    // summary + sidecar metadata so an agent can target sections without downloading
    // the whole document.
    app.get('/api/notes/:id/outline', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const { id } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) {
                return res.status(404).json({ error: 'Notepad not found' });
            }
            const [content, kpDoc] = await Promise.all([
                storage.readNoteContent(notepad),
                storage.readNoteKeypoints(notepad.id)
            ]);
            const keypoints = Array.isArray(kpDoc?.keypoints) ? kpDoc.keypoints : [];
            res.json({
                version: notepad.version || 1,
                type: notepad.type || 'scratch',
                projects: Array.isArray(notepad.projects) ? notepad.projects : [],
                tags: Array.isArray(notepad.tags) ? notepad.tags : [],
                status: notepad.status || 'active',
                outline: buildDetailedOutline(content, keypoints),
                keypointsSummary: summarizeKeypoints(keypoints)
            });
        } catch (err) {
            res.status(500).json({ error: 'Error reading outline' });
        }
    });

    // Targeted single-section read (?includeChildren=0|1) with located section keypoints.
    app.get('/api/notes/:id/sections/:slug', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const { id, slug } = req.params;
            const includeChildren = req.query.includeChildren === '1' || req.query.includeChildren === 'true';
            const { notepad } = await findNotepadById(id);
            if (!notepad) {
                return res.status(404).json({ error: 'Notepad not found' });
            }
            const [content, kpDoc] = await Promise.all([
                storage.readNoteContent(notepad),
                storage.readNoteKeypoints(notepad.id)
            ]);
            const sectionRes = readSection(content, decodeURIComponent(String(slug || '')), { includeChildren });
            if (!sectionRes.ok) {
                return res.status(400).json({
                    error: sectionRes.error,
                    code: String(sectionRes.errorCode || 'SECTION_NOT_FOUND').toUpperCase(),
                    retryable: true,
                    outline: sectionRes.outline,
                    recoveryHint: 'Use an exact section.id slug from outline.'
                });
            }
            const keypoints = (kpDoc?.keypoints || [])
                .map(kp => ({ ...kp, located: locateKeypoint(content, kp) }))
                .filter(item => item.located.sectionSlug === sectionRes.section.id || item.sectionSlug === sectionRes.section.id);
            res.json({
                id: notepad.id,
                version: notepad.version || 1,
                section: sectionRes.section,
                content: sectionRes.content,
                keypoints
            });
        } catch (err) {
            res.status(500).json({ error: 'Error reading section' });
        }
    });

    // Cross-note sidecar Keypoints query
    app.get('/api/keypoints', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const projectFilter = String(req.query.project || '').trim().toLowerCase();
            const roleFilter = String(req.query.role || '').trim().toLowerCase();
            const noteIdFilter = String(req.query.noteId || '').trim();
            const queryText = String(req.query.q || '').trim().toLowerCase();
            const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));

            const meta = await storage.readNotepadsMeta();
            const notepadById = new Map((meta.notepads || []).map(n => [n.id, n]));
            const targetIds = noteIdFilter
                ? (notepadById.has(noteIdFilter) ? [noteIdFilter] : [])
                : await storage.listAllKeypointNoteIds();

            const items = [];
            for (const noteId of targetIds) {
                const notepad = notepadById.get(noteId);
                if (!notepad) continue;
                if (projectFilter) {
                    const projs = Array.isArray(notepad.projects) ? notepad.projects : [];
                    if (!projs.some(p => String(p).toLowerCase() === projectFilter)) continue;
                }
                const kpDoc = await storage.readNoteKeypoints(noteId);
                const list = Array.isArray(kpDoc?.keypoints) ? kpDoc.keypoints : [];
                if (!list.length) continue;
                const content = await storage.readNoteContent(notepad);
                for (const kp of list) {
                    if (roleFilter && String(kp.role || '').toLowerCase() !== roleFilter) continue;
                    if (queryText) {
                        const hay = `${kp.label || ''}\n${kp.quote || ''}\n${notepad.name || ''}`.toLowerCase();
                        if (!hay.includes(queryText)) continue;
                    }
                    items.push({
                        ...kp,
                        noteName: notepad.name,
                        projects: Array.isArray(notepad.projects) ? notepad.projects : [],
                        located: locateKeypoint(content, kp)
                    });
                }
            }

            items.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
            res.json({ keypoints: items.slice(0, limit), total: items.length });
        } catch (err) {
            console.error('Error querying keypoints:', err);
            res.status(500).json({ error: 'Error querying keypoints' });
        }
    });

    app.get('/api/notes/:id/keypoints', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const { id } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) return res.status(404).json({ error: 'Notepad not found' });
            const [content, kpDoc] = await Promise.all([
                storage.readNoteContent(notepad),
                storage.readNoteKeypoints(notepad.id)
            ]);
            const keypoints = (kpDoc?.keypoints || []).map(kp => ({
                ...kp,
                located: locateKeypoint(content, kp)
            }));
            res.json({ noteId: notepad.id, version: notepad.version || 1, keypoints });
        } catch (err) {
            res.status(500).json({ error: 'Error reading keypoints' });
        }
    });

    app.post('/api/notes/:id/keypoints', async (req, res) => {
        try {
            const { id } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) return res.status(404).json({ error: 'Notepad not found' });
            const content = await storage.readNoteContent(notepad);
            const record = createKeypointRecord(content, notepad.id, notepad.version || 1, req.body || {}, req.actor);

            const saved = await storage.withKeypointWriteLock(notepad.id, async () => {
                const kpDoc = await storage.readNoteKeypoints(notepad.id);
                kpDoc.keypoints.push(record);
                await storage.writeNoteKeypoints(notepad.id, kpDoc);
                return record;
            });

            res.status(201).json({
                keypoint: {
                    ...saved,
                    located: locateKeypoint(content, saved)
                }
            });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'KEYPOINT_ERROR' });
            }
            console.error('Error creating keypoint:', err);
            res.status(500).json({ error: 'Error creating keypoint' });
        }
    });

    app.patch('/api/notes/:id/keypoints/:kpId', async (req, res) => {
        try {
            const { id, kpId } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) return res.status(404).json({ error: 'Notepad not found' });
            const content = await storage.readNoteContent(notepad);
            const body = req.body && typeof req.body === 'object' ? req.body : {};

            const updated = await storage.withKeypointWriteLock(notepad.id, async () => {
                const kpDoc = await storage.readNoteKeypoints(notepad.id);
                const idx = kpDoc.keypoints.findIndex(k => k.id === kpId);
                if (idx === -1) return null;
                const existing = kpDoc.keypoints[idx];
                const next = { ...existing, updatedAt: Date.now() };
                if (typeof body.label === 'string' && body.label.trim()) {
                    next.label = body.label.trim().slice(0, 120);
                }
                if (body.role !== undefined) {
                    next.role = normalizeKeypointRole(body.role, existing.role);
                }
                if (typeof body.quote === 'string' && body.quote.trim() && body.quote.trim() !== existing.quote) {
                    const reanchored = createKeypointRecord(content, notepad.id, notepad.version || 1, {
                        label: next.label,
                        role: next.role,
                        quote: body.quote,
                        sectionSlug: body.sectionSlug || existing.sectionSlug
                    }, req.actor);
                    next.quote = reanchored.quote;
                    next.prefixContext = reanchored.prefixContext;
                    next.suffixContext = reanchored.suffixContext;
                    next.sectionSlug = reanchored.sectionSlug;
                    next.lineHint = reanchored.lineHint;
                    next.baseNoteVersion = reanchored.baseNoteVersion;
                }
                kpDoc.keypoints[idx] = next;
                await storage.writeNoteKeypoints(notepad.id, kpDoc);
                return next;
            });

            if (!updated) return res.status(404).json({ error: 'Keypoint not found' });
            res.json({ keypoint: { ...updated, located: locateKeypoint(content, updated) } });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'KEYPOINT_ERROR' });
            }
            console.error('Error updating keypoint:', err);
            res.status(500).json({ error: 'Error updating keypoint' });
        }
    });

    app.delete('/api/notes/:id/keypoints/:kpId', async (req, res) => {
        try {
            const { id, kpId } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) return res.status(404).json({ error: 'Notepad not found' });

            const removed = await storage.withKeypointWriteLock(notepad.id, async () => {
                const kpDoc = await storage.readNoteKeypoints(notepad.id);
                const before = kpDoc.keypoints.length;
                kpDoc.keypoints = kpDoc.keypoints.filter(k => k.id !== kpId);
                if (kpDoc.keypoints.length === before) return false;
                await storage.writeNoteKeypoints(notepad.id, kpDoc);
                return true;
            });

            if (!removed) return res.status(404).json({ error: 'Keypoint not found' });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: 'Error deleting keypoint' });
        }
    });

    // Sidecar edit ledger read (newest entries first, capped at 50 ring entries)
    app.get('/api/notes/:id/ledger', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const { id } = req.params;
            const { notepad } = await findNotepadById(id);
            if (!notepad) return res.status(404).json({ error: 'Notepad not found' });
            const limit = Math.max(1, Math.min(50, parseInt(req.query.limit, 10) || 50));
            const doc = await storage.readEditLedger('notepad', notepad.id);
            const entries = [...(doc.entries || [])].reverse().slice(0, limit);
            res.json({
                noteId: notepad.id,
                version: notepad.version || 1,
                total: (doc.entries || []).length,
                entries
            });
        } catch (err) {
            console.error('Error reading edit ledger:', err);
            res.status(500).json({ error: 'Error reading edit ledger' });
        }
    });

    // Safe forward-incremental revert: applies the entry's reverseEdit on current
    // content and bumps version+1. Refuses (409 REVERT_CONFLICT) if later edits
    // overlap the reverted span so newer human prose is never clobbered.
    app.post('/api/notes/:id/ledger/:entryId/revert', async (req, res) => {
        try {
            const { id, entryId } = req.params;
            const result = await storage.withNotepadWriteLock(async () => {
                const { data, notepad } = await findNotepadById(id);
                if (!notepad) {
                    return { errorStatus: 404, errorBody: { error: 'Notepad not found' } };
                }

                const doc = await storage.readEditLedger('notepad', notepad.id);
                const entries = Array.isArray(doc.entries) ? [...doc.entries] : [];
                const targetIndex = entries.findIndex(item => item.entryId === entryId);
                if (targetIndex === -1) {
                    return {
                        errorStatus: 404,
                        errorBody: { error: 'Ledger entry not found', code: 'LEDGER_ENTRY_NOT_FOUND' }
                    };
                }

                const targetEntry = entries[targetIndex];
                const currentContent = await storage.readNoteContent(notepad);
                const revertRes = applyLedgerRevert(currentContent, targetEntry);
                if (!revertRes.ok) {
                    return {
                        errorStatus: 409,
                        errorBody: {
                            error: revertRes.error || 'Revert conflicts with newer edits',
                            code: revertRes.code || 'REVERT_CONFLICT',
                            currentVersion: notepad.version || 1
                        }
                    };
                }

                const prevVersion = notepad.version || 1;
                await storage.writeNoteContent(notepad, revertRes.content);
                notepad.updatedAt = Date.now();
                notepad.version = prevVersion + 1;
                const editStats = recordNoteEdit(notepad);
                await storage.saveNotepadsMeta(data);

                const revertLedgerEntry = createLedgerEntry({
                    beforeContent: currentContent,
                    afterContent: revertRes.content,
                    edits: [],
                    baseVersion: prevVersion,
                    version: notepad.version,
                    actor: req.actor,
                    summary: `Revert: ${targetEntry.summary || targetEntry.entryId}`,
                    revertedEntryId: targetEntry.entryId
                });

                entries[targetIndex] = {
                    ...targetEntry,
                    revertedAt: Date.now(),
                    revertedByVersion: notepad.version,
                    revertedByEntryId: revertLedgerEntry.entryId
                };
                entries.push(revertLedgerEntry);
                const trimmed = entries.length > 50 ? entries.slice(entries.length - 50) : entries;
                await storage.writeEditLedger('notepad', notepad.id, {
                    schemaVersion: 1,
                    entries: trimmed
                });

                return {
                    content: revertRes.content,
                    version: notepad.version,
                    revertedEntry: entries[targetIndex],
                    revertLedgerEntry,
                    ...editStats
                };
            });

            if (result.errorStatus) {
                return res.status(result.errorStatus).json(result.errorBody);
            }

            broadcastUpdate(id, result.content, req.actor?.id || 'human', result.version, {
                contentHash: hashContent(result.content),
                ...getNoteEditStats(result)
            });
            scheduleIndexNotepads();

            res.json({
                success: true,
                version: result.version,
                revertedEntryId: entryId,
                ledgerEntry: result.revertLedgerEntry,
                ...getNoteEditStats(result)
            });
        } catch (err) {
            console.error('Error reverting ledger entry:', err);
            res.status(500).json({ error: 'Error reverting ledger entry' });
        }
    });

    app.post('/api/notes/:id', async (req, res) => {
        try {
            const { id } = req.params;
            if (!id || id === 'undefined' || id === 'null') {
                return res.status(400).json({ error: 'Invalid notepad id' });
            }
            await storage.init();

            const clientVersion = Number(req.body.baseVersion);
            const content = req.body.content;
            const senderId = req.body.userId || 'api';
            const saveId = typeof req.body.saveId === 'string' ? req.body.saveId : undefined;
            const contentHash = hashContent(content);

            const result = await storage.withNotepadWriteLock(async () => {
                const { data, notepad } = await findNotepadById(id);

                if (notepad) {
                    const currentContent = await storage.readNoteContent(notepad);
                    // 内容与已存内容完全一致就不是一次修改：不计版本、不刷新
                    // updatedAt（文章水印的"更新时间/修改次数"只反映真实保
                    // 存），也不再广播。这同时覆盖 stale 重试与 baseVersion
                    // 跟手时的 noop 保存（打字后又在防抖窗口内撤销等）。
                    if (currentContent === content) {
                        return { unchanged: true, version: notepad.version || 1, ...getNoteEditStats(notepad) };
                    }
                    if (Number.isFinite(clientVersion) && (notepad.version || 1) > clientVersion) {
                        return { conflict: true, currentVersion: notepad.version || 1 };
                    }
                }

                if (!notepad) {
                    const fallbackNotepad = { id, name: id };
                    await storage.writeNoteContent(fallbackNotepad, req.body.content);
                } else {
                    await storage.writeNoteContent(notepad, req.body.content);
                }

                const targetNotepad = data?.notepads?.find(n => n.id === id) || notepad;
                let version = targetNotepad?.version || 1;
                let editStats = getNoteEditStats(targetNotepad);
                if (targetNotepad) {
                    targetNotepad.updatedAt = Date.now();
                    if (!targetNotepad.createdAt) targetNotepad.createdAt = Date.now();
                    targetNotepad.version = (targetNotepad.version || 1) + 1;
                    version = targetNotepad.version;
                    editStats = recordNoteEdit(targetNotepad, req.body.editSessionId, req.body.previousEditSessionId);
                    await storage.saveNotepadsMeta(data);
                }
                return { version, ...editStats };
            });

            if (result.conflict) {
                return res.status(409).json({
                    error: 'Notepad has been updated on another device',
                    code: 'VERSION_CONFLICT',
                    retryable: true,
                    currentVersion: result.currentVersion,
                    recoveryHint: 'Fetch the latest section/outline before retrying.'
                });
            }
            if (result.unchanged) {
                return res.json({
                    success: true,
                    version: result.version,
                    saveId,
                    contentHash,
                    unchanged: true,
                    ...getNoteEditStats(result)
                });
            }

            broadcastUpdate(id, content, senderId, result.version, { saveId, contentHash, ...getNoteEditStats(result) });
            scheduleIndexNotepads();
            res.json({ success: true, version: result.version, saveId, contentHash, ...getNoteEditStats(result) });
        } catch (err) {
            res.status(500).json({ error: 'Error saving notes' });
        }
    });

    app.patch('/api/notes/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const { userId, baseVersion } = req.body || {};
            const senderId = userId || 'api';

            const idemKey = idempotencyStore.extractKey(req);
            const idemCacheKey = idempotencyStore.buildKey({
                actorId: req.actor?.id || 'human',
                method: 'PATCH',
                scope: `/api/notes/${id}`,
                key: idemKey
            });
            if (idemCacheKey) {
                const cached = idempotencyStore.get(idemCacheKey);
                if (cached) return res.status(cached.status).json(cached.body);
            }

            const result = await storage.withNotepadWriteLock(async () => {
                const { data, notepad } = await findNotepadById(id);
                if (!notepad) {
                    return { errorStatus: 404, error: 'Notepad not found' };
                }

                const policyViolation = checkAgentNoteEditPolicy(req.actor, notepad, [req.body?.action]);
                if (policyViolation) {
                    return { errorStatus: policyViolation.status, errorBody: policyViolation.body };
                }

                const clientVersion = Number(baseVersion);
                if (Number.isFinite(clientVersion) && (notepad.version || 1) > clientVersion) {
                    return {
                        errorStatus: 409,
                        error: 'Notepad has been updated on another device',
                        currentVersion: notepad.version || 1
                    };
                }

                const currentContent = await storage.readNoteContent(notepad);
                const edit = applyNoteEdit(currentContent, req.body);

                if (!edit.ok) {
                    const errorBody = { error: edit.error };
                    // Preserve the historical { success: false, ... } shape for
                    // content-matching failures; a bare invalid action stays { error }.
                    if (edit.errorCode !== 'invalid_action') errorBody.success = false;
                    if (edit.target !== undefined) errorBody.target = edit.target;
                    if (edit.section !== undefined) errorBody.section = edit.section;
                    if (edit.matchCount !== undefined) errorBody.matchCount = edit.matchCount;
                    if (edit.errorCode === 'section_not_found' || edit.errorCode === 'ambiguous_section') {
                        errorBody.code = edit.errorCode.toUpperCase();
                        errorBody.retryable = true;
                        errorBody.outline = buildOutline(currentContent);
                        errorBody.recoveryHint = 'Use an exact section.id slug from outline.';
                    }
                    return { errorStatus: statusForEditError(edit.errorCode), errorBody };
                }

                if (!edit.modified) {
                    return { content: edit.content, modified: false, version: notepad.version || 1, ...getNoteEditStats(notepad) };
                }

                if (shouldRouteToProposal(req.actor, notepad, [req.body])) {
                    const proposal = buildProposalRecord({
                        notepad,
                        currentContent,
                        afterContent: edit.content,
                        edits: [req.body],
                        actor: req.actor,
                        summary: req.body?.summary,
                        citations: req.body?.citations
                    });
                    await saveNewProposal(storage, proposal);
                    return {
                        proposalCreated: true,
                        proposal,
                        version: notepad.version || 1,
                        ...getNoteEditStats(notepad)
                    };
                }

                const prevVersion = notepad.version || 1;
                await storage.writeNoteContent(notepad, edit.content);

                const targetNotepad = data?.notepads?.find(n => n.id === id) || notepad;
                let savedVersion = prevVersion;
                let editStats = getNoteEditStats(notepad);
                if (targetNotepad) {
                    targetNotepad.updatedAt = Date.now();
                    targetNotepad.version = (targetNotepad.version || 1) + 1;
                    savedVersion = targetNotepad.version;
                    editStats = recordNoteEdit(targetNotepad, req.body.editSessionId, req.body.previousEditSessionId);
                    await storage.saveNotepadsMeta(data);
                }

                const ledgerEntry = createLedgerEntry({
                    beforeContent: currentContent,
                    afterContent: edit.content,
                    edits: [req.body],
                    baseVersion: prevVersion,
                    version: savedVersion,
                    actor: req.actor,
                    summary: req.body?.summary
                });
                await appendNotepadLedgerEntry(storage, notepad.id, ledgerEntry);

                return {
                    content: edit.content,
                    modified: true,
                    version: savedVersion,
                    ledgerEntryId: ledgerEntry.entryId,
                    ...editStats,
                    matchCount: edit.matchCount,
                    replaced: edit.replaced,
                    section: edit.section
                };
            });

            if (result.errorStatus) {
                if (result.errorStatus === 400 || result.errorStatus === 403) {
                    return res.status(result.errorStatus).json(result.errorBody);
                }
                if (result.errorStatus === 404) return res.status(404).json({ error: result.error });
                return res.status(409).json({
                    error: result.error,
                    code: 'VERSION_CONFLICT',
                    retryable: true,
                    currentVersion: result.currentVersion,
                    recoveryHint: 'Fetch the latest section/outline before retrying.'
                });
            }

            if (result.proposalCreated) {
                broadcastWebSocketMessage?.({
                    type: 'proposals_update',
                    action: 'created',
                    proposal: result.proposal
                });
                const body = {
                    success: true,
                    mode: 'proposal',
                    proposalCreated: true,
                    modified: false,
                    version: result.version,
                    proposal: result.proposal
                };
                if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 202, body });
                return res.status(202).json(body);
            }

            const includeContent = wantsContent(req);
            if (result.modified) {
                broadcastUpdate(id, result.content, senderId, result.version, { contentHash: hashContent(result.content), ...getNoteEditStats(result) });
                scheduleIndexNotepads();
                const body = {
                    success: true,
                    modified: true,
                    version: result.version,
                    ...(result.ledgerEntryId ? { ledgerEntryId: result.ledgerEntryId } : {}),
                    ...getNoteEditStats(result)
                };
                if (includeContent) body.content = result.content;
                if (result.matchCount !== undefined) body.matchCount = result.matchCount;
                if (result.replaced !== undefined) body.replaced = result.replaced;
                if (result.section !== undefined) body.section = result.section;
                if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 200, body });
                return res.json(body);
            }
            const body = { success: true, modified: false, version: result.version, ...getNoteEditStats(result) };
            if (includeContent) body.content = result.content;
            if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 200, body });
            res.json(body);
        } catch (err) {
            console.error('Error patching notes:', err);
            res.status(500).json({ error: 'Error patching notes' });
        }
    });

    // Batch atomic editing: apply an ordered list of edits under a single write
    // lock and a single version bump. Each edit sees the result of the previous
    // one, and if any edit fails the whole request is rejected without writing,
    // so an agent never leaves the note half-edited.
    app.post('/api/notes/:id/edits', async (req, res) => {
        try {
            const { id } = req.params;
            const { userId, baseVersion, edits } = req.body || {};
            const senderId = userId || 'api';

            const idemKey = idempotencyStore.extractKey(req);
            const idemCacheKey = idempotencyStore.buildKey({
                actorId: req.actor?.id || 'human',
                method: 'POST',
                scope: `/api/notes/${id}/edits`,
                key: idemKey
            });
            if (idemCacheKey) {
                const cached = idempotencyStore.get(idemCacheKey);
                if (cached) return res.status(cached.status).json(cached.body);
            }

            const result = await storage.withNotepadWriteLock(async () => {
                const { data, notepad } = await findNotepadById(id);
                if (!notepad) {
                    return { errorStatus: 404, error: 'Notepad not found' };
                }

                const actions = Array.isArray(edits) ? edits.map(item => item?.action) : [];
                const policyViolation = checkAgentNoteEditPolicy(req.actor, notepad, actions);
                if (policyViolation) {
                    return { errorStatus: policyViolation.status, errorBody: policyViolation.body };
                }

                const clientVersion = Number(baseVersion);
                if (Number.isFinite(clientVersion) && (notepad.version || 1) > clientVersion) {
                    return {
                        errorStatus: 409,
                        error: 'Notepad has been updated on another device',
                        currentVersion: notepad.version || 1
                    };
                }

                const currentContent = await storage.readNoteContent(notepad);
                const batch = applyNoteEdits(currentContent, edits);
                if (!batch.ok) {
                    const errorBody = { success: false, error: batch.error };
                    if (batch.index !== undefined) errorBody.index = batch.index;
                    if (batch.target !== undefined) errorBody.target = batch.target;
                    if (batch.section !== undefined) errorBody.section = batch.section;
                    if (batch.matchCount !== undefined) errorBody.matchCount = batch.matchCount;
                    if (batch.errorCode === 'section_not_found' || batch.errorCode === 'ambiguous_section') {
                        errorBody.code = batch.errorCode.toUpperCase();
                        errorBody.retryable = true;
                        errorBody.outline = buildOutline(currentContent);
                        errorBody.recoveryHint = 'Use an exact section.id slug from outline.';
                    }
                    return { errorStatus: 400, errorBody };
                }

                if (!batch.modified) {
                    return { content: batch.content, modified: false, version: notepad.version || 1, results: batch.results, ...getNoteEditStats(notepad) };
                }

                if (shouldRouteToProposal(req.actor, notepad, edits)) {
                    const proposal = buildProposalRecord({
                        notepad,
                        currentContent,
                        afterContent: batch.content,
                        edits,
                        actor: req.actor,
                        summary: req.body?.summary,
                        citations: req.body?.citations
                    });
                    await saveNewProposal(storage, proposal);
                    return {
                        proposalCreated: true,
                        proposal,
                        version: notepad.version || 1,
                        results: batch.results,
                        ...getNoteEditStats(notepad)
                    };
                }

                const prevVersion = notepad.version || 1;
                await storage.writeNoteContent(notepad, batch.content);

                const targetNotepad = data?.notepads?.find(n => n.id === id) || notepad;
                let savedVersion = prevVersion;
                let editStats = getNoteEditStats(notepad);
                if (targetNotepad) {
                    targetNotepad.updatedAt = Date.now();
                    targetNotepad.version = (targetNotepad.version || 1) + 1;
                    savedVersion = targetNotepad.version;
                    editStats = recordNoteEdit(targetNotepad, req.body.editSessionId, req.body.previousEditSessionId);
                    await storage.saveNotepadsMeta(data);
                }

                const ledgerEntry = createLedgerEntry({
                    beforeContent: currentContent,
                    afterContent: batch.content,
                    edits,
                    baseVersion: prevVersion,
                    version: savedVersion,
                    actor: req.actor,
                    summary: req.body?.summary
                });
                await appendNotepadLedgerEntry(storage, notepad.id, ledgerEntry);

                return {
                    content: batch.content,
                    modified: true,
                    version: savedVersion,
                    ledgerEntryId: ledgerEntry.entryId,
                    results: batch.results,
                    ...editStats
                };
            });

            if (result.errorStatus) {
                if (result.errorStatus === 400 || result.errorStatus === 403) {
                    return res.status(result.errorStatus).json(result.errorBody);
                }
                if (result.errorStatus === 404) return res.status(404).json({ error: result.error });
                return res.status(409).json({
                    error: result.error,
                    code: 'VERSION_CONFLICT',
                    retryable: true,
                    currentVersion: result.currentVersion,
                    recoveryHint: 'Fetch the latest section/outline before retrying.'
                });
            }

            if (result.proposalCreated) {
                broadcastWebSocketMessage?.({
                    type: 'proposals_update',
                    action: 'created',
                    proposal: result.proposal
                });
                const body = {
                    success: true,
                    mode: 'proposal',
                    proposalCreated: true,
                    modified: false,
                    version: result.version,
                    proposal: result.proposal
                };
                if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 202, body });
                return res.status(202).json(body);
            }

            const includeContent = wantsContent(req);
            if (result.modified) {
                broadcastUpdate(id, result.content, senderId, result.version, { contentHash: hashContent(result.content), ...getNoteEditStats(result) });
                scheduleIndexNotepads();
                const body = {
                    success: true,
                    modified: true,
                    version: result.version,
                    ...(result.ledgerEntryId ? { ledgerEntryId: result.ledgerEntryId } : {}),
                    results: result.results,
                    ...getNoteEditStats(result)
                };
                if (includeContent) body.content = result.content;
                if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 200, body });
                return res.json(body);
            }
            const body = { success: true, modified: false, version: result.version, results: result.results, ...getNoteEditStats(result) };
            if (includeContent) body.content = result.content;
            if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 200, body });
            res.json(body);
        } catch (err) {
            console.error('Error applying note edits:', err);
            res.status(500).json({ error: 'Error applying note edits' });
        }
    });
}

module.exports = { registerNoteRoutes };
