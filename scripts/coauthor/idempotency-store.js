/*
 * In-memory 24-hour TTL / 2000-entry LRU idempotency cache for write routes
 * and MCP tool calls. Prevents duplicate appends or edits on agent retries.
 */

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 2000;

function extractIdempotencyKey(req) {
    if (!req) return '';
    const headerVal = req.headers?.['idempotency-key'] || req.headers?.['x-idempotency-key'];
    const bodyVal = req.body?.idempotencyKey || req.body?.mutationId;
    const raw = typeof headerVal === 'string' && headerVal.trim()
        ? headerVal
        : (typeof bodyVal === 'string' ? bodyVal : '');
    return raw.trim().slice(0, 128);
}

function createIdempotencyStore({ ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now() } = {}) {
    const entries = new Map();

    function pruneExpired(currentNow) {
        for (const [key, record] of entries.entries()) {
            if (record.expiresAt <= currentNow) {
                entries.delete(key);
            }
        }
    }

    function buildKey({ actorId = 'human', method = 'POST', scope = '', key = '' } = {}) {
        const cleanKey = String(key || '').trim();
        if (!cleanKey) return '';
        return `${String(actorId || 'human')}:${String(method || 'POST').toUpperCase()}:${String(scope || '')}:${cleanKey}`;
    }

    function get(cacheKey) {
        if (!cacheKey) return null;
        const record = entries.get(cacheKey);
        if (!record) return null;
        const currentNow = now();
        if (record.expiresAt <= currentNow) {
            entries.delete(cacheKey);
            return null;
        }
        // Refresh LRU position
        entries.delete(cacheKey);
        entries.set(cacheKey, record);
        return record.value;
    }

    function set(cacheKey, value) {
        if (!cacheKey) return;
        const currentNow = now();
        if (entries.size >= maxEntries) {
            pruneExpired(currentNow);
        }
        while (entries.size >= maxEntries) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            entries.delete(oldestKey);
        }
        entries.delete(cacheKey);
        entries.set(cacheKey, {
            value,
            expiresAt: currentNow + ttlMs
        });
    }

    function size() {
        return entries.size;
    }

    function clear() {
        entries.clear();
    }

    return {
        buildKey,
        extractKey: extractIdempotencyKey,
        get,
        set,
        size,
        clear
    };
}

module.exports = {
    DEFAULT_TTL_MS,
    DEFAULT_MAX_ENTRIES,
    extractIdempotencyKey,
    createIdempotencyStore
};
