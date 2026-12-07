/*
 * Express HTTP routes for co-authoring proposals (list/read/create/accept/reject)
 * and cross-domain project organization aggregation across notepads, thoughts,
 * and canvases with WebSocket notifications and actor write-policy guardrails.
 */
'use strict';

const crypto = require('crypto');
const {
    applyNoteEdits,
    buildOutline
} = require('../scripts/note-edits');
const { recordNoteEdit, getNoteEditStats } = require('../scripts/note-edit-stats');
const { createIdempotencyStore } = require('../scripts/coauthor/idempotency-store');
const {
    aggregateByProjects,
    resolveEffectiveStatus
} = require('../scripts/coauthor/metadata-org');
const {
    buildProposalRecord,
    saveNewProposal,
    acceptProposal,
    rejectProposal
} = require('../scripts/coauthor/proposal-service');

const LOG_ALLOWED_AGENT_ACTIONS = new Set(['append', 'append_to_section']);

function hashContent(content) {
    return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

function checkProposalAgentPolicy(actor, notepad, edits) {
    if (actor?.kind !== 'agent') return null;
    for (const op of Array.isArray(edits) ? edits : []) {
        if (op?.action === 'overwrite') {
            return {
                status: 403,
                body: {
                    error: 'Agents are not allowed to overwrite full notes',
                    code: 'AGENT_OVERWRITE_FORBIDDEN'
                }
            };
        }
        if ((notepad?.type || 'scratch') === 'log' && !LOG_ALLOWED_AGENT_ACTIONS.has(op?.action)) {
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

function registerProposalRoutes(app, context) {
    const {
        storage,
        findNotepadById,
        broadcastUpdate,
        broadcastWebSocketMessage,
        scheduleIndexNotepads,
        idempotencyStore = createIdempotencyStore()
    } = context;

    function broadcastProposalEvent(action, proposal) {
        if (typeof broadcastWebSocketMessage === 'function') {
            broadcastWebSocketMessage({
                type: 'proposals_update',
                action,
                proposal
            });
        }
    }

    // Cross-domain project & status aggregation across notepads, thoughts, and canvases
    app.get('/api/organization/projects', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
            const projectFilter = String(req.query.project || '').trim().toLowerCase();

            const [notepadsMeta, canvasesMeta, thoughts] = await Promise.all([
                storage.readNotepadsMeta(),
                storage.readCanvasesMeta(),
                storage.readThoughts()
            ]);

            const notepads = Array.isArray(notepadsMeta?.notepads) ? notepadsMeta.notepads : [];
            const canvases = Array.isArray(canvasesMeta?.canvases) ? canvasesMeta.canvases : [];
            const thoughtList = Array.isArray(thoughts) ? thoughts : [];

            let projects = aggregateByProjects({
                notepads,
                thoughts: thoughtList,
                canvases,
                includeArchived
            });

            if (projectFilter) {
                projects = projects.filter(p => p.name.toLowerCase() === projectFilter);
            }

            const statusCounts = { inbox: 0, active: 0, archived: 0 };
            for (const item of [...notepads, ...canvases, ...thoughtList]) {
                const st = resolveEffectiveStatus(item);
                statusCounts[st] = (statusCounts[st] || 0) + 1;
            }

            res.json({ projects, statusCounts });
        } catch (err) {
            console.error('Error aggregating organization projects:', err);
            res.status(500).json({ error: 'Error reading organization overview' });
        }
    });

    // List proposals (defaults to all if status omitted, or ?status=pending|accepted|rejected|stale)
    app.get('/api/proposals', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const status = String(req.query.status || '').trim().toLowerCase();
            const targetType = String(req.query.targetType || '').trim().toLowerCase();
            const targetId = String(req.query.targetId || '').trim();
            const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));

            const proposals = await storage.listProposals({ status, targetType, targetId, limit });
            res.json({ proposals, total: proposals.length });
        } catch (err) {
            console.error('Error listing proposals:', err);
            res.status(500).json({ error: 'Error listing proposals' });
        }
    });

    app.get('/api/proposals/:id', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const proposal = await storage.readProposal(req.params.id);
            if (!proposal) return res.status(404).json({ error: 'Proposal not found', code: 'PROPOSAL_NOT_FOUND' });
            res.json({ proposal });
        } catch (err) {
            console.error('Error reading proposal:', err);
            res.status(500).json({ error: 'Error reading proposal' });
        }
    });

    // Explicitly submit a pending edit proposal for a notepad
    app.post('/api/proposals', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const targetType = String(body.targetType || 'notepad').trim().toLowerCase();
            const targetId = String(body.targetId || body.noteId || '').trim();
            const edits = body.edits;
            const summary = body.summary;
            const citations = Array.isArray(body.citations) ? body.citations : body.sourceRefs;
            const baseVersion = body.baseVersion;

            if (targetType !== 'notepad') {
                return res.status(400).json({ error: 'Only targetType "notepad" is supported', code: 'UNSUPPORTED_TARGET_TYPE' });
            }
            if (!targetId || !Array.isArray(edits) || edits.length === 0) {
                return res.status(400).json({ error: 'targetId and non-empty edits[] are required', code: 'INVALID_PROPOSAL' });
            }

            const idemKey = idempotencyStore.extractKey(req);
            const idemCacheKey = idempotencyStore.buildKey({
                actorId: req.actor?.id || 'human',
                method: 'POST',
                scope: `/api/proposals:${targetId}`,
                key: idemKey
            });
            if (idemCacheKey) {
                const cached = idempotencyStore.get(idemCacheKey);
                if (cached) return res.status(cached.status).json(cached.body);
            }

            const { notepad } = await findNotepadById(targetId);
            if (!notepad) {
                return res.status(404).json({ error: 'Notepad not found', code: 'NOTEPAD_NOT_FOUND' });
            }

            const policyViolation = checkProposalAgentPolicy(req.actor, notepad, edits);
            if (policyViolation) {
                return res.status(policyViolation.status).json(policyViolation.body);
            }

            const currentVersion = notepad.version || 1;
            const clientVersion = Number(baseVersion);
            if (Number.isFinite(clientVersion) && currentVersion > clientVersion) {
                return res.status(409).json({
                    error: 'Notepad has been updated on another device',
                    code: 'VERSION_CONFLICT',
                    retryable: true,
                    currentVersion,
                    recoveryHint: 'Fetch the latest section/outline before retrying.'
                });
            }

            const currentContent = await storage.readNoteContent(notepad);
            const batch = applyNoteEdits(currentContent, edits);
            if (!batch.ok) {
                return res.status(400).json({
                    success: false,
                    error: batch.error,
                    code: String(batch.errorCode || 'EDIT_FAILED').toUpperCase(),
                    index: batch.index,
                    retryable: true,
                    outline: buildOutline(currentContent),
                    recoveryHint: 'Use an exact section.id slug from outline.'
                });
            }

            if (!batch.modified) {
                return res.status(400).json({ error: 'Proposal edits produce no changes', code: 'NO_CHANGES' });
            }

            const proposal = buildProposalRecord({
                notepad,
                currentContent,
                afterContent: batch.content,
                edits,
                actor: req.actor,
                summary,
                citations
            });

            await saveNewProposal(storage, proposal);
            broadcastProposalEvent('created', proposal);

            const responseBody = { success: true, proposal };
            if (idemCacheKey) idempotencyStore.set(idemCacheKey, { status: 201, body: responseBody });
            res.status(201).json(responseBody);
        } catch (err) {
            console.error('Error creating proposal:', err);
            res.status(500).json({ error: 'Error creating proposal' });
        }
    });

    // Accept a pending proposal atomically (writes note + bumps version + logs edit ledger)
    app.post('/api/proposals/:id/accept', async (req, res) => {
        try {
            if (req.actor?.kind === 'agent' && req.actor?.writePolicy !== 'direct') {
                return res.status(403).json({
                    error: 'Agents with proposal writePolicy cannot approve proposals',
                    code: 'PROPOSAL_APPROVAL_FORBIDDEN'
                });
            }

            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const editedEdits = Array.isArray(body.edits) && body.edits.length > 0 ? body.edits : null;
            const editedText = typeof body.editedText === 'string' ? body.editedText : undefined;

            const result = await acceptProposal({
                storage,
                findNotepadById,
                proposalId: req.params.id,
                actor: req.actor,
                recordNoteEdit,
                editedEdits,
                editedText
            });

            if (result.errorStatus) {
                return res.status(result.errorStatus).json(result.errorBody);
            }

            broadcastUpdate?.(
                result.notepad.id,
                result.content,
                result.proposal.actor || req.actor?.id || 'human',
                result.version,
                {
                    contentHash: hashContent(result.content),
                    ...getNoteEditStats(result.notepad)
                }
            );
            broadcastProposalEvent('accepted', result.proposal);
            scheduleIndexNotepads?.(250);

            res.json({
                success: true,
                proposal: result.proposal,
                version: result.version,
                ledgerEntry: result.ledgerEntry
            });
        } catch (err) {
            console.error('Error accepting proposal:', err);
            res.status(500).json({ error: 'Error accepting proposal' });
        }
    });

    // Reject a pending proposal without modifying the note
    app.post('/api/proposals/:id/reject', async (req, res) => {
        try {
            const reason = req.body && typeof req.body === 'object' ? req.body.reason : '';
            const result = await rejectProposal({
                storage,
                proposalId: req.params.id,
                actor: req.actor,
                reason
            });

            if (result.errorStatus) {
                return res.status(result.errorStatus).json(result.errorBody);
            }

            broadcastProposalEvent('rejected', result.proposal);
            res.json({ success: true, proposal: result.proposal });
        } catch (err) {
            console.error('Error rejecting proposal:', err);
            res.status(500).json({ error: 'Error rejecting proposal' });
        }
    });
}

module.exports = { registerProposalRoutes };
