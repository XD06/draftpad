/**
 * 移动端 / PWA 阅读模式顶部阅读进度条单测：
 * - 验证 contain 口径（0% / 中间线性插值 / 100% / 钳制 / 反向回退）；
 * - 验证固定头部补偿与 Headroom transform 下 0% 基准线不跳变；
 * - 验证短内容默认隐藏及 showShortContent 显式比例/0%/100% 兜底；
 * - 验证 `.reading-content` 仅锁定当前显示态渲染正文，并监听 { passive: true }。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');

async function main() {
    const mod = await import(pathToFileURL(path.join(ROOT, 'public', 'managers', 'reading-progress.js')).href);
    const {
        computeContainReadingProgress,
        resolveStaticHeaderOffset,
        resolveActiveReadingContent,
        MobileReadingProgressController,
    } = mod;

    // 1. 基本 contain 口径：top=0 -> 0%，bottom=vh -> 100%，中间线性插值，超越区间钳制，反向可回退
    {
        const start = computeContainReadingProgress({ top: 0, bottom: 2000, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(start.visible, true);
        assert.equal(start.progress, 0);
        assert.equal(start.percent, 0);

        const mid = computeContainReadingProgress({ top: -600, bottom: 1400, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(mid.visible, true);
        assert.equal(mid.progress, 0.5);
        assert.equal(mid.percent, 50);

        const end = computeContainReadingProgress({ top: -1200, bottom: 800, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(end.visible, true);
        assert.equal(end.progress, 1);
        assert.equal(end.percent, 100);

        const aboveStart = computeContainReadingProgress({ top: 90, bottom: 2090, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(aboveStart.progress, 0);

        const pastEnd = computeContainReadingProgress({ top: -1450, bottom: 550, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(pastEnd.progress, 1);

        const rewind = computeContainReadingProgress({ top: -300, bottom: 1700, height: 2000, viewportHeight: 800, headerOffset: 0 });
        assert.equal(rewind.progress, 0.25);
    }

    // 2. 固定头部高度补偿：top == headerOffset 即 0%，bottom == viewportHeight 即 100%
    {
        // visibleSpan = 800 - 56 = 744; scrollable = 1556 - 744 = 812
        const atHeaderEdge = computeContainReadingProgress({ top: 56, bottom: 1612, height: 1556, viewportHeight: 800, headerOffset: 56 });
        assert.equal(atHeaderEdge.visible, true);
        assert.equal(atHeaderEdge.progress, 0);

        const half = computeContainReadingProgress({ top: 56 - 406, bottom: 1206, height: 1556, viewportHeight: 800, headerOffset: 56 });
        assert.equal(half.progress, 0.5);

        const atBottom = computeContainReadingProgress({ top: 800 - 1556, bottom: 800, height: 1556, viewportHeight: 800, headerOffset: 56 });
        assert.equal(atBottom.progress, 1);
    }

    // 3. 短内容兜底：默认隐藏；showShortContent=true 时按完整/部分/不可见计算
    {
        const defaultShort = computeContainReadingProgress({ top: 60, bottom: 660, height: 600, viewportHeight: 800, headerOffset: 0 });
        assert.equal(defaultShort.visible, false);
        assert.equal(defaultShort.isShortContent, true);
        assert.equal(defaultShort.progress, 0);

        // .tiptap 在移动端因 min-height 贴近 100dvh - 56px 的轻微余量也必须被判定为短内容
        const tiptapMinHeightShort = computeContainReadingProgress({
            top: 60,
            bottom: 860,
            height: 800,
            viewportHeight: 844,
            headerOffset: 56,
            minScrollableDelta: 24,
        });
        assert.equal(tiptapMinHeightShort.visible, false);
        assert.equal(tiptapMinHeightShort.isShortContent, true);

        const shortFullVisible = computeContainReadingProgress({
            top: 40,
            bottom: 640,
            height: 600,
            viewportHeight: 800,
            headerOffset: 0,
            showShortContent: true,
        });
        assert.equal(shortFullVisible.visible, true);
        assert.equal(shortFullVisible.progress, 1);
        assert.equal(shortFullVisible.percent, 100);

        const shortPartialBottom = computeContainReadingProgress({
            top: 500,
            bottom: 1100,
            height: 600,
            viewportHeight: 800,
            headerOffset: 0,
            showShortContent: true,
        });
        assert.equal(shortPartialBottom.visible, true);
        assert.equal(shortPartialBottom.progress, 0.5);
        assert.equal(shortPartialBottom.percent, 50);

        const shortPartialTopWithHeader = computeContainReadingProgress({
            top: 28,
            bottom: 628,
            height: 600,
            viewportHeight: 800,
            headerOffset: 56,
            showShortContent: true,
        });
        assert.equal(shortPartialTopWithHeader.visible, true);
        assert.ok(Math.abs(shortPartialTopWithHeader.progress - (572 / 600)) < 1e-6);

        const shortInvisible = computeContainReadingProgress({
            top: 900,
            bottom: 1500,
            height: 600,
            viewportHeight: 800,
            headerOffset: 0,
            showShortContent: true,
        });
        assert.equal(shortInvisible.visible, true);
        assert.equal(shortInvisible.progress, 0);
    }

    // 4. resolveStaticHeaderOffset：忽略 CSS transform（Headroom 隐藏时 offsetTop+offsetHeight 不变）
    {
        const dom = new JSDOM('<!doctype html><html><body><header></header></body></html>');
        const header = dom.window.document.querySelector('header');
        Object.defineProperty(header, 'offsetTop', { value: 8, configurable: true });
        Object.defineProperty(header, 'offsetHeight', { value: 48, configurable: true });
        header.getBoundingClientRect = () => ({ top: -68, bottom: -20, height: 48 });

        dom.window.getComputedStyle = () => ({
            display: 'flex',
            visibility: 'visible',
            position: 'fixed',
            transform: 'translateY(-76px)',
        });
        assert.equal(resolveStaticHeaderOffset(dom.window.document, dom.window), 56);

        dom.window.getComputedStyle = () => ({ display: 'flex', visibility: 'visible', position: 'static' });
        assert.equal(resolveStaticHeaderOffset(dom.window.document, dom.window), 0);

        dom.window.getComputedStyle = () => ({ display: 'none', visibility: 'visible', position: 'fixed' });
        assert.equal(resolveStaticHeaderOffset(dom.window.document, dom.window), 0);
    }

    // 5. DOM 控制器 + resolveActiveReadingContent + { passive: true } 监听验证
    {
        const dom = new JSDOM(`<!doctype html><html><body>
            <div id="reading-progress-bar" class="reading-progress-bar" hidden>
                <span class="reading-progress-fill"></span>
            </div>
            <header></header>
            <main class="three-column-layout">
                <div id="editor-main">
                    <div id="boot-preview" class="hybrid-editor typora-editor-shell vditor boot-preview is-reading-mode">
                        <div class="vditor-wysiwyg">
                            <div id="boot-preview-content" class="tiptap ProseMirror vditor-reset reading-content"></div>
                        </div>
                    </div>
                    <div id="hybrid-editor" class="hybrid-editor typora-editor-shell" style="display: none;">
                        <div class="vditor-wysiwyg">
                            <div class="tiptap ProseMirror vditor-reset reading-content"></div>
                        </div>
                    </div>
                    <footer class="article-meta">footer</footer>
                </div>
            </main>
        </body></html>`, { url: 'http://localhost/' });

        const win = dom.window;
        const doc = win.document;
        win.getComputedStyle = (el) => ({
            display: el.style.display || 'block',
            visibility: 'visible',
            position: el.tagName === 'HEADER' ? 'fixed' : 'static',
        });
        const header = doc.querySelector('header');
        Object.defineProperty(header, 'offsetTop', { value: 8, configurable: true });
        Object.defineProperty(header, 'offsetHeight', { value: 48, configurable: true });

        const bootContent = doc.getElementById('boot-preview-content');
        const liveContent = doc.querySelector('#hybrid-editor .reading-content');
        let bootRect = { top: -444, bottom: 1556, height: 2000 };
        let liveRect = { top: -944, bottom: 1056, height: 2000 };
        bootContent.getBoundingClientRect = () => bootRect;
        liveContent.getBoundingClientRect = () => liveRect;
        Object.defineProperty(win, 'innerWidth', { value: 390, configurable: true });
        Object.defineProperty(win, 'innerHeight', { value: 800, configurable: true });
        win.matchMedia = (q) => ({ matches: q.includes('max-width: 767px') });

        // 冷启动阶段应选中 bootPreviewContent
        assert.equal(resolveActiveReadingContent(doc, win), bootContent);

        const scrollListenerCalls = [];
        const origAddEventListener = win.addEventListener.bind(win);
        win.addEventListener = (type, listener, options) => {
            if (type === 'scroll') scrollListenerCalls.push(options);
            return origAddEventListener(type, listener, options);
        };

        let enabled = true;
        const controller = new MobileReadingProgressController({
            documentRef: doc,
            windowRef: win,
            isEnabled: () => enabled,
        });
        controller.init();

        assert.equal(scrollListenerCalls.length, 1);
        assert.deepEqual(scrollListenerCalls[0], { passive: true });

        const bar = doc.getElementById('reading-progress-bar');
        const fill = doc.querySelector('.reading-progress-fill');
        assert.equal(bar.hidden, false);
        // headerOffset=56, vh=800 -> visibleSpan=744, scrollable=1256; scrolled = 56 - (-444) = 500 -> 500/1256
        assert.equal(bar.dataset.progress, String(Math.round((500 / 1256) * 100)));
        assert.ok(fill.style.transform.startsWith('scaleX('));

        // 交接切换到 Tiptap liveContent
        doc.getElementById('boot-preview').hidden = true;
        doc.getElementById('hybrid-editor').style.display = 'block';
        assert.equal(resolveActiveReadingContent(doc, win), liveContent);
        const resLive = controller.syncNow();
        assert.equal(resLive.visible, true);
        // scrolled = 56 - (-944) = 1000 -> 1000/1256 ≈ 80%
        assert.equal(bar.dataset.progress, String(Math.round((1000 / 1256) * 100)));

        // 进入源码模式必须隐藏并退出识别
        doc.getElementById('hybrid-editor').classList.add('is-source-mode');
        assert.equal(resolveActiveReadingContent(doc, win), null);
        controller.syncNow();
        assert.equal(bar.hidden, true);
        doc.getElementById('hybrid-editor').classList.remove('is-source-mode');

        // 切回编辑模式 / 非 mobile 宽度必须隐藏
        enabled = false;
        controller.syncNow();
        assert.equal(bar.hidden, true);

        enabled = true;
        win.matchMedia = () => ({ matches: false });
        controller.syncNow();
        assert.equal(bar.hidden, true);

        controller.destroy();
    }

    // 6. 源码接线契约守卫
    {
        const sw = fs.readFileSync(path.join(ROOT, 'public', 'service-worker.js'), 'utf8');
        assert.ok(sw.includes('/managers/reading-progress.js'), 'service-worker.js must precache /managers/reading-progress.js');
    }

    console.log('Mobile reading progress tests passed.');
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
