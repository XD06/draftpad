/*
 * Co-authoring Proposal service: policy routing, preview diff generation,
 * section-snapshot rebase checks, atomic accept (with edit ledger recording),
 * and rejection for AI-proposed article edits.
 */
'use strict';

const crypto = require('crypto');
const {
    applyNoteEdits,
    buildOutline,
    readSection
} = require('../note-edits');
const {
    createLedgerEntry,
    appendNotepadLedgerEntry
} = require('./edit-ledger');

const APPEND_ONLY_ACTIONS = new Set(['append', 'append_to_section']);
const SECTION_SCOPED_ACTIONS = new Set(['replace_section', 'append_to_section']);

function createProposalId() {
    return `prop_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

// Determine whether an edit request by `actor` on `notepad` should be routed
// to a pending Proposal instead of mutating the note directly.
// Rules (Spec §1 D-3 & §3.1):
// - Humans or agents with writePolicy === 'direct': direct write.
// - Agents with writePolicy !== 'direct' (default 'proposal'):
//   - type 'project' | 'reference': all edits -> proposal.
//   - type 'scratch': append / append_to_section -> direct; any rewrite/replace -> proposal.
//   - type 'log': append / append_to_section -> direct (non-append blocked 403 upstream).
function shouldRouteToProposal(actor, notepad, edits) {
    if (!actor || actor.kind !== 'agent') return false;
    if (actor.writePolicy === 'direct') return false;

    const docType = String(notepad?.type || 'scratch').trim().toLowerCase();
    if (docType === 'project' || docType === 'reference') {
        return true;
    }
    if (docType === 'log') {
        return false;
    }
    // scratch: pure appends write directly; any rewrite/replace/insert/prepend becomes proposal
    const list = Array.isArray(edits) ? edits : [];
    return list.some(op => !APPEND_ONLY_ACTIONS.has(op?.action));
}

function normalizeCitations(citations) {
    if (!Array.isArray(citations)) return [];
    const out = [];
    for (const item of citations.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const type = String(item.type || item.kind || '').trim().toLowerCase().slice(0, 32);
        const id = String(item.id || '').trim().slice(0, 120);
        if (!type || !id) continue;
        const entry = { type, id };
        if (typeof item.label === 'string' && item.label.trim()) {
            entry.label = item.label.trim().slice(0, 120);
        }
        if (typeof item.excerpt === 'string' && item.excerpt.trim()) {
            entry.excerpt = item.excerpt.trim().slice(0, 140);
        }
        out.push(entry);
    }
    return out;
}

// Compact line-level diff preview for review UI and API responses.
function buildPreviewDiff(before, after) {
    const beforeStr = String(before || '');
    const afterStr = String(after || '');
    const beforeLines = beforeStr.split('\n');
    const afterLines = afterStr.split('\n');

    let prefix = 0;
    const minLines = Math.min(beforeLines.length, afterLines.length);
    while (prefix < minLines && beforeLines[prefix] === afterLines[prefix]) {
        prefix += 1;
    }

    let suffix = 0;
    while (
        suffix < (minLines - prefix) &&
        beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
    ) {
        suffix += 1;
    }

    const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
    const added = afterLines.slice(prefix, afterLines.length - suffix);
    const contextBefore = beforeLines.slice(Math.max(0, prefix - 2), prefix);
    const contextAfter = beforeLines.slice(beforeLines.length - suffix, beforeLines.length - suffix + 2);

    return {
        beforeChars: beforeStr.length,
        afterChars: afterStr.length,
        removedLines: removed.length,
        addedLines: added.length,
        hunks: (removed.length || added.length)
            ? [{
                startLine: prefix + 1,
                contextBefore,
                removed: removed.slice(0, 80),
                added: added.slice(0, 80),
                contextAfter
            }]
            : []
    };
}

// Capture snapshots of every section targeted by section-scoped edits so
// acceptProposal can safely rebase if the note bumped version only in OTHER sections.
function buildSectionSnapshots(content, edits) {
    const list = Array.isArray(edits) ? edits : [];
    const allSectionScoped = list.length > 0 && list.every(op => SECTION_SCOPED_ACTIONS.has(op?.action));
    const snapshots = {};
    const touchedSections = [];

    for (const op of list) {
        if (!SECTION_SCOPED_ACTIONS.has(op?.action) || !op.section) continue;
        const sec = readSection(content, op.section, { includeChildren: false });
        if (sec.ok) {
            snapshots[sec.section.id] = sec.content;
            if (!touchedSections.includes(sec.section.id)) {
                touchedSections.push(sec.section.id);
            }
        }
    }

    return {
        allSectionScoped,
        touchedSections,
        sectionSnapshots: snapshots
    };
}

function canRebaseProposalOnCurrentContent(proposal, currentContent) {
    if (!proposal || !proposal.allSectionScoped) return false;
    const snapshots = proposal.sectionSnapshots && typeof proposal.sectionSnapshots === 'object'
        ? proposal.sectionSnapshots
        : null;
    if (!snapshots) return false;
    const slugs = Object.keys(snapshots);
    if (slugs.length === 0) return false;

    for (const slug of slugs) {
        const currentSec = readSection(currentContent, slug, { includeChildren: false });
        if (!currentSec.ok) return false;
        if (currentSec.content !== snapshots[slug]) return false;
    }
    return true;
}

function summarizeProposalEdits(edits, explicitSummary) {
    const clean = String(explicitSummary || '').trim();
    if (clean) return clean.slice(0, 240);
    const list = Array.isArray(edits) ? edits : [];
    if (list.length === 1) {
        const op = list[0];
        return `${op.action || 'edit'}${op.section ? ` (${op.section})` : ''}`;
    }
    return `Proposed ${list.length} edit(s)`;
}

// Build a Proposal record after validating edits against `currentContent`.
function buildProposalRecord({
    notepad,
    currentContent,
    afterContent,
    edits,
    actor,
    summary = '',
    citations = []
}) {
    const now = Date.now();
    const snap = buildSectionSnapshots(currentContent, edits);
    return {
        id: createProposalId(),
        targetType: 'notepad',
        targetId: notepad.id,
        targetTitle: notepad.name || notepad.id,
        baseVersion: notepad.version || 1,
        actor: String(actor?.id || 'human'),
        actorLabel: String(actor?.label || 'Owner'),
        summary: summarizeProposalEdits(edits, summary),
        citations: normalizeCitations(citations),
        edits,
        allSectionScoped: snap.allSectionScoped,
        touchedSections: snap.touchedSections,
        sectionSnapshots: snap.sectionSnapshots,
        previewDiff: buildPreviewDiff(currentContent, afterContent),
        status: 'pending',
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
        appliedVersion: null,
        rejectReason: null
    };
}

// Persist a proposal while respecting the acyclic lock order
// (safe to call either standalone or from inside `withNotepadWriteLock`).
async function saveNewProposal(storage, proposal) {
    return storage.withProposalWriteLock(async () => {
        await storage.writeProposal(proposal);
        return proposal;
    });
}

function resolveEffectiveProposalEdits(proposalEdits, { editedEdits = null, editedText = undefined } = {}) {
    if (Array.isArray(editedEdits) && editedEdits.length > 0) {
        return { edits: editedEdits, editedByOwner: true };
    }
    if (typeof editedText === 'string' && Array.isArray(proposalEdits) && proposalEdits.length === 1) {
        const op = { ...proposalEdits[0] };
        if (op.action === 'replace' || op.action === 'replace_first') {
            op.replacement = editedText;
        } else {
            op.text = editedText;
        }
        return { edits: [op], editedByOwner: true };
    }
    return { edits: proposalEdits, editedByOwner: false };
}

// Atomically accept a pending proposal:
// Acquires withNotepadWriteLock -> withProposalWriteLock (strictly acyclic).
async function acceptProposal({
    storage,
    findNotepadById,
    proposalId,
    actor,
    recordNoteEdit,
    editedEdits = null,
    editedText = undefined
}) {
    const existing = await storage.readProposal(proposalId);
    if (!existing) {
        return { errorStatus: 404, errorBody: { error: 'Proposal not found', code: 'PROPOSAL_NOT_FOUND' } };
    }
    if (existing.status !== 'pending') {
        return {
            errorStatus: 409,
            errorBody: {
                error: `Proposal is already ${existing.status}`,
                code: 'PROPOSAL_NOT_PENDING',
                status: existing.status
            }
        };
    }

    return storage.withNotepadWriteLock(async () => {
        return storage.withProposalWriteLock(async () => {
            const proposal = await storage.readProposal(proposalId);
            if (!proposal) {
                return { errorStatus: 404, errorBody: { error: 'Proposal not found', code: 'PROPOSAL_NOT_FOUND' } };
            }
            if (proposal.status !== 'pending') {
                return {
                    errorStatus: 409,
                    errorBody: {
                        error: `Proposal is already ${proposal.status}`,
                        code: 'PROPOSAL_NOT_PENDING',
                        status: proposal.status
                    }
                };
            }

            const { data, notepad } = await findNotepadById(proposal.targetId);
            if (!notepad) {
                proposal.status = 'stale';
                proposal.resolvedAt = Date.now();
                proposal.resolvedBy = String(actor?.id || 'human');
                await storage.writeProposal(proposal);
                return {
                    errorStatus: 404,
                    errorBody: { error: 'Target notepad not found', code: 'NOTEPAD_NOT_FOUND' }
                };
            }

            const currentVersion = notepad.version || 1;
            const currentContent = await storage.readNoteContent(notepad);

            if (currentVersion !== proposal.baseVersion) {
                const rebasable = canRebaseProposalOnCurrentContent(proposal, currentContent);
                if (!rebasable) {
                    proposal.status = 'stale';
                    proposal.resolvedAt = Date.now();
                    proposal.resolvedBy = String(actor?.id || 'human');
                    await storage.writeProposal(proposal);
                    return {
                        errorStatus: 409,
                        errorBody: {
                            error: 'Proposal is stale due to newer note edits',
                            code: 'PROPOSAL_STALE',
                            currentVersion,
                            baseVersion: proposal.baseVersion,
                            proposal
                        }
                    };
                }
            }

            const resolved = resolveEffectiveProposalEdits(proposal.edits, { editedEdits, editedText });
            const effectiveEdits = resolved.edits;
            const batch = applyNoteEdits(currentContent, effectiveEdits);
            if (!batch.ok) {
                proposal.status = 'stale';
                proposal.resolvedAt = Date.now();
                proposal.resolvedBy = String(actor?.id || 'human');
                await storage.writeProposal(proposal);
                return {
                    errorStatus: 409,
                    errorBody: {
                        error: `Proposal conflicts with current note: ${batch.error}`,
                        code: 'PROPOSAL_CONFLICT',
                        currentVersion,
                        outline: buildOutline(currentContent),
                        proposal
                    }
                };
            }

            await storage.writeNoteContent(notepad, batch.content);
            notepad.updatedAt = Date.now();
            notepad.version = currentVersion + 1;
            const editStats = typeof recordNoteEdit === 'function' ? recordNoteEdit(notepad) : {};
            await storage.saveNotepadsMeta(data);

            const ledgerSummary = resolved.editedByOwner
                ? `${proposal.summary}（主人微调后接受）`
                : proposal.summary;
            const ledgerEntry = createLedgerEntry({
                beforeContent: currentContent,
                afterContent: batch.content,
                edits: effectiveEdits,
                baseVersion: currentVersion,
                version: notepad.version,
                actor: { id: proposal.actor, label: proposal.actorLabel },
                summary: ledgerSummary,
                proposalId: proposal.id
            });
            await appendNotepadLedgerEntry(storage, notepad.id, ledgerEntry);

            proposal.status = 'accepted';
            proposal.resolvedAt = Date.now();
            proposal.resolvedBy = String(actor?.id || 'human');
            proposal.appliedVersion = notepad.version;
            if (resolved.editedByOwner) {
                proposal.editedByOwner = true;
                proposal.appliedEdits = effectiveEdits;
            }
            await storage.writeProposal(proposal);

            return {
                ok: true,
                proposal,
                notepad,
                content: batch.content,
                version: notepad.version,
                ledgerEntry,
                editStats
            };
        });
    });
}

async function rejectProposal({ storage, proposalId, actor, reason = '' }) {
    return storage.withProposalWriteLock(async () => {
        const proposal = await storage.readProposal(proposalId);
        if (!proposal) {
            return { errorStatus: 404, errorBody: { error: 'Proposal not found', code: 'PROPOSAL_NOT_FOUND' } };
        }
        if (proposal.status !== 'pending') {
            return {
                errorStatus: 409,
                errorBody: {
                    error: `Proposal is already ${proposal.status}`,
                    code: 'PROPOSAL_NOT_PENDING',
                    status: proposal.status
                }
            };
        }

        proposal.status = 'rejected';
        proposal.resolvedAt = Date.now();
        proposal.resolvedBy = String(actor?.id || 'human');
        proposal.rejectReason = String(reason || '').trim().slice(0, 240) || null;
        await storage.writeProposal(proposal);
        return { ok: true, proposal };
    });
}

module.exports = {
    shouldRouteToProposal,
    normalizeCitations,
    buildPreviewDiff,
    buildSectionSnapshots,
    canRebaseProposalOnCurrentContent,
    buildProposalRecord,
    saveNewProposal,
    acceptProposal,
    rejectProposal
};
