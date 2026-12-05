/**
 * Architectural contract gate enforcing docs/workspace-pipeline-contract.md.
 * Runs inside `npm test` so any future workspace or pipeline refactor fails fast
 * if it violates router lifecycle order, background sync reconciliation, boot static
 * closure budget, SW cache coverage, unified motion tokens, or conflict UX contracts.
 */
const fs = require('fs');
const path = require('path');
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

function parseRegisteredWorkspaces(routerSource) {
    const match = routerSource.match(/const\s+HASH_BY_WORKSPACE\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
    if (!match) return [];
    const keys = [];
    for (const line of match[1].split('\n')) {
        const keyMatch = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:/);
        if (keyMatch) keys.push(keyMatch[1]);
    }
    return keys;
}

function parseEnrolledE2eWorkspaces(e2eSource) {
    const match = e2eSource.match(/const\s+NON_EDITOR_WORKSPACES\s*=\s*\[([\s\S]*?)\];/);
    if (!match) return [];
    const ids = [];
    const re = /\bid\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/g;
    let m;
    while ((m = re.exec(match[1])) !== null) {
        ids.push(m[1]);
    }
    return ids;
}

function run() {
    const routerJs = fs.readFileSync(path.join(PUBLIC_DIR, 'managers', 'workspace-router.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(PUBLIC_DIR, 'Assets', 'styles.css'), 'utf8');
    const swJs = fs.readFileSync(path.join(PUBLIC_DIR, 'service-worker.js'), 'utf8');
    const e2eJs = fs.readFileSync(path.join(ROOT, 'test', 'browser', 'workspace-lifecycle-sync.js'), 'utf8');
    const docsReadme = fs.readFileSync(path.join(ROOT, 'docs', 'README.md'), 'utf8');

    // 1. Router lifecycle order & new-workspace enrollment
    const registeredWorkspaces = parseRegisteredWorkspaces(routerJs);
    const nonEditorWorkspaces = registeredWorkspaces.filter(id => id !== 'editor');
    check('workspace-router defines editor plus at least one non-editor workspace',
        registeredWorkspaces.includes('editor') && nonEditorWorkspaces.length >= 2,
        registeredWorkspaces);

    const beforeIdx = routerJs.indexOf('onBeforeWorkspaceChange?.(previousWorkspace, workspace)');
    const applyIdx = routerJs.indexOf('this.applyShellState(workspace)');
    check('WorkspaceRouter fires onBeforeWorkspaceChange strictly before applyShellState hides previous DOM',
        beforeIdx > 0 && applyIdx > beforeIdx,
        { beforeIdx, applyIdx });

    const enrolledE2e = parseEnrolledE2eWorkspaces(e2eJs);
    const missingE2e = nonEditorWorkspaces.filter(id => !enrolledE2e.includes(id));
    check('every registered non-editor workspace is enrolled in test/browser/workspace-lifecycle-sync.js (see docs/workspace-pipeline-contract.md)',
        missingE2e.length === 0,
        { nonEditorWorkspaces, enrolledE2e, missingE2e });

    // 2. Editor viewport & last-article preservation across workspace switches and pagehide
    check('app.js pre-populates currentNotepadId from bootCacheSnapshot and guards first loadNotepads with hasResolvedInitialNotepad',
        appJs.includes('bootCacheSnapshot.currentNotepadId')
        && appJs.includes('hasResolvedInitialNotepad')
        && appJs.includes('!isInitialLoad && hasResolvedInitialNotepad'));

    check('app.js wires onBeforeWorkspaceChange to flush editor scroll/snapshot before hiding editorView',
        appJs.includes('onBeforeWorkspaceChange:')
        && appJs.includes('persistCurrentEditorScroll(currentNotepadId)')
        && appJs.includes('persistCurrentRenderedSnapshot()'));

    check('app.js guards scroll/caret persistence when editor workspace is inactive or geometry is hidden',
        appJs.includes("workspaceRouter.activeWorkspace !== 'editor'")
        && appJs.includes('contentWidth')
        && /pagehide[\s\S]{0,200}workspaceRouter\?\.activeWorkspace/.test(appJs));

    // 3. Background sync reconciliation & zero-intrusion conflict UX
    check('app.js marks background reconcile flags (editorNeedsReconcile / editorNeedsListRefresh) and reconciles on openEditorView',
        appJs.includes('editorNeedsReconcile')
        && appJs.includes('editorNeedsListRefresh')
        && appJs.includes("reconcileCurrentNote('workspace_return', { force: true })"));

    check('conflict indicator uses dedicated .sync-conflict-dot span on #settings-button (no layout-breaking #editor-conflict-banner, no ::after tooltip clash)',
        indexHtml.includes('class="sync-conflict-dot"')
        && !indexHtml.includes('id="editor-conflict-banner"')
        && stylesCss.includes('#settings-button.has-sync-conflict .sync-conflict-dot')
        && !stylesCss.includes('#settings-button.has-sync-conflict::after'));

    check('conflict toast suppresses itself while settings modal is visible and hides on opening settings',
        appJs.includes("settingsModal?.classList.contains('visible')")
        && /function openSettingsModal[\s\S]{0,160}hideNoteConflictToast\(\)/.test(appJs));

    // 4. Boot static closure budget & SW coverage
    const av = createAssetVersioning({
        publicDir: PUBLIC_DIR,
        nodeModulesDir: path.join(ROOT, 'node_modules'),
        nodeEnv: 'production'
    });
    const staticBootGraph = av.collectStaticModuleGraph(['/app.js']);
    const mustStayLazy = [
        '/managers/note-conflict-diff.js',
        '/managers/undo-snackbar.js',
        '/managers/list-delete-motion.js',
        '/tiptap-editor.js',
        '/managers/thought-renderer.js',
        '/managers/today-drafts/today-drafts-manager.js'
    ];
    const leakedIntoBoot = mustStayLazy.filter(mod => staticBootGraph.includes(mod));
    check('heavy workspace & conflict modules stay lazy-loaded (excluded from /app.js static boot closure)',
        leakedIntoBoot.length === 0,
        { leakedIntoBoot });

    const missingInSw = mustStayLazy.filter(mod => !swJs.includes(`"${mod}"`) && !swJs.includes(`'${mod}'`));
    check('service-worker.js CORE_ASSETS covers every lazy workspace and conflict module',
        missingInSw.length === 0,
        { missingInSw });

    // 5. Shared motion tokens & contract doc hygiene
    const requiredMotionTokens = [
        '--motion-ease-open',
        '--motion-ease-close',
        '--motion-dur-open',
        '--motion-dur-close',
        '--motion-ease-press',
        '--accent-wash'
    ];
    const missingMotionTokens = requiredMotionTokens.filter(tok => !stylesCss.includes(tok));
    check('styles.css exposes all shared motion tokens for workspace consistency',
        missingMotionTokens.length === 0,
        { missingMotionTokens });

    const requiredDocs = [
        'workspace-pipeline-contract.md',
        'editor-tiptap-contract.md',
        'excalidraw-canvas-contract.md'
    ];
    const missingDocs = requiredDocs.filter(doc =>
        !fs.existsSync(path.join(ROOT, 'docs', doc)) || !docsReadme.includes(doc)
    );
    check('domain contract docs exist under docs/ and are indexed in docs/README.md',
        missingDocs.length === 0,
        { missingDocs });

    if (failures > 0) {
        console.error(`\n${failures} workspace pipeline contract check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll workspace pipeline contract checks passed');
}

run();
