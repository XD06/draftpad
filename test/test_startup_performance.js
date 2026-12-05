const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const styles = fs.readFileSync(path.join(root, 'public', 'Assets', 'styles.css'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const hybrid = fs.readFileSync(path.join(root, 'public', 'hybrid-editor.js'), 'utf8');
const editorPerformance = fs.readFileSync(path.join(root, 'public', 'managers', 'editor-performance.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const tiptapEditor = fs.readFileSync(path.join(root, 'public', 'tiptap-editor.js'), 'utf8');
const readingFont = path.join(root, 'font', 'changerwencai.woff2');

assert(fs.existsSync(readingFont), 'the reading font subset must be present');
assert(fs.statSync(readingFont).size < 2 * 1024 * 1024, 'the approved reading font should remain under 2 MiB after WOFF2 compression');
assert(styles.includes('changerwencai.woff2') && styles.includes('format("woff2")'), 'styles should use the compressed approved reading font');
assert(!styles.includes('LXGWWenKai-Regular.ttf'), 'styles should not reference the former 24 MiB reading font');
const loadNotepadsStart = app.indexOf('async function loadNotepads(');
const loadNotesStart = app.indexOf('async function loadNotes(', loadNotepadsStart);
const initializeStart = app.indexOf('const initializeApp = async () =>');
assert(loadNotepadsStart >= 0 && loadNotesStart > loadNotepadsStart, 'loadNotepads and loadNotes should be discoverable');
assert(initializeStart >= 0, 'initializeApp should be discoverable');
assert(!app.slice(loadNotepadsStart, loadNotesStart).includes('prefetchNotepadNotes('), 'startup list loading should not prefetch other note bodies');
assert(!app.slice(initializeStart).includes('prefetchNotepadNotes('), 'application startup should not prefetch other note bodies');
assert(app.includes('const renderedFromCache = Boolean(cachedBeforeFetch);'), 'a selected cached note should be recognised even when its content is empty');
assert(app.includes('const alreadyRendered = renderedEditorNotepadId === notepadId'), 'cached article switches should reuse the in-memory raw Markdown snapshot');
assert(app.includes('const alreadyRendered = renderedEditorNotepadId === notepadId') && app.includes('pendingEditorValue === nextContent'), 'article loading should compare the in-memory rendered snapshot without serializing the rich editor');
assert(app.includes('void trackedLoad;'), 'cached note selection should not wait for the remote freshness check before returning control to the UI');
assert(app.includes('listedVersion === freshCachedVersion'), 'a cached snapshot matching the freshly listed notepad version should skip the remote note fetch and second parse');
assert(app.includes('loadNotes(currentNotepadId, { deferRemote: true })'), 'only directory selection should defer its remote freshness check');
assert(app.includes('forceRemote = false') && app.includes('silent = false'), 'explicit load callers should support forced and silent remote confirmation');
assert(app.includes('noteLoadsInFlight.set(notepadId, trackedLoad)'), 'same-note loads should share one body request and wait for completion');
assert(app.includes("renderCachedNotepad(notepadId, cachedBeforeFetch.content || '', { updateLocation: false });"), 'cached note rendering should avoid duplicate history updates during a selection');
assert(app.includes('let activeNotepadLoaded = false;'), 'same-note suppression must distinguish an initial selection from an already loaded note');
assert(app.includes('activeNotepadLoaded && !query'), 'repeated clicks on the active directory item should avoid reloading the editor');
assert(
    app.includes('const schedulePostLoadWork = () => {') &&
        app.includes('requestAnimationFrame(schedulePostLoadWork);'),
    'table-of-contents work should still be deferred to a frame after a note switch'
);
assert(
    /if \(token !== selectionToken \|\| currentNotepadId !== selectedNotepad\.id\) return;/.test(app) &&
        /if \(isArticleTocVisible\(\)\) \{\r?\n\s+updateToC\(\);/.test(app) &&
        /tocDirtyWhileHidden = true;\r?\n\s+scheduleIdleTask\(\(\) => \{/.test(app),
    'note switch should update TOC only when visible and otherwise defer it to an idle task'
);
assert(
    indexHtml.includes('rel="modulepreload" href="managers/tiptap-runtime.js"') &&
    indexHtml.includes('rel="modulepreload" href="managers/tiptap-extensions.js"'),
    'index.html should modulepreload editor runtime dependencies in parallel with tiptap-editor.js'
);
assert(
    tiptapEditor.includes('this._lastValue = nextValue;'),
    'tiptap setValue should skip redundant markdown serialization when emit is false'
);
assert(server.includes("const compression = require('compression');"), 'server should load response compression middleware');
assert(server.includes('app.use(compression({ threshold: 1024 }));'), 'server should enable response compression before static routes');
assert(
    app.includes("from './managers/editor-performance.js'") &&
        app.includes('editorPerformanceMonitor.beginSwitch()') &&
        app.includes('editorPerformanceMonitor.markFirstContent(token)'),
    'article selection should expose opt-in first-content timing through the dedicated monitor'
);
assert(
    hybrid.includes("performanceMonitor.measure('editor_set_value_ms'") &&
        hybrid.includes("performanceMonitor.count('serialize_wysiwyg'") &&
        hybrid.includes('scheduleArticleDecorationPass(') &&
        hybrid.includes('performanceMonitor.scheduleFinish('),
    'the editor should report setValue, serialization, decoration, and stable completion to the monitor'
);
assert(
    editorPerformance.includes("get('debugPerformance') === '1'") &&
        !editorPerformance.includes('localStorage') &&
        !editorPerformance.includes('fetch('),
    'editor performance diagnostics must be explicitly enabled, memory-only, and local'
);

console.log('Startup performance regression checks passed');
