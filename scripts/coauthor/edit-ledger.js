/*
 * Sidecar edit ledger (50-entry ring buffer) and safe forward-incremental revert
 * for Markdown notes. Builds unique-context reverse edits so reverting an AI/API
 * edit never clobbers unrelated later human changes and rejects overlapping edits.
 */
'use strict';

const crypto = require('crypto');
const {
    applyNoteEdit,
    applyNoteEdits,
    countOccurrences
} = require('../note-edits');

const MAX_LEDGER_ENTRIES = 50;

function createLedgerEntryId() {
    return `led_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

// Compute a single minimal unique-context reverse edit turning `after` back into `before`.
// Always preserves untouched regions of the document when applied later.
function buildReverseEdit(before, after) {
    const prev = String(before || '');
    const next = String(after || '');
    if (prev === next) return null;

    // Special case: entire note became empty (only possible via human overwrite)
    if (next.length === 0) {
        return {
            action: 'empty_restore',
            replacement: prev
        };
    }

    let prefix = 0;
    const minLen = Math.min(prev.length, next.length);
    while (prefix < minLen && prev[prefix] === next[prefix]) {
        prefix += 1;
    }

    let suffix = 0;
    while (
        suffix < (minLen - prefix) &&
        prev[prev.length - 1 - suffix] === next[next.length - 1 - suffix]
    ) {
        suffix += 1;
    }

    const removedEnd = prev.length - suffix;
    const insertedEnd = next.length - suffix;

    // Expand context progressively so we stay inside the edited line/section
    // whenever possible (never grabbing unrelated neighboring sections unless
    // required for uniqueness).
    const prevNewlineIdx = next.lastIndexOf('\n', Math.max(0, prefix - 1));
    const lineLeftMax = prevNewlineIdx === -1 ? prefix : (prefix - (prevNewlineIdx + 1));
    const nextNewlineIdx = next.indexOf('\n', insertedEnd);
    const lineRightMax = nextNewlineIdx === -1 ? suffix : Math.min(suffix, nextNewlineIdx - insertedEnd);

    // Stage 1: expand to the current line boundaries first (keeps edits in other lines/sections safe)
    const candidatePairs = [
        [lineLeftMax, lineRightMax],
        [Math.min(prefix, lineLeftMax + 1), Math.min(suffix, lineRightMax + 1)]
    ];

    for (const [l, r] of candidatePairs) {
        const start = prefix - l;
        const target = next.slice(start, insertedEnd + r);
        if (target.length > 0 && countOccurrences(next, target) === 1) {
            return {
                action: 'replace',
                target,
                replacement: prev.slice(start, removedEnd + r),
                expectedCount: 1
            };
        }
    }

    // Stage 2: expand symmetrically outward only if the changed line(s) are duplicated elsewhere
    let leftCtx = Math.min(prefix, lineLeftMax + 16);
    let rightCtx = Math.min(suffix, lineRightMax + 16);

    while (true) {
        const start = prefix - leftCtx;
        const targetEnd = insertedEnd + rightCtx;
        const replEnd = removedEnd + rightCtx;
        const target = next.slice(start, targetEnd);
        const replacement = prev.slice(start, replEnd);

        if (target.length > 0 && countOccurrences(next, target) === 1) {
            return {
                action: 'replace',
                target,
                replacement,
                expectedCount: 1
            };
        }

        if (leftCtx >= prefix && rightCtx >= suffix) {
            // Whole `next` string is guaranteed to appear once in `next`.
            return {
                action: 'replace',
                target: next,
                replacement: prev,
                expectedCount: 1
            };
        }

        const step = Math.max(24, Math.max(leftCtx, rightCtx));
        leftCtx = Math.min(prefix, leftCtx + step);
        rightCtx = Math.min(suffix, rightCtx + step);
    }
}

// Build ordered per-step reverse edits for an array of applied edits.
// Replaying them in reverse order reverts each touched region independently,
// leaving unrelated sections edited by humans afterwards completely intact.
function buildReverseEditsForBatch(beforeContent, edits) {
    const list = Array.isArray(edits) ? edits : [];
    let current = String(beforeContent || '');
    const stepReverses = [];
    const sections = [];

    for (const edit of list) {
        const res = applyNoteEdit(current, edit);
        if (!res.ok) break;
        if (res.modified) {
            const rev = buildReverseEdit(current, res.content);
            if (rev) {
                stepReverses.push(res.section ? { ...rev, sectionSlug: res.section } : rev);
            }
            if (res.section && !sections.includes(res.section)) {
                sections.push(res.section);
            }
            current = res.content;
        }
    }

    stepReverses.reverse();
    return {
        reverseEdits: stepReverses,
        reverseEdit: stepReverses.length === 1 ? stepReverses[0] : (stepReverses[0] || null),
        sectionSlug: sections[0] || null,
        sections
    };
}

function summarizeEdits(edits, explicitSummary) {
    const clean = String(explicitSummary || '').trim();
    if (clean) return clean.slice(0, 240);
    const list = Array.isArray(edits) ? edits : [];
    if (list.length === 0) return 'Edit note';
    if (list.length === 1) {
        const op = list[0];
        const target = op.section ? ` (${op.section})` : '';
        return `${op.action || 'edit'}${target}`;
    }
    const actions = Array.from(new Set(list.map(item => item?.action).filter(Boolean)));
    return `batch(${list.length}): ${actions.join(', ')}`.slice(0, 240);
}

function createLedgerEntry({
    beforeContent,
    afterContent,
    edits = [],
    baseVersion,
    version,
    actor,
    summary = '',
    proposalId = null,
    revertedEntryId = null
}) {
    const editList = Array.isArray(edits) ? edits : (edits ? [edits] : []);
    const { reverseEdits, reverseEdit, sectionSlug, sections } = editList.length > 0
        ? buildReverseEditsForBatch(beforeContent, editList)
        : (() => {
            const single = buildReverseEdit(beforeContent, afterContent);
            return {
                reverseEdits: single ? [single] : [],
                reverseEdit: single,
                sectionSlug: null,
                sections: []
            };
        })();

    const op = editList.length === 1
        ? String(editList[0]?.action || 'edit')
        : (editList.length > 1 ? 'batch' : (revertedEntryId ? 'revert' : 'edit'));

    return {
        entryId: createLedgerEntryId(),
        version: Number(version) || 1,
        baseVersion: Number(baseVersion) || Math.max(1, (Number(version) || 1) - 1),
        actor: String(actor?.id || 'human'),
        actorLabel: String(actor?.label || 'Owner'),
        op,
        sectionSlug: sectionSlug || null,
        ...(Array.isArray(sections) && sections.length > 0 ? { sectionSlugs: sections } : {}),
        summary: summarizeEdits(editList, summary),
        reverseEdit,
        reverseEdits,
        ...(proposalId ? { proposalId } : {}),
        ...(revertedEntryId ? { revertedEntryId } : {}),
        createdAt: Date.now()
    };
}

// Apply a ledger entry's reverse edit(s) onto `currentContent`.
// Returns { ok: true, content } or { ok: false, code: 'REVERT_CONFLICT', error }.
function applyLedgerRevert(currentContent, entry) {
    if (!entry) {
        return { ok: false, code: 'LEDGER_ENTRY_NOT_FOUND', error: 'Ledger entry not found' };
    }
    if (entry.revertedAt) {
        return { ok: false, code: 'REVERT_CONFLICT', error: 'Ledger entry has already been reverted' };
    }

    const ops = Array.isArray(entry.reverseEdits) && entry.reverseEdits.length > 0
        ? entry.reverseEdits
        : (entry.reverseEdit ? [entry.reverseEdit] : []);

    if (ops.length === 0) {
        return { ok: false, code: 'REVERT_CONFLICT', error: 'Ledger entry has no reversible edit' };
    }

    let working = String(currentContent || '');
    for (const op of ops) {
        if (op.action === 'empty_restore') {
            if (working.length !== 0) {
                return {
                    ok: false,
                    code: 'REVERT_CONFLICT',
                    error: 'Revert conflicts with newer edits'
                };
            }
            working = String(op.replacement || '');
            continue;
        }
        const res = applyNoteEdit(working, op);
        if (!res.ok) {
            return {
                ok: false,
                code: 'REVERT_CONFLICT',
                error: 'Revert conflicts with newer edits'
            };
        }
        working = res.content;
    }

    return { ok: true, content: working };
}

// Append a new entry to the note's ring-buffered ledger (max 50 entries).
// Must be invoked while holding `storage.withNotepadWriteLock`.
async function appendNotepadLedgerEntry(storage, noteId, entry) {
    if (!entry) return null;
    const doc = await storage.readEditLedger('notepad', noteId);
    const entries = Array.isArray(doc.entries) ? [...doc.entries, entry] : [entry];
    const trimmed = entries.length > MAX_LEDGER_ENTRIES
        ? entries.slice(entries.length - MAX_LEDGER_ENTRIES)
        : entries;
    await storage.writeEditLedger('notepad', noteId, {
        schemaVersion: 1,
        entries: trimmed
    });
    return entry;
}

// Build an AI- and human-friendly provenance view combining recent edit ledger
// entries (newest first) with linked proposal citations and rejected proposals.
async function buildEditHistoryView(storage, noteId, { limit = 12 } = {}) {
    const safeLimit = Math.max(1, Math.min(MAX_LEDGER_ENTRIES, Number(limit) || 12));
    const [ledger, allProposals] = await Promise.all([
        typeof storage.readEditLedger === 'function' ? storage.readEditLedger('notepad', noteId) : Promise.resolve({ entries: [] }),
        typeof storage.listProposals === 'function'
            ? storage.listProposals({ targetType: 'notepad', targetId: noteId, limit: 30 })
            : Promise.resolve([])
    ]);

    const proposalById = new Map((Array.isArray(allProposals) ? allProposals : []).map(p => [p.id, p]));
    const rawEntries = Array.isArray(ledger?.entries) ? [...ledger.entries].reverse().slice(0, safeLimit) : [];
    const entries = rawEntries.map(entry => {
        const linked = entry.proposalId ? proposalById.get(entry.proposalId) : null;
        const snippet = String(entry.reverseEdit?.target || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        return {
            entryId: entry.entryId,
            version: entry.version,
            baseVersion: entry.baseVersion,
            actor: entry.actor,
            actorLabel: entry.actorLabel || entry.actor,
            op: entry.op,
            sectionSlug: entry.sectionSlug || null,
            ...(Array.isArray(entry.sectionSlugs) && entry.sectionSlugs.length ? { sectionSlugs: entry.sectionSlugs } : {}),
            summary: entry.summary || '',
            createdAt: entry.createdAt,
            revertedAt: entry.revertedAt || null,
            ...(entry.proposalId ? { proposalId: entry.proposalId } : {}),
            ...(linked?.editedByOwner ? { editedByOwner: true } : {}),
            ...(Array.isArray(linked?.citations) && linked.citations.length ? { citations: linked.citations } : {}),
            ...(snippet ? { excerpt: snippet } : {})
        };
    });

    const rejectedProposals = (Array.isArray(allProposals) ? allProposals : [])
        .filter(p => p.status === 'rejected')
        .slice(0, 5)
        .map(p => ({
            id: p.id,
            actorLabel: p.actorLabel || p.actor,
            summary: p.summary,
            rejectReason: p.rejectReason || null,
            resolvedAt: p.resolvedAt || p.createdAt
        }));

    const pendingProposals = (Array.isArray(allProposals) ? allProposals : [])
        .filter(p => p.status === 'pending')
        .slice(0, 10)
        .map(p => ({
            id: p.id,
            actorLabel: p.actorLabel || p.actor,
            summary: p.summary,
            baseVersion: p.baseVersion,
            createdAt: p.createdAt
        }));

    return {
        noteId,
        totalEntries: Array.isArray(ledger?.entries) ? ledger.entries.length : 0,
        entries,
        rejectedProposals,
        pendingProposals
    };
}

module.exports = {
    MAX_LEDGER_ENTRIES,
    buildReverseEdit,
    buildReverseEditsForBatch,
    createLedgerEntry,
    applyLedgerRevert,
    appendNotepadLedgerEntry,
    applyNoteEdits,
    buildEditHistoryView
};
