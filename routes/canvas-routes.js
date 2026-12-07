/*
 * Express HTTP route handlers for Excalidraw canvases: metadata CRUD,
 * scene optimistic concurrency (409), WebP previews, topology projection,
 * and soft-delete to Trash with lightweight WebSocket broadcasts.
 */

const {
    MAX_CANVAS_PREVIEW_BYTES,
    normalizeCanvasKind,
    normalizeCanvasStatus,
    normalizeStringList,
    createCanvasId,
    sanitizeCanvasScene,
    buildStarterCanvasScene,
    projectCanvasToTopology,
    buildPlaceholderPreviewSvg
} = require('../scripts/canvas-projection');
const { resolveNewItemStatus } = require('../scripts/coauthor/metadata-org');
const { externalizeCanvasSceneFiles } = require('../scripts/canvas-asset-externalizer');

const MUTATION_CACHE_LIMIT = 256;

function sortCanvases(list) {
    return [...list].sort((left, right) => {
        const leftPinned = left?.pinned === true ? 1 : 0;
        const rightPinned = right?.pinned === true ? 1 : 0;
        if (leftPinned !== rightPinned) return rightPinned - leftPinned;
        if (leftPinned === 1) {
            const pinDiff = (Number(right?.pinnedAt) || 0) - (Number(left?.pinnedAt) || 0);
            if (pinDiff !== 0) return pinDiff;
        }
        const updDiff = (Number(right?.updatedAt) || 0) - (Number(left?.updatedAt) || 0);
        if (updDiff !== 0) return updDiff;
        return String(left?.id || '').localeCompare(String(right?.id || ''));
    });
}

function uniqueCanvasName(desiredName, existingCanvases, excludeId = '') {
    const base = String(desiredName || '').trim().slice(0, 120) || '未命名画布';
    const taken = new Set(
        (Array.isArray(existingCanvases) ? existingCanvases : [])
            .filter(item => item && item.id !== excludeId)
            .map(item => String(item.name || '').trim().toLowerCase())
    );
    if (!taken.has(base.toLowerCase())) return base;
    let index = 1;
    let candidate = `${base} ${index}`;
    while (taken.has(candidate.toLowerCase())) {
        index += 1;
        candidate = `${base} ${index}`;
    }
    return candidate;
}

function decodePreviewWebpBase64(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const cleaned = trimmed.replace(/^data:image\/webp;base64,/i, '');
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(cleaned)) {
        const err = new Error('Invalid previewWebpBase64 encoding');
        err.statusCode = 400;
        err.code = 'INVALID_CANVAS_PREVIEW';
        throw err;
    }
    const buffer = Buffer.from(cleaned, 'base64');
    if (buffer.length === 0) return null;
    if (buffer.length > MAX_CANVAS_PREVIEW_BYTES) {
        const err = new Error(`Canvas preview exceeds ${Math.round(MAX_CANVAS_PREVIEW_BYTES / 1024)}KB limit`);
        err.statusCode = 413;
        err.code = 'CANVAS_PREVIEW_TOO_LARGE';
        throw err;
    }
    return buffer;
}

function registerCanvasRoutes(app, context) {
    const {
        storage,
        broadcastWebSocketMessage
    } = context;

    const mutationCache = new Map();

    function rememberMutation(key, payload) {
        if (!key) return;
        if (mutationCache.size >= MUTATION_CACHE_LIMIT) {
            const oldestKey = mutationCache.keys().next().value;
            if (oldestKey !== undefined) mutationCache.delete(oldestKey);
        }
        mutationCache.set(key, payload);
    }

    function broadcast(payload) {
        if (typeof broadcastWebSocketMessage === 'function') {
            broadcastWebSocketMessage(payload);
        }
    }

    app.get('/api/canvases', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const meta = await storage.readCanvasesMeta();
            let list = Array.isArray(meta.canvases) ? meta.canvases : [];

            const kindFilter = String(req.query.kind || req.query.type || '').trim().toLowerCase();
            if (kindFilter) {
                list = list.filter(item => String(item.type || '').toLowerCase() === kindFilter);
            }

            const projectFilter = String(req.query.project || '').trim().toLowerCase();
            if (projectFilter) {
                list = list.filter(item => Array.isArray(item.projects) && item.projects.some(p => p.toLowerCase() === projectFilter));
            }

            const includeArchived = req.query.includeArchived === 'true' || req.query.includeArchived === '1';
            const statusFilter = String(req.query.status || '').trim().toLowerCase();
            if (statusFilter) {
                list = list.filter(item => String(item.status || 'active').toLowerCase() === statusFilter);
            } else if (!includeArchived) {
                list = list.filter(item => String(item.status || 'active').toLowerCase() !== 'archived');
            }

            res.json({ canvases: sortCanvases(list) });
        } catch (err) {
            console.error('Error listing canvases:', err);
            res.status(500).json({ error: 'Error listing canvases' });
        }
    });

    app.post('/api/canvases', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const template = String(body.template || 'blank').trim().toLowerCase();
            const inferredKind = template === 'flowchart' || template === 'mindmap' ? template : 'freeform';
            const kind = normalizeCanvasKind(body.type || body.kind, inferredKind);
            const projects = normalizeStringList(body.projects);
            const tags = normalizeStringList(body.tags);

            const created = await storage.withCanvasWriteLock(async () => {
                const meta = await storage.readCanvasesMeta();
                const defaultName = template === 'flowchart'
                    ? '流程图'
                    : (template === 'mindmap' ? '思维导图' : `画布 ${meta.canvases.length + 1}`);
                const desiredName = String(body.name || '').trim() || defaultName;
                const name = uniqueCanvasName(desiredName, meta.canvases);

                const rawScene = body.scene
                    ? body.scene
                    : buildStarterCanvasScene(template, name);
                const { scene: externalizedScene } = await externalizeCanvasSceneFiles(rawScene, storage);
                const { scene } = sanitizeCanvasScene(externalizedScene);
                const activeCount = scene.elements.filter(el => el && !el.isDeleted).length;

                const now = Date.now();
                const canvas = {
                    id: createCanvasId(),
                    name,
                    type: kind,
                    status: resolveNewItemStatus({ status: body.status, projects, type: kind }),
                    projects,
                    tags,
                    pinned: false,
                    pinnedAt: 0,
                    elementCount: activeCount,
                    previewUpdatedAt: 0,
                    version: 1,
                    createdAt: now,
                    updatedAt: now
                };

                meta.canvases.push(canvas);
                await storage.saveCanvasesMeta(meta);
                await storage.writeCanvasScene(canvas.id, scene);

                if (typeof body.previewWebpBase64 === 'string' && body.previewWebpBase64.trim()) {
                    const previewBuffer = decodePreviewWebpBase64(body.previewWebpBase64);
                    if (previewBuffer) {
                        await storage.writeCanvasPreview(canvas.id, previewBuffer);
                        canvas.previewUpdatedAt = now;
                        await storage.saveCanvasesMeta(meta);
                    }
                }

                return { canvas, scene };
            });

            broadcast({
                type: 'canvas_change',
                action: 'create',
                canvasId: created.canvas.id,
                canvasName: created.canvas.name,
                canvas: created.canvas
            });

            res.status(201).json({
                canvas: created.canvas,
                scene: created.scene,
                version: created.canvas.version
            });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'CANVAS_ERROR' });
            }
            console.error('Error creating canvas:', err);
            res.status(500).json({ error: 'Error creating canvas' });
        }
    });

    app.get('/api/canvases/:id', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const id = String(req.params.id || '').trim();
            const meta = await storage.readCanvasesMeta();
            const canvas = meta.canvases.find(item => item.id === id);
            if (!canvas) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }
            const scene = await storage.readCanvasScene(id) || buildStarterCanvasScene('blank', canvas.name);
            res.json({ canvas, scene, version: canvas.version });
        } catch (err) {
            console.error('Error reading canvas:', err);
            res.status(500).json({ error: 'Error reading canvas' });
        }
    });

    app.get('/api/canvases/:id/projection', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const id = String(req.params.id || '').trim();
            const meta = await storage.readCanvasesMeta();
            const canvas = meta.canvases.find(item => item.id === id);
            if (!canvas) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }
            const scene = await storage.readCanvasScene(id) || buildStarterCanvasScene('blank', canvas.name);
            const topology = projectCanvasToTopology(scene);
            res.json({
                id: canvas.id,
                name: canvas.name,
                type: canvas.type,
                version: canvas.version,
                updatedAt: canvas.updatedAt,
                ...topology
            });
        } catch (err) {
            console.error('Error projecting canvas:', err);
            res.status(500).json({ error: 'Error projecting canvas' });
        }
    });

    app.get('/api/canvases/:id/preview', async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            const meta = await storage.readCanvasesMeta();
            const canvas = meta.canvases.find(item => item.id === id);
            if (!canvas) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }

            const previewBuffer = await storage.readCanvasPreview(id);
            if (previewBuffer && previewBuffer.length > 0) {
                const etag = `W/"canvas-${canvas.id}-${canvas.previewUpdatedAt || canvas.version}-${previewBuffer.length}"`;
                if (req.headers['if-none-match'] === etag) {
                    res.set('ETag', etag);
                    res.set('Cache-Control', 'private, no-cache');
                    return res.status(304).end();
                }
                res.set('Content-Type', 'image/webp');
                res.set('ETag', etag);
                res.set('Cache-Control', 'private, no-cache');
                return res.send(previewBuffer);
            }

            const svg = buildPlaceholderPreviewSvg(canvas.name);
            const svgEtag = `W/"canvas-svg-${canvas.id}-${canvas.version}"`;
            if (req.headers['if-none-match'] === svgEtag) {
                res.set('ETag', svgEtag);
                res.set('Cache-Control', 'private, no-cache');
                return res.status(304).end();
            }
            res.set('Content-Type', 'image/svg+xml; charset=utf-8');
            res.set('ETag', svgEtag);
            res.set('Cache-Control', 'private, no-cache');
            return res.send(svg);
        } catch (err) {
            console.error('Error serving canvas preview:', err);
            res.status(500).json({ error: 'Error serving canvas preview' });
        }
    });

    app.put('/api/canvases/:id', async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const mutationId = typeof body.mutationId === 'string' && body.mutationId.trim()
                ? body.mutationId.trim().slice(0, 96)
                : '';
            const cacheKey = mutationId ? `${id}:${mutationId}` : '';

            if (cacheKey && mutationCache.has(cacheKey)) {
                return res.json(mutationCache.get(cacheKey));
            }

            if (body.baseVersion === undefined || body.baseVersion === null || !Number.isInteger(Number(body.baseVersion))) {
                return res.status(400).json({ error: 'baseVersion integer is required', code: 'BASE_VERSION_REQUIRED' });
            }
            const baseVersion = Number(body.baseVersion);

            const previewBuffer = typeof body.previewWebpBase64 === 'string' && body.previewWebpBase64.trim()
                ? decodePreviewWebpBase64(body.previewWebpBase64)
                : null;

            const result = await storage.withCanvasWriteLock(async () => {
                if (cacheKey && mutationCache.has(cacheKey)) {
                    return { cached: mutationCache.get(cacheKey) };
                }

                const meta = await storage.readCanvasesMeta();
                const index = meta.canvases.findIndex(item => item.id === id);
                if (index === -1) {
                    return { notFound: true };
                }

                const existing = meta.canvases[index];
                const existingScene = await storage.readCanvasScene(id) || buildStarterCanvasScene('blank', existing.name);

                if (existing.version !== baseVersion) {
                    return {
                        conflict: true,
                        currentVersion: existing.version,
                        canvas: existing,
                        scene: existingScene
                    };
                }

                const existingFileIds = new Set(
                    existingScene && existingScene.files && typeof existingScene.files === 'object'
                        ? Object.keys(existingScene.files)
                        : []
                );
                const { scene: externalizedScene } = await externalizeCanvasSceneFiles(body.scene, storage);
                const { scene } = sanitizeCanvasScene(externalizedScene, {
                    allowOversizedExistingFileIds: existingFileIds
                });

                const now = Date.now();
                const nextName = typeof body.name === 'string' && body.name.trim()
                    ? uniqueCanvasName(body.name.trim(), meta.canvases, id)
                    : existing.name;
                const activeCount = scene.elements.filter(el => el && !el.isDeleted).length;

                const updated = {
                    ...existing,
                    name: nextName,
                    elementCount: activeCount,
                    version: existing.version + 1,
                    updatedAt: now,
                    previewUpdatedAt: previewBuffer ? now : (existing.previewUpdatedAt || 0)
                };

                await storage.writeCanvasScene(id, scene);
                if (previewBuffer) {
                    await storage.writeCanvasPreview(id, previewBuffer);
                }
                meta.canvases[index] = updated;
                await storage.saveCanvasesMeta(meta);

                const externalizedFiles = {};
                if (scene.files && typeof scene.files === 'object') {
                    for (const [fId, entry] of Object.entries(scene.files)) {
                        if (entry && entry.assetId && entry.url) {
                            externalizedFiles[fId] = { assetId: entry.assetId, url: entry.url };
                        }
                    }
                }

                const responsePayload = {
                    canvas: updated,
                    version: updated.version,
                    updatedAt: updated.updatedAt,
                    previewUpdatedAt: updated.previewUpdatedAt,
                    ...(Object.keys(externalizedFiles).length > 0 ? { externalizedFiles } : {})
                };
                if (cacheKey) rememberMutation(cacheKey, responsePayload);
                return { responsePayload };
            });

            if (result.cached) return res.json(result.cached);
            if (result.notFound) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }
            if (result.conflict) {
                return res.status(409).json({
                    error: 'Canvas version conflict',
                    code: 'VERSION_CONFLICT',
                    currentVersion: result.currentVersion,
                    canvas: result.canvas,
                    scene: result.scene
                });
            }

            const { canvas } = result.responsePayload;
            broadcast({
                type: 'canvas_update',
                canvasId: canvas.id,
                version: canvas.version,
                updatedAt: canvas.updatedAt,
                previewUpdatedAt: canvas.previewUpdatedAt,
                elementCount: canvas.elementCount,
                name: canvas.name,
                mutationId: mutationId || null
            });

            res.json(result.responsePayload);
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'CANVAS_ERROR' });
            }
            console.error('Error saving canvas:', err);
            res.status(500).json({ error: 'Error saving canvas' });
        }
    });

    app.patch('/api/canvases/:id', async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            const body = req.body && typeof req.body === 'object' ? req.body : {};

            const result = await storage.withCanvasWriteLock(async () => {
                const meta = await storage.readCanvasesMeta();
                const index = meta.canvases.findIndex(item => item.id === id);
                if (index === -1) return { notFound: true };

                const existing = meta.canvases[index];
                if (body.baseVersion !== undefined && Number(body.baseVersion) !== existing.version) {
                    return {
                        conflict: true,
                        currentVersion: existing.version,
                        canvas: existing
                    };
                }

                const now = Date.now();
                const next = { ...existing };

                if (typeof body.name === 'string' && body.name.trim()) {
                    next.name = uniqueCanvasName(body.name.trim(), meta.canvases, id);
                }
                if (body.pinned !== undefined) {
                    next.pinned = body.pinned === true;
                    next.pinnedAt = next.pinned ? now : 0;
                }
                if (body.type !== undefined || body.kind !== undefined) {
                    next.type = normalizeCanvasKind(body.type !== undefined ? body.type : body.kind, existing.type);
                }
                if (body.status !== undefined) {
                    next.status = normalizeCanvasStatus(body.status, existing.status);
                }
                if (body.projects !== undefined) {
                    next.projects = normalizeStringList(body.projects);
                }
                if (body.tags !== undefined) {
                    next.tags = normalizeStringList(body.tags);
                }

                next.version = existing.version + 1;
                next.updatedAt = now;
                meta.canvases[index] = next;
                await storage.saveCanvasesMeta(meta);
                return { canvas: next };
            });

            if (result.notFound) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }
            if (result.conflict) {
                return res.status(409).json({
                    error: 'Canvas version conflict',
                    code: 'VERSION_CONFLICT',
                    currentVersion: result.currentVersion,
                    canvas: result.canvas
                });
            }

            broadcast({
                type: 'canvas_change',
                action: 'update',
                canvasId: result.canvas.id,
                canvasName: result.canvas.name,
                canvas: result.canvas
            });

            res.json({ canvas: result.canvas, version: result.canvas.version });
        } catch (err) {
            console.error('Error patching canvas:', err);
            res.status(500).json({ error: 'Error updating canvas metadata' });
        }
    });

    app.delete('/api/canvases/:id', async (req, res) => {
        try {
            const id = String(req.params.id || '').trim();
            const result = await storage.withCanvasWriteLock(async () => {
                const meta = await storage.readCanvasesMeta();
                const index = meta.canvases.findIndex(item => item.id === id);
                if (index === -1) return { notFound: true };

                const target = meta.canvases[index];
                const trashItem = await storage.moveCanvasToTrash(target);
                meta.canvases.splice(index, 1);
                await storage.saveCanvasesMeta(meta);
                await storage.deleteCanvasScene(target.id);
                await storage.deleteCanvasPreview(target.id);
                return { target, trashItem };
            });

            if (result.notFound) {
                return res.status(404).json({ error: 'Canvas not found', code: 'CANVAS_NOT_FOUND' });
            }

            broadcast({
                type: 'canvas_change',
                action: 'delete',
                canvasId: result.target.id,
                canvasName: result.target.name
            });

            res.json({
                success: true,
                trashId: result.trashItem.trashId
            });
        } catch (err) {
            console.error('Error deleting canvas:', err);
            res.status(500).json({ error: 'Error deleting canvas' });
        }
    });
}

module.exports = { registerCanvasRoutes };
