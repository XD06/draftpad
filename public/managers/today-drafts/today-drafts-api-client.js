export class InstantDraftsApiError extends Error {
    constructor(message, { status = 0, body = null } = {}) {
        super(message);
        this.name = 'InstantDraftsApiError';
        this.status = status;
        this.body = body;
    }
}

export default class InstantDraftsApiClient {
    constructor({ baseUrl = '/api/instant-drafts', fetchImpl } = {}) {
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.isDefaultFetch = typeof fetchImpl !== 'function';
        this.fetchImpl = this.isDefaultFetch ? window.fetch.bind(window) : fetchImpl;
    }

    draftUrl(id) {
        return `${this.baseUrl}/${encodeURIComponent(id)}`;
    }

    async request(url, options = {}) {
        let response = null;
        if (this.isDefaultFetch && (!options.method || options.method === 'GET') && url === '/api/instant-drafts') {
            const early = globalThis.__dumbpadBootFetches?.todayDrafts;
            if (early) {
                delete globalThis.__dumbpadBootFetches.todayDrafts;
                const pre = await early;
                if (pre && pre.status === 401) {
                    const redirect = encodeURIComponent(window.location.pathname + window.location.search + window.location.hash);
                    window.location.href = '/login?redirect=' + redirect;
                    throw new InstantDraftsApiError('HTTP 401', { status: 401, body: null });
                }
                if (pre) response = pre;
            }
        }
        if (!response) {
            response = await this.fetchImpl(url, {
                ...options,
                headers: {
                    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                    ...(options.headers || {})
                }
            });
        }
        const contentType = response.headers.get('content-type') || '';
        const body = contentType.includes('application/json') ? await response.json() : null;
        if (!response.ok) {
            throw new InstantDraftsApiError(body?.error || `HTTP ${response.status}`, { status: response.status, body });
        }
        return body;
    }

    list() {
        return this.request(this.baseUrl);
    }

    listArchive({ day = '', from = '', to = '', limit = 200 } = {}) {
        const params = new URLSearchParams();
        if (day) params.set('day', String(day));
        if (from) params.set('from', String(from));
        if (to) params.set('to', String(to));
        if (Number.isSafeInteger(Number(limit)) && Number(limit) > 0) {
            params.set('limit', String(limit));
        }
        const qs = params.toString();
        return this.request(`${this.baseUrl}/archive${qs ? `?${qs}` : ''}`);
    }

    get(id) {
        return this.request(this.draftUrl(id));
    }

    put(id, { text, completed, baseVersion, day, createdAt } = {}) {
        const body = { text, completed };
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) body.day = String(day);
        if (Number.isSafeInteger(Number(createdAt)) && Number(createdAt) > 0) {
            body.createdAt = Number(createdAt);
        }
        if (Number.isSafeInteger(Number(baseVersion)) && Number(baseVersion) > 0) {
            body.baseVersion = Number(baseVersion);
        }
        return this.request(this.draftUrl(id), { method: 'PUT', body: JSON.stringify(body) });
    }

    delete(id, baseVersion) {
        return this.request(this.draftUrl(id), {
            method: 'DELETE',
            body: JSON.stringify({ baseVersion: Number(baseVersion) })
        });
    }
}
