const assert = require('assert');
const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { createKeypointRecord, locateKeypoint } = require('../scripts/keypoints');
const { isCanonicalRelativePath } = require('../scripts/backup/canonical-local-source');

async function run() {
    const docV1 = [
        '# 架构决议',
        '',
        '## 存储选型',
        '综合对比后敲定：画布与 Notepad 平级，正文存 canvases/<id>.json，文章内仅放静态预览引用。这样既方便 Agent 读取结构，又能独立离线防丢。',
        '',
        '## 待办事项',
        '补充单测。'
    ].join('\n');

    const quote = '画布与 Notepad 平级，正文存 canvases/<id>.json，文章内仅放静态预览引用。';
    const kp = createKeypointRecord(docV1, 'arch-plan', 3, {
        label: '画布存储定论',
        role: 'decision',
        quote
    }, { id: 'agent:claude' });

    assert.ok(kp.id.startsWith('kp_'));
    assert.strictEqual(kp.role, 'decision');
    assert.strictEqual(kp.sectionSlug, '存储选型');
    assert.strictEqual(kp.baseNoteVersion, 3);
    assert.strictEqual(kp.createdBy, 'agent:claude');
    assert.ok(kp.prefixContext.includes('综合对比后敲定：'));
    assert.ok(kp.suffixContext.includes('这样既方便 Agent'));

    // Step 1: exact anchored match in same section
    const anchored = locateKeypoint(docV1, kp);
    assert.strictEqual(anchored.anchorStatus, 'anchored');
    assert.strictEqual(anchored.sectionSlug, '存储选型');
    assert.strictEqual(anchored.text, quote);

    // Step 2: relocated across heading rename / section move
    const docRenamed = docV1.replace('## 存储选型', '## 数据持久化方案');
    const relocated = locateKeypoint(docRenamed, kp);
    assert.strictEqual(relocated.anchorStatus, 'relocated');
    assert.strictEqual(relocated.sectionSlug, '数据持久化方案');
    assert.strictEqual(relocated.text, quote);

    // Step 3: fuzzy context clamp when quote text is slightly edited inside same section
    const docMinorEdit = docV1.replace(
        quote,
        '画布与 Notepad 平级，场景存 canvases/<id>.json，文章内放预览引用。'
    );
    const fuzzy = locateKeypoint(docMinorEdit, kp);
    assert.strictEqual(fuzzy.anchorStatus, 'fuzzy');
    assert.strictEqual(fuzzy.currentText, '画布与 Notepad 平级，场景存 canvases/<id>.json，文章内放预览引用。');
    assert.strictEqual(fuzzy.originalQuote, quote);

    // Step 4: orphaned fallback preserves original snapshot when deleted
    const docDeleted = '# 架构决议\n\n## 存储选型\n完全重写后的内容。\n';
    const orphaned = locateKeypoint(docDeleted, kp);
    assert.strictEqual(orphaned.anchorStatus, 'orphaned');
    assert.strictEqual(orphaned.text, quote);

    // Backup canonical check: keypoints/ MUST be backed up
    assert.strictEqual(isCanonicalRelativePath('keypoints/arch-plan.json'), true);

    // Storage roundtrip under temp DATA_DIR (does not touch notepads.json version)
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dumbpad-kp-storage-'));
    const prevDataDir = process.env.DATA_DIR;
    const prevBackend = process.env.STORAGE_BACKEND;
    process.env.DATA_DIR = tmpDir;
    process.env.STORAGE_BACKEND = 'local';
    delete require.cache[require.resolve('../scripts/storage')];
    const storage = require('../scripts/storage');

    try {
        await storage.init();
        await storage.withKeypointWriteLock('arch-plan', async () => {
            await storage.writeNoteKeypoints('arch-plan', { schemaVersion: 1, keypoints: [kp] });
        });
        const readBack = await storage.readNoteKeypoints('arch-plan');
        assert.strictEqual(readBack.keypoints.length, 1);
        assert.strictEqual(readBack.keypoints[0].id, kp.id);
        const ids = await storage.listAllKeypointNoteIds();
        assert.deepStrictEqual(ids, ['arch-plan']);
    } finally {
        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        if (prevBackend === undefined) delete process.env.STORAGE_BACKEND;
        else process.env.STORAGE_BACKEND = prevBackend;
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    console.log('test_keypoints_locator: PASS');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
