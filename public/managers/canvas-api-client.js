/*
 * Frontend HTTP client for DumbPad Excalidraw canvases (/api/canvases/*).
 * Keeps fetch headers, error parsing, optimistic 409 conflict surfacing, and
 * preview URL cache-busting isolated from UI and workspace routing logic.
 */

function parseJsonSafe(response) {
    return response.json().catch(() => null);
}

export function buildCanvasPreviewUrl(canvasId, cacheBust = 0) {
    const encodedId = encodeURIComponent(String(canvasId || ''));
    const stamp = Number(cacheBust) || 0;
    return stamp > 0
        ? `/api/canvases/${encodedId}/preview?v=${stamp}`
        : `/api/canvases/${encodedId}/preview`;
}

export async function listCanvases(params = {}) {
    const query = new URLSearchParams();
    if (params.kind) query.set('kind', String(params.kind));
    if (params.project) query.set('project', String(params.project));
    if (params.status) query.set('status', String(params.status));
    if (params.includeArchived) query.set('includeArchived', '1');
    const qs = query.toString();

    let res = null;
    if (!qs && typeof window !== 'undefined' && window.__dumbpadBootFetches?.canvases) {
        const bootPromise = window.__dumbpadBootFetches.canvases;
        delete window.__dumbpadBootFetches.canvases;
        res = await bootPromise;
    }
    if (!res) {
        res = await fetch(`/api/canvases${qs ? `?${qs}` : ''}`, {
            cache: 'no-store',
            credentials: 'same-origin'
        });
    }
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to list canvases (${res.status})`);
        err.status = res.status;
        throw err;
    }
    return Array.isArray(data?.canvases) ? data.canvases : [];
}

export async function createCanvas(payload = {}) {
    const res = await fetch('/api/canvases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to create canvas (${res.status})`);
        err.status = res.status;
        err.code = data?.code;
        throw err;
    }
    return data;
}

export async function getCanvas(canvasId) {
    const targetId = String(canvasId || '');
    let res = null;
    const bootEntry = typeof window !== 'undefined' ? window.__dumbpadBootFetches?.initialCanvas : null;
    if (bootEntry && bootEntry.id === targetId && bootEntry.promise) {
        delete window.__dumbpadBootFetches.initialCanvas;
        res = await bootEntry.promise;
    }
    if (!res) {
        res = await fetch(`/api/canvases/${encodeURIComponent(targetId)}`, {
            cache: 'no-store',
            credentials: 'same-origin'
        });
    }
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to load canvas (${res.status})`);
        err.status = res.status;
        err.code = data?.code;
        throw err;
    }
    return data;
}

export async function saveCanvas(canvasId, payload, { keepalive = false } = {}) {
    const body = JSON.stringify(payload);
    // Browser fetch keepalive has a strict 64KB cap; only enable it for compact
    // payloads so pagehide saves finish without tripping browser TypeError.
    const useKeepalive = Boolean(keepalive) && body.length < 58 * 1024;
    const res = await fetch(`/api/canvases/${encodeURIComponent(String(canvasId || ''))}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        ...(useKeepalive ? { keepalive: true } : {}),
        body
    });
    const data = await parseJsonSafe(res);
    return {
        ok: res.ok,
        status: res.status,
        data
    };
}

export async function patchCanvas(canvasId, payload) {
    const res = await fetch(`/api/canvases/${encodeURIComponent(String(canvasId || ''))}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to update canvas (${res.status})`);
        err.status = res.status;
        err.code = data?.code;
        throw err;
    }
    return data;
}

export async function deleteCanvas(canvasId) {
    const res = await fetch(`/api/canvases/${encodeURIComponent(String(canvasId || ''))}`, {
        method: 'DELETE'
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to delete canvas (${res.status})`);
        err.status = res.status;
        throw err;
    }
    return data;
}

export async function restoreCanvasFromTrash(trashId) {
    const res = await fetch(`/api/trash/${encodeURIComponent(String(trashId || ''))}/restore`, {
        method: 'POST'
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
        const err = new Error(data?.error || `Failed to restore canvas (${res.status})`);
        err.status = res.status;
        throw err;
    }
    return data;
}
