/*
 * Externalizes large inline Excalidraw scene image dataURLs into DumbPad's
 * deduplicated asset store (/api/assets/<id>/original) so canvas JSON scenes
 * stay lightweight while GC-protected across active and trashed canvases.
 */

'use strict';

const crypto = require('crypto');
const { createAssetStorage, safeAssetId } = require('./asset-storage');

const DEFAULT_EXTERNALIZE_THRESHOLD_BYTES = 64 * 1024;
const MAX_EXTERNALIZE_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml));base64,([A-Za-z0-9+/=\r\n]+)$/i;

const EXT_BY_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/svg+xml': 'svg'
};

function createAssetId() {
    return typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : crypto.randomBytes(20).toString('hex');
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function normalizeMimeType(raw) {
    const lower = String(raw || '').trim().toLowerCase();
    return lower === 'image/jpg' ? 'image/jpeg' : lower;
}

/**
 * Replace large inline base64 images in scene.files with lightweight asset references
 * backed by asset-storage.js, and strip redundant dataURL copies when an entry
 * already carries a valid assetId + /api/assets/<id> URL.
 */
async function externalizeCanvasSceneFiles(scene, storage, options = {}) {
    if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
        return { scene, externalizedCount: 0, assetIds: [] };
    }
    if (!scene.files || typeof scene.files !== 'object' || Array.isArray(scene.files)) {
        return { scene, externalizedCount: 0, assetIds: [] };
    }

    const thresholdBytes = Number.isFinite(Number(options.thresholdBytes))
        ? Math.max(0, Number(options.thresholdBytes))
        : DEFAULT_EXTERNALIZE_THRESHOLD_BYTES;

    const entries = Object.entries(scene.files);
    if (entries.length === 0) {
        return { scene, externalizedCount: 0, assetIds: [] };
    }

    const assets = createAssetStorage(storage);
    const nextFiles = {};
    const externalizedAssetIds = [];
    let externalizedCount = 0;
    let mutated = false;

    for (const [fileId, entry] of entries) {
        if (!fileId || !entry || typeof entry !== 'object') {
            nextFiles[fileId] = entry;
            continue;
        }

        const existingAssetId = safeAssetId(entry.assetId);
        const existingUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
        if (existingAssetId && existingUrl.startsWith(`/api/assets/${existingAssetId}`)) {
            if (entry.dataURL) {
                const { dataURL: _stripped, ...rest } = entry;
                nextFiles[fileId] = {
                    ...rest,
                    id: rest.id || fileId,
                    assetId: existingAssetId,
                    url: existingUrl
                };
                mutated = true;
            } else {
                nextFiles[fileId] = entry;
            }
            continue;
        }

        const dataURL = typeof entry.dataURL === 'string' ? entry.dataURL.trim() : '';
        if (!dataURL) {
            nextFiles[fileId] = entry;
            continue;
        }

        const dataUrlBytes = Buffer.byteLength(dataURL, 'utf8');
        if (dataUrlBytes < thresholdBytes) {
            nextFiles[fileId] = entry;
            continue;
        }

        const match = IMAGE_DATA_URL_RE.exec(dataURL);
        if (!match) {
            // Leave non-image or malformed dataURLs for sanitizeCanvasScene to validate/reject.
            nextFiles[fileId] = entry;
            continue;
        }

        const mimeType = normalizeMimeType(match[1]);
        const buffer = Buffer.from(match[2], 'base64');
        if (!buffer.length || buffer.length > MAX_EXTERNALIZE_IMAGE_BYTES) {
            const err = new Error(`Canvas embedded image "${fileId}" exceeds ${Math.round(MAX_EXTERNALIZE_IMAGE_BYTES / (1024 * 1024))}MB limit`);
            err.code = 'CANVAS_FILE_TOO_LARGE';
            err.statusCode = 413;
            throw err;
        }

        const hash = sha256(buffer);
        let assetMeta = await assets.findByHash(hash, 'image');
        if (!assetMeta) {
            const assetId = createAssetId();
            const ext = EXT_BY_MIME[mimeType] || 'bin';
            assetMeta = {
                version: 1,
                kind: 'image',
                source: 'canvas',
                id: assetId,
                name: `canvas-${String(fileId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'image'}.${ext}`,
                type: mimeType,
                size: buffer.length,
                hash,
                createdAt: Date.now()
            };
            await assets.writeAsset({
                id: assetId,
                metadata: assetMeta,
                original: { buffer, contentType: mimeType }
            });
        }

        const assetId = assetMeta.id;
        nextFiles[fileId] = {
            id: entry.id || fileId,
            mimeType: entry.mimeType || mimeType,
            assetId,
            url: `/api/assets/${assetId}/original`,
            created: Number(entry.created) || Date.now()
        };
        externalizedAssetIds.push(assetId);
        externalizedCount += 1;
        mutated = true;
    }

    return {
        scene: mutated ? { ...scene, files: nextFiles } : scene,
        externalizedCount,
        assetIds: externalizedAssetIds
    };
}

module.exports = {
    DEFAULT_EXTERNALIZE_THRESHOLD_BYTES,
    MAX_EXTERNALIZE_IMAGE_BYTES,
    externalizeCanvasSceneFiles
};
