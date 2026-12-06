'use strict';

/*
 * Canvas search provider for DumbPad's global search registry.
 * Projects canvas text nodes/labels with per-(id@version) in-memory caching
 * so repeated searches avoid reparsing unchanged Excalidraw scene files.
 */

const {
    documentMatches,
    findLineOccurrences,
    sortOccurrences,
    buildSnippet,
    rankSearchResults
} = require('../matcher.js');
const { projectCanvasToTopology } = require('../../../scripts/canvas-projection');

const MAX_RESULTS = 20;
const MAX_OCCURRENCES = 20;

function createCanvasSearchProvider({ storage }) {
    const projectionCache = new Map();

    async function getSearchableText(canvas) {
        const cacheKey = `${canvas.id}@${canvas.version || 1}`;
        if (projectionCache.has(cacheKey)) {
            return projectionCache.get(cacheKey);
        }
        const scene = await storage.readCanvasScene(canvas.id);
        const topo = projectCanvasToTopology(scene);
        const searchable = topo.searchableText || '';
        // Evict stale versions of the same canvas id
        const prefix = `${canvas.id}@`;
        for (const key of projectionCache.keys()) {
            if (key.startsWith(prefix)) projectionCache.delete(key);
        }
        projectionCache.set(cacheKey, searchable);
        return searchable;
    }

    return {
        type: 'canvas',
        scope: 'canvases',
        async search(keywords, options = {}) {
            const includeArchived = Boolean(options?.includeArchived);
            const meta = await storage.readCanvasesMeta();
            const canvases = Array.isArray(meta?.canvases) ? meta.canvases : [];
            const results = [];

            for (const canvas of canvases) {
                if (!canvas || !canvas.id) continue;
                if (!includeArchived && canvas.status === 'archived') continue;
                const title = String(canvas.name || '未命名画布');
                const content = await getSearchableText(canvas);
                const doc = {
                    id: canvas.id,
                    type: 'canvas',
                    title,
                    content,
                    tags: Array.isArray(canvas.tags) ? canvas.tags : []
                };
                if (!documentMatches(doc, keywords)) continue;

                const titleMatch = keywords.some(keyword => title.toLowerCase().includes(keyword));
                const found = findLineOccurrences(
                    content.split('\n').filter(Boolean).map(text => ({ text })),
                    keywords,
                    { limit: MAX_OCCURRENCES }
                );
                const { snippet, snippetStart, snippetPrefixLength } = buildSnippet(content || title, keywords);

                results.push({
                    id: canvas.id,
                    type: 'canvas',
                    title,
                    name: title,
                    canvasType: canvas.type || 'freeform',
                    snippet,
                    snippetStart,
                    snippetPrefixLength,
                    matchType: titleMatch ? 'title' : 'content',
                    matches: [],
                    matchCount: (titleMatch ? 1 : 0) + found.totalMatches,
                    coLineCount: found.coLineCount,
                    occurrencesTruncated: found.truncated,
                    occurrences: sortOccurrences(found.occurrences),
                    updatedAt: Number(canvas.updatedAt || canvas.createdAt || 0)
                });
            }

            return rankSearchResults(results, MAX_RESULTS);
        }
    };
}

module.exports = { createCanvasSearchProvider, MAX_RESULTS, MAX_OCCURRENCES };
