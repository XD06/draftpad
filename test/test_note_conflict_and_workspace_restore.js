/**
 * Regression checks for:
 * 1) Line-level 3-way auto-merge of multi-hunk disjoint edits (prevents false conflicts
 *    when two devices edit different paragraphs across a long document).
 * 2) Section-anchored conflict diff analysis & per-block resolution reconstruction.
 * 3) Preserving last-visited article & scroll position across workspace switches + full exit.
 * 4) Persistent conflict banner, settings badge dot, and lazy-loaded diff module contract.
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');
const { createAssetVersioning } = require('../scripts/asset-versioning');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

let failures = 0;
function check(name, ok, detail) {
    if (ok) console.log(`PASS ${name}`);
    else {
        failures += 1;
        console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
    }
}

function loadNoteSyncController() {
    const sourcePath = path.join(PUBLIC_DIR, 'managers', 'note-sync-controller.js');
    const source = fs.readFileSync(sourcePath, 'utf8')
        .replace('export default class NoteSyncController', 'class NoteSyncController')
        + '\nmodule.exports = NoteSyncController;\n';
    const context = { module: { exports: {} }, exports: {} };
    vm.runInNewContext(source, context, { filename: sourcePath });
    return context.module.exports;
}

function createMemoryStorage() {
    const store = new Map();
    return {
        load(key) {
            return store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : null;
        },
        save(key, value) {
            store.set(key, JSON.parse(JSON.stringify(value)));
        }
    };
}

function testMultiHunkThreeWayMerge() {
    const NoteSyncController = loadNoteSyncController();
    const sync = new NoteSyncController({ storageManager: createMemoryStorage() });

    // Multi-spot remote edits (top + bottom) with an independent local edit in the middle:
    // Previously findSingleEdit treated remote as spanning the whole document and raised a false conflict.
    const base = [
        '# 项目问题记录',
        '',
        '## 顶部待办',
        '- [ ] 任务 A',
        '- [ ] 任务 B',
        '',
        '## 中间待办',
        '- [ ] 任务 C',
        '- [ ] 任务 D',
        '',
        '## 底部记录',
        '- 记录 1'
    ].join('\n');

    const remote = [
        '# 项目问题记录',
        '',
        '## 顶部待办',
        '- [x] 任务 A（PC 已完成）',
        '- [ ] 任务 B',
        '',
        '## 中间待办',
        '- [ ] 任务 C',
        '- [ ] 任务 D',
        '',
        '## 底部记录',
        '- 记录 1',
        '- 记录 2（PC 新增）'
    ].join('\n');

    const local = [
        '# 项目问题记录',
        '',
        '## 顶部待办',
        '- [ ] 任务 A',
        '- [ ] 任务 B',
        '',
        '## 中间待办',
        '- [x] 任务 C（手机勾选）',
        '- [ ] 任务 D',
        '',
        '## 底部记录',
        '- 记录 1'
    ].join('\n');

    const merged = sync.mergeContents({ base, local, remote });
    check('multi-hunk disjoint edits across top/middle/bottom auto-merge without false conflict',
        merged.ok === true
        && merged.reason === 'line_merge'
        && merged.content.includes('- [x] 任务 A（PC 已完成）')
        && merged.content.includes('- [x] 任务 C（手机勾选）')
        && merged.content.includes('- 记录 2（PC 新增）'),
        merged);

    // Same line edited differently on both sides must still be flagged as overlap
    const conflictLocal = base.replace('- [ ] 任务 C', '- [x] 任务 C（手机改法）');
    const conflictRemote = base.replace('- [ ] 任务 C', '- [~] 任务 C（PC 改法）');
    const overlap = sync.mergeContents({ base, local: conflictLocal, remote: conflictRemote });
    check('true same-line edit divergence still reports overlap conflict',
        overlap.ok === false && overlap.reason === 'overlap', overlap);

    // Identical edits on both sides merge cleanly
    const sameBoth = sync.mergeContents({ base, local: conflictLocal, remote: conflictLocal });
    check('identical edits on both sides resolve cleanly', sameBoth.ok === true, sameBoth);

    // CRLF vs LF normalization avoids phantom line-ending conflicts
    const crlfMerge = sync.mergeContents({
        base: 'line1\nline2',
        local: 'line1\r\nline2',
        remote: 'line1\nline2'
    });
    check('CRLF vs LF identical content resolves as identical', crlfMerge.ok === true && crlfMerge.reason === 'identical', crlfMerge);

    // Typing inside an already-conflicted note must NOT silently erase conflict metadata
    sync.cacheSyncedNote('doc-1', base, { version: 1130 });
    sync.cacheConflictNote('doc-1', conflictLocal, {
        localVersion: 1130,
        remoteVersion: 1175,
        remoteContent: conflictRemote,
        conflictReason: 'overlap'
    });
    sync.cacheDirtyNote('doc-1', conflictLocal + '\n补充一行', { recordActivity: true });
    const afterTyping = sync.getCachedNote('doc-1');
    check('continuing to type in a conflicted note preserves conflict flag, remoteVersion, and remoteContent',
        afterTyping.conflict === true
        && afterTyping.remoteVersion === 1175
        && afterTyping.remoteContent === conflictRemote
        && afterTyping.baseContent === base,
        { conflict: afterTyping.conflict, remoteVersion: afterTyping.remoteVersion, hasRemote: Boolean(afterTyping.remoteContent) });

    // Explicit resolution clears conflict marker
    sync.cacheDirtyNote('doc-1', conflictRemote, { version: 1175, baseContent: conflictRemote, clearConflict: true });
    const afterResolve = sync.getCachedNote('doc-1');
    check('explicit resolution with clearConflict clears conflict state',
        afterResolve.conflict !== true && afterResolve.version === 1175, afterResolve);
}

async function testConflictDiffAndResolution() {
    const diffMod = await import(pathToFileURL(path.join(PUBLIC_DIR, 'managers/note-conflict-diff.js')).href);
    const { analyzeNoteConflict, buildResolvedContent, summarizeMarkdownLine } = diffMod;

    const cleanSummary = summarizeMarkdownLine(
        '- [x] <span data-draw style="text-decoration:underline wavy red;">修复<svg><path d="M0 0"/></svg>冲突</span>'
    );
    check('summarizeMarkdownLine strips raw HTML/SVG noise and formats task icon cleanly',
        cleanSummary.includes('☑') && cleanSummary.includes('修复') && !cleanSummary.includes('<span') && !cleanSummary.includes('<svg'),
        cleanSummary);

    const base = [
        '# 项目问题记录',
        '',
        '## 第一节：同步机制',
        '- [ ] 检查版本号',
        '- [ ] 优化提示文案',
        '',
        '## 第二节：移动端体验',
        '- 原始说明'
    ].join('\n');

    const local = [
        '# 项目问题记录',
        '',
        '## 第一节：同步机制',
        '- [x] 检查版本号（本机已改）',
        '- [ ] 优化提示文案',
        '',
        '## 第二节：移动端体验',
        '- 原始说明'
    ].join('\n');

    const remote = [
        '# 项目问题记录',
        '',
        '## 第一节：同步机制',
        '- [~] 检查版本号（远端进行中）',
        '- [ ] 优化提示文案',
        '',
        '## 第二节：移动端体验',
        '- 原始说明',
        '- 远端追加一条记录'
    ].join('\n');

    const analysis = analyzeNoteConflict({
        base,
        local,
        remote,
        localVersion: 1130,
        remoteVersion: 1175,
        reason: 'overlap'
    });

    check('3-way analysis isolates only the 1 true conflicting block and auto-aligns the disjoint remote addition',
        analysis.mode === 'three_way'
        && analysis.conflicts.length === 1
        && analysis.autoMergedCount === 1
        && analysis.conflicts[0].heading === '第一节：同步机制'
        && analysis.conflicts[0].lineNumber === 4
        && analysis.reasonText.includes('v1130')
        && analysis.reasonText.includes('v1175')
        && analysis.reasonText.includes('45'),
        {
            mode: analysis.mode,
            conflicts: analysis.conflicts.length,
            autoMerged: analysis.autoMergedCount,
            heading: analysis.conflicts[0]?.heading,
            lineNumber: analysis.conflicts[0]?.lineNumber,
            reasonText: analysis.reasonText
        });

    const pickLocal = buildResolvedContent(analysis, { 'conflict-1': 'local' });
    check('choosing local keeps local conflicting line AND retains auto-merged remote addition',
        pickLocal.includes('- [x] 检查版本号（本机已改）')
        && !pickLocal.includes('远端进行中')
        && pickLocal.includes('- 远端追加一条记录'),
        pickLocal);

    const pickBoth = buildResolvedContent(analysis, { 'conflict-1': 'both' });
    check('choosing both retains local line, remote line, AND auto-merged remote addition',
        pickBoth.includes('- [x] 检查版本号（本机已改）')
        && pickBoth.includes('- [~] 检查版本号（远端进行中）')
        && pickBoth.includes('- 远端追加一条记录'),
        pickBoth);

    // Blank line inserted after heading on one side must stay paired with the modified paragraph
    // instead of splitting into a bogus "local deleted paragraph" + separate insert.
    const blankBase = '## 性能\n旧正文段落\n\n## 规划\n- 项 1';
    const blankLocal = '## 性能\n\n本机改写段落\n\n## 规划\n- 项 1';
    const blankRemote = '## 性能\n远端改写段落\n\n## 规划\n- 项 1\n- 项 2';
    const blankAnalysis = analyzeNoteConflict({ base: blankBase, local: blankLocal, remote: blankRemote, localVersion: 2, remoteVersion: 7 });
    check('heading blank-line padding stays paired with modified paragraph (never falsely shows local deleted)',
        blankAnalysis.conflicts.length === 1
        && blankAnalysis.conflicts[0].localSummary.includes('本机改写段落')
        && blankAnalysis.conflicts[0].remoteSummary.includes('远端改写段落'),
        blankAnalysis.conflicts);

    // 2-way fallback when base is missing
    const twoWay = analyzeNoteConflict({
        base: null,
        local,
        remote,
        localVersion: 1130,
        remoteVersion: 1175
    });
    check('2-way fallback without base still isolates only differing blocks with section headings',
        twoWay.mode === 'two_way'
        && twoWay.conflicts.length === 2
        && twoWay.conflicts[0].heading === '第一节：同步机制'
        && twoWay.conflicts[1].heading === '第二节：移动端体验',
        twoWay.conflicts.map(c => ({ id: c.id, heading: c.heading, line: c.lineNumber })));
}

function testBootAndWiringContracts() {
    const av = createAssetVersioning({
        publicDir: PUBLIC_DIR,
        nodeModulesDir: path.join(ROOT, 'node_modules'),
        nodeEnv: 'production'
    });
    const appGraph = av.collectStaticModuleGraph(['/app.js']);
    check('note-conflict-diff.js is lazy-loaded (excluded from /app.js static boot closure)',
        !appGraph.includes('/managers/note-conflict-diff.js'));

    const sw = fs.readFileSync(path.join(PUBLIC_DIR, 'service-worker.js'), 'utf8');
    check('service-worker caches /managers/note-conflict-diff.js in CORE_ASSETS',
        sw.includes('"/managers/note-conflict-diff.js"'));

    const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    const routerJs = fs.readFileSync(path.join(PUBLIC_DIR, 'managers', 'workspace-router.js'), 'utf8');
    const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');

    check('app.js restores bootCacheSnapshot.currentNotepadId before non-editor early return and tracks hasResolvedInitialNotepad',
        appJs.includes('hasResolvedInitialNotepad')
        && appJs.includes('bootCacheSnapshot.currentNotepadId')
        && appJs.includes('!isInitialLoad && hasResolvedInitialNotepad'));

    check('workspace-router exposes onBeforeWorkspaceChange before hiding editorView so scrollTop is persisted before display:none',
        routerJs.includes('onBeforeWorkspaceChange?.(previousWorkspace, workspace)')
        && routerJs.indexOf('onBeforeWorkspaceChange?.(previousWorkspace, workspace)') < routerJs.indexOf('this.applyShellState(workspace)'));

    check('index.html exposes settings conflict dot and settings-conflict-resolver without editor banner',
        html.includes('class="sync-conflict-dot"')
        && html.includes('id="settings-conflict-resolver"')
        && !html.includes('id="editor-conflict-banner"'));
}

(async () => {
    try {
        testMultiHunkThreeWayMerge();
        await testConflictDiffAndResolution();
        testBootAndWiringContracts();
    } catch (error) {
        failures += 1;
        console.error('Unhandled error:', error);
    }
    if (failures > 0) {
        console.error(`\n${failures} conflict/restore check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll note conflict resolution & workspace restore checks passed');
})();
