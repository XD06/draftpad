'use strict';

// Notepad (article) search provider for the global search registry.
//
// Reads from the in-memory search corpus cached by server/indexing.js (same
// lifecycle as the legacy Fuse index: rebuilt on a debounce after writes).
// Produces one result per matching article with per-line occurrences plus a
// fence-aware section label for each hit, so the UI can expand the currently
// open article into individually clickable match entries.

const {
    documentMatches,
    findLineOccurrences,
    sortOccurrences,
    buildSnippet,
    createSectionDetailMapper,
    rankSearchResults
} = require('../matcher.js');

const MAX_RESULTS = 30;
const MAX_OCCURRENCES = 50;

function createNotepadSearchProvider({ getCorpus, storage = null }) {
    return {
        type: 'notepad',
        scope: 'notepads',
        async search(keywords, options = {}) {
            const includeArchived = Boolean(options?.includeArchived);
            const [corpus, meta] = await Promise.all([
                getCorpus(),
                (!includeArchived && storage && typeof storage.readNotepadsMeta === 'function')
                    ? storage.readNotepadsMeta().catch(() => null)
                    : Promise.resolve(null)
            ]);
            const liveStatusById = meta && Array.isArray(meta.notepads)
                ? new Map(meta.notepads.map(n => [n.id, n.status || 'active']))
                : null;
            const results = [];
            for (const doc of Array.isArray(corpus) ? corpus : []) {
                if (doc?.type !== 'notepad') continue;
                if (!includeArchived) {
                    const effectiveStatus = liveStatusById && liveStatusById.has(doc.id)
                        ? liveStatusById.get(doc.id)
                        : (doc.status || 'active');
                    if (effectiveStatus === 'archived') continue;
                }
                if (!documentMatches(doc, keywords)) continue;

                const title = String(doc.title || '');
                const content = String(doc.content || '');
                const titleMatch = keywords.some(keyword => title.toLowerCase().includes(keyword));
                const sectionDetailFor = createSectionDetailMapper(content);
                const sectionFor = (line) => sectionDetailFor(line)?.text || null;
                const sectionSlugFor = (line) => sectionDetailFor(line)?.id || null;
                const found = findLineOccurrences(
                    content.split('\n').map(text => ({ text })),
                    keywords,
                    { limit: MAX_OCCURRENCES, sectionFor, sectionSlugFor }
                );
                const sortedOccurrences = sortOccurrences(found.occurrences);
                const topOccurrence = sortedOccurrences[0] || null;
                const { snippet, snippetStart, snippetPrefixLength } = buildSnippet(content, keywords);

                results.push({
                    id: doc.id,
                    type: 'notepad',
                    title,
                    name: title,
                    snippet,
                    snippetStart,
                    snippetPrefixLength,
                    section: topOccurrence?.section || null,
                    sectionSlug: topOccurrence?.sectionSlug || null,
                    matchType: titleMatch ? 'title' : 'content',
                    matches: [],
                    matchCount: (titleMatch ? 1 : 0) + found.totalMatches,
                    coLineCount: found.coLineCount,
                    occurrencesTruncated: found.truncated,
                    occurrences: sortedOccurrences,
                    updatedAt: Number(doc.updatedAt || 0)
                });
            }
            return rankSearchResults(results, MAX_RESULTS);
        }
    };
}

module.exports = { createNotepadSearchProvider, MAX_RESULTS, MAX_OCCURRENCES };
