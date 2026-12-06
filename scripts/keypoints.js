/*
 * Sidecar Keypoint validation, 40-char context fingerprinting, and 3-step
 * self-healing location algorithm (anchored -> relocated -> fuzzy -> orphaned)
 * so Markdown articles remain 100% pure with zero inline annotation markers.
 */

const crypto = require('crypto');
const {
    buildOutline,
    lineStartOffsets,
    sectionBodyRange
} = require('./note-edits');

const KEYPOINT_ROLES = new Set(['decision', 'fact', 'todo', 'keypoint']);
const MAX_QUOTE_LENGTH = 1200;
const MAX_LABEL_LENGTH = 120;
const CONTEXT_WINDOW = 40;

function normalizeKeypointRole(role, fallback = 'keypoint') {
    const clean = String(role || '').trim().toLowerCase();
    return KEYPOINT_ROLES.has(clean) ? clean : fallback;
}

function createKeypointId() {
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(4).toString('hex');
    return `kp_${stamp}_${rand}`;
}

function offsetToLineNumber(source, offset) {
    let line = 0;
    const limit = Math.min(Math.max(0, offset), source.length);
    for (let i = 0; i < limit; i += 1) {
        if (source[i] === '\n') line += 1;
    }
    return line;
}

function sectionSlugForOffset(source, outline, offset) {
    if (!Array.isArray(outline) || outline.length === 0) return '';
    const line = offsetToLineNumber(source, offset);
    let current = '';
    for (const heading of outline) {
        if (heading.line <= line) current = heading.id;
        else break;
    }
    return current;
}

function findAllOccurrences(haystack, needle) {
    const indices = [];
    if (!needle) return indices;
    let pos = haystack.indexOf(needle);
    while (pos !== -1) {
        indices.push(pos);
        pos = haystack.indexOf(needle, pos + needle.length);
    }
    return indices;
}

function createKeypointRecord(content, noteId, noteVersion, input = {}, actor = null) {
    const source = String(content || '');
    const quote = String(input.quote || '').trim();
    if (!quote || quote.length > MAX_QUOTE_LENGTH) {
        const err = new Error(`Keypoint quote must be between 1 and ${MAX_QUOTE_LENGTH} characters`);
        err.statusCode = 400;
        err.code = 'INVALID_KEYPOINT_QUOTE';
        throw err;
    }

    const label = String(input.label || '').trim().slice(0, MAX_LABEL_LENGTH)
        || quote.split('\n')[0].slice(0, 60);
    const role = normalizeKeypointRole(input.role, 'keypoint');

    const outline = buildOutline(source);
    const requestedSlug = String(input.sectionSlug || '').trim();

    let matchOffset = -1;
    if (requestedSlug) {
        const idx = outline.findIndex(h => h.id === requestedSlug);
        if (idx >= 0) {
            const { bodyStart, bodyEnd } = sectionBodyRange(source, outline, idx);
            const headingOffsets = lineStartOffsets(source);
            const secStart = headingOffsets[outline[idx].line] ?? bodyStart;
            const localSlice = source.slice(secStart, bodyEnd);
            const localIdx = localSlice.indexOf(quote);
            if (localIdx !== -1) {
                matchOffset = secStart + localIdx;
            }
        }
    }

    if (matchOffset === -1) {
        const globalHits = findAllOccurrences(source, quote);
        if (globalHits.length === 0) {
            const err = new Error('Keypoint quote was not found in the current note content');
            err.statusCode = 400;
            err.code = 'KEYPOINT_QUOTE_NOT_FOUND';
            throw err;
        }
        matchOffset = globalHits[0];
    }

    const sectionSlug = sectionSlugForOffset(source, outline, matchOffset);
    const matchedSectionIdx = sectionSlug ? outline.findIndex(h => h.id === sectionSlug) : -1;
    let clampStart = 0;
    let clampEnd = source.length;
    if (matchedSectionIdx >= 0) {
        const { bodyStart, bodyEnd } = sectionBodyRange(source, outline, matchedSectionIdx);
        const offsets = lineStartOffsets(source);
        clampStart = offsets[outline[matchedSectionIdx].line] ?? bodyStart;
        clampEnd = bodyEnd;
    }
    const prefixContext = source.slice(Math.max(clampStart, matchOffset - CONTEXT_WINDOW), matchOffset);
    const suffixContext = source.slice(matchOffset + quote.length, Math.min(clampEnd, matchOffset + quote.length + CONTEXT_WINDOW));
    const lineHint = offsetToLineNumber(source, matchOffset);
    const now = Date.now();

    return {
        id: createKeypointId(),
        noteId: String(noteId || ''),
        label,
        role,
        quote,
        prefixContext,
        suffixContext,
        sectionSlug,
        lineHint,
        baseNoteVersion: Number(noteVersion) || 1,
        createdBy: actor?.id || 'human',
        createdAt: now,
        updatedAt: now
    };
}

/**
 * Three-step self-healing keypoint locator (pure function):
 * 1) Exact unique match inside original sectionSlug -> 'anchored'
 * 2) Exact unique match anywhere in document -> 'relocated' (tracks heading rename / move)
 * 3) Unique prefixContext + suffixContext bracket inside original section (span <= quote.length * 2) -> 'fuzzy'
 * 4) Fallback -> 'orphaned' (keeps original quote snapshot intact)
 */
function locateKeypoint(content, kp) {
    const source = String(content || '');
    const quote = String(kp?.quote || '');
    if (!quote) {
        return {
            anchorStatus: 'orphaned',
            sectionSlug: String(kp?.sectionSlug || ''),
            line: Number.isFinite(Number(kp?.lineHint)) ? Number(kp.lineHint) : null,
            text: ''
        };
    }

    const outline = buildOutline(source);
    const originalSlug = String(kp?.sectionSlug || '').trim();
    const originalIndex = originalSlug ? outline.findIndex(h => h.id === originalSlug) : -1;

    // Step 1: Original section exact unique match
    if (originalIndex >= 0) {
        const { bodyStart, bodyEnd } = sectionBodyRange(source, outline, originalIndex);
        const offsets = lineStartOffsets(source);
        const secStart = offsets[outline[originalIndex].line] ?? bodyStart;
        const sectionText = source.slice(secStart, bodyEnd);
        const hits = findAllOccurrences(sectionText, quote);
        if (hits.length === 1) {
            const absOffset = secStart + hits[0];
            return {
                anchorStatus: 'anchored',
                sectionSlug: originalSlug,
                line: offsetToLineNumber(source, absOffset),
                text: quote
            };
        }
    }

    // Step 2: Document-wide unique match (covers heading renames, section moves, or unheaded top content)
    const globalHits = findAllOccurrences(source, quote);
    if (globalHits.length === 1) {
        const absOffset = globalHits[0];
        const newSlug = sectionSlugForOffset(source, outline, absOffset);
        const sameSection = newSlug === originalSlug;
        return {
            anchorStatus: sameSection ? 'anchored' : 'relocated',
            sectionSlug: newSlug,
            line: offsetToLineNumber(source, absOffset),
            text: quote
        };
    }

    // Step 3: Prefix + suffix context clamp inside original section (or full doc when unheaded)
    const prefix = String(kp?.prefixContext || '');
    const suffix = String(kp?.suffixContext || '');
    if (prefix.trim().length > 0 && suffix.trim().length > 0) {
        let searchBaseOffset = 0;
        let searchText = source;
        if (originalIndex >= 0) {
            const { bodyStart, bodyEnd } = sectionBodyRange(source, outline, originalIndex);
            const offsets = lineStartOffsets(source);
            searchBaseOffset = offsets[outline[originalIndex].line] ?? bodyStart;
            searchText = source.slice(searchBaseOffset, bodyEnd);
        }

        const prefixHits = findAllOccurrences(searchText, prefix);
        const suffixHits = findAllOccurrences(searchText, suffix);
        const maxSpan = Math.max(quote.length * 2, 20);
        const candidates = [];

        for (const pIdx of prefixHits) {
            const start = pIdx + prefix.length;
            for (const sIdx of suffixHits) {
                if (sIdx < start) continue;
                const spanLen = sIdx - start;
                if (spanLen > 0 && spanLen <= maxSpan) {
                    candidates.push({ start, end: sIdx });
                }
            }
        }

        if (candidates.length === 1) {
            const cand = candidates[0];
            const absOffset = searchBaseOffset + cand.start;
            return {
                anchorStatus: 'fuzzy',
                sectionSlug: sectionSlugForOffset(source, outline, absOffset),
                line: offsetToLineNumber(source, absOffset),
                currentText: searchText.slice(cand.start, cand.end),
                originalQuote: quote,
                text: searchText.slice(cand.start, cand.end)
            };
        }
    }

    // Step 4: Orphaned fallback (never drops original snapshot)
    return {
        anchorStatus: 'orphaned',
        sectionSlug: originalSlug,
        line: Number.isFinite(Number(kp?.lineHint)) ? Number(kp.lineHint) : null,
        text: quote,
        originalQuote: quote
    };
}

function summarizeKeypoints(keypoints = []) {
    return (Array.isArray(keypoints) ? keypoints : []).map(kp => ({
        id: kp.id,
        label: kp.label,
        role: kp.role,
        sectionSlug: kp.sectionSlug || ''
    }));
}

module.exports = {
    KEYPOINT_ROLES,
    MAX_QUOTE_LENGTH,
    CONTEXT_WINDOW,
    normalizeKeypointRole,
    createKeypointId,
    createKeypointRecord,
    locateKeypoint,
    summarizeKeypoints
};
