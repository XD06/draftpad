const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');

async function run() {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dumbpad-canvas-storage-'));
    const prevDataDir = process.env.DATA_DIR;
    const prevBackend = process.env.STORAGE_BACKEND;
    process.env.DATA_DIR = tmpDir;
    process.env.STORAGE_BACKEND = 'local';

    delete require.cache[require.resolve('../scripts/storage')];
    const storage = require('../scripts/storage');
    const { isCanonicalRelativePath, collectCanonicalLocalFiles } = require('../scripts/backup/canonical-local-source');

    try {
        await storage.init();

        // 1. Initially empty canvases meta
        const initialMeta = await storage.readCanvasesMeta();
        assert.deepStrictEqual(initialMeta.canvases, []);

        // 2. Write meta, scene, and preview
        const now = Date.now();
        const canvasMeta = {
            id: 'cv_alpha',
            name: '系统架构',
            type: 'architecture',
            status: 'active',
            projects: ['dumbpad'],
            tags: ['design'],
            pinned: false,
            pinnedAt: 0,
            elementCount: 2,
            previewUpdatedAt: now,
            version: 1,
            createdAt: now,
            updatedAt: now
        };
        const scene = {
            type: 'excalidraw',
            version: 2,
            source: 'dumbpad-canvas',
            elements: [{ id: 'r1', type: 'rectangle' }],
            appState: { viewBackgroundColor: '#ffffff' },
            files: {}
        };
        await storage.withCanvasWriteLock(async () => {
            await storage.saveCanvasesMeta({ version: 1, canvases: [canvasMeta] });
            await storage.writeCanvasScene(canvasMeta.id, scene);
            await storage.writeCanvasPreview(canvasMeta.id, Buffer.from('RIFFfakewebp'));
        });

        const readMeta = await storage.readCanvasesMeta();
        assert.strictEqual(readMeta.canvases.length, 1);
        assert.strictEqual(readMeta.canvases[0].name, '系统架构');

        const readScene = await storage.readCanvasScene('cv_alpha');
        assert.strictEqual(readScene.elements.length, 1);

        const readPreview = await storage.readCanvasPreview('cv_alpha');
        assert.strictEqual(readPreview.toString('utf8'), 'RIFFfakewebp');

        // 3. Backup canonical vs derived boundary
        assert.strictEqual(isCanonicalRelativePath('canvases-meta.json'), true);
        assert.strictEqual(isCanonicalRelativePath('canvases/cv_alpha.json'), true);
        assert.strictEqual(isCanonicalRelativePath('trash/canvases/123.json'), true);
        assert.strictEqual(isCanonicalRelativePath('canvases.previews/cv_alpha.webp'), false);

        const canonicalFiles = await collectCanonicalLocalFiles(tmpDir);
        const relPaths = canonicalFiles.map(item => item.path);
        assert.ok(relPaths.includes('canvases-meta.json'), 'canvases-meta.json must be backed up');
        assert.ok(relPaths.includes('canvases/cv_alpha.json'), 'canvases/<id>.json must be backed up');
        assert.ok(!relPaths.some(p => p.startsWith('canvases.previews/')), 'canvases.previews/ must be excluded from backup');

        // 4. Soft delete to Trash & Restore (including preview roundtrip)
        const trashItem = await storage.withCanvasWriteLock(async () => {
            const trashed = await storage.moveCanvasToTrash(readMeta.canvases[0]);
            await storage.saveCanvasesMeta({ version: 1, canvases: [] });
            await storage.deleteCanvasScene('cv_alpha');
            await storage.deleteCanvasPreview('cv_alpha');
            return trashed;
        });
        assert.strictEqual(trashItem.type, 'canvas');
        assert.ok(trashItem.payloadKey.startsWith('trash/canvases/'));
        assert.strictEqual(await storage.readCanvasScene('cv_alpha'), null);
        assert.strictEqual(await storage.readCanvasPreview('cv_alpha'), null);

        const restored = await storage.restoreTrashItem(trashItem.trashId);
        assert.strictEqual(restored.type, 'canvas');
        assert.strictEqual(restored.item.id, 'cv_alpha');
        assert.strictEqual(restored.item.version, 2);

        const restoredScene = await storage.readCanvasScene('cv_alpha');
        assert.strictEqual(restoredScene.elements.length, 1);
        const restoredPreview = await storage.readCanvasPreview('cv_alpha');
        assert.strictEqual(restoredPreview.toString('utf8'), 'RIFFfakewebp');

        // 5. Restore collision dedupes id & name
        const trashAgain = await storage.moveCanvasToTrash(restored.item);
        const restoredDup = await storage.restoreTrashItem(trashAgain.trashId);
        assert.notStrictEqual(restoredDup.item.id, 'cv_alpha');
        assert.ok(restoredDup.item.name.includes('restored'));

        console.log('test_canvas_storage: PASS');
    } finally {
        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        if (prevBackend === undefined) delete process.env.STORAGE_BACKEND;
        else process.env.STORAGE_BACKEND = prevBackend;
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
