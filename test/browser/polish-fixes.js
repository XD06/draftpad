/**
 * 四项体验打磨真实浏览器（Chrome + Playwright）全链路回归：
 * 1) Mermaid 刷新期 0ms #boot-preview 快照保留内部 <style>（不再出现全黑方块与黑三角路径），
 *    并在 #hybrid-editor 交接期间复用会话缓存零闪烁平滑过渡；
 * 2) 划词选区菜单（.tiptap-selection-menu / .menu-btn-group）首次展示与二次换段划词时，
 *    在去除 .sm-measuring 前已落定目标坐标（无首帧旧位闪现与多帧跳变偏移），且不折行；
 * 3) Toast 轻提示经 rAF 触发 .show 入场与 .toast-leaving 平滑退场，不跳帧、不瞬灭；
 * 4) 分享页 /s/:id?t=... 同时在同源 localStorage 与无 Cookie/localStorage 的外部访客上下文中
 *    完整跟随主题暗/浅色、强调色与 callout/heading/list 排版预设，并在页内切换暗亮模式时联动配色。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let chromium;
try {
    ({ chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright'));
} catch (_err) {
    try {
        ({ chromium } = require('C:\\Users\\dsk\\node_modules\\playwright\\index.js'));
    } catch (innerErr) {
        console.error('Playwright module unavailable:', innerErr.message);
        process.exit(1);
    }
}

const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10099);

function waitForServer(port, timeoutMs = 20000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const ping = () => {
            http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
                res.resume();
                resolve();
            }).on('error', () => {
                if (Date.now() - start > timeoutMs) reject(new Error('timeout'));
                else setTimeout(ping, 200);
            });
        };
        ping();
    });
}

function apiRequest(port, method, apiPath, body) {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? JSON.stringify(body) : null;
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: apiPath,
            method,
            headers: payload ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            } : undefined,
        }, (res) => {
            let chunks = '';
            res.on('data', (chunk) => { chunks += chunk; });
            res.on('end', () => {
                try {
                    resolve({ status: res.statusCode, json: chunks ? JSON.parse(chunks) : null });
                } catch {
                    resolve({ status: res.statusCode, text: chunks });
                }
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

const MERMAID_AND_TEXT_DOC = [
    '# 打磨综合验证',
    '',
    '第一段用来进行划词选择与坐标稳定校验，请确保连续拖动选取文字。',
    '',
    '第二段位于更下方用来验证换区划词不会在旧坐标闪现后再跳动偏移。',
    '',
    '## 主题验证节',
    '',
    '```mermaid',
    'flowchart TD',
    '    A[开始处理] --> B[输出图表]',
    '```',
    '',
    '> [!NOTE]',
    '> 这是一条用于分享主题同步验证的提示块。',
    '',
    '- 一级列表项',
    '  - 二级列表项',
    '',
    '末尾包含 ==高亮文字== 与 <span data-draw="true" style="text-decoration: underline solid #007AFF;">划线文字</span>。',
    '',
    ...Array.from({ length: 18 }, (_, i) => `## 锚点第 ${i + 1} 节\n\n第 ${i + 1} 节测试正文字段落用于在不同视图宽度折行变化后验证切文返回的精确块级滚动锚点位置。`),
].join('\n');

async function main() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-polish-browser-'));
    fs.writeFileSync(path.join(dataDir, 'notepads.json'), JSON.stringify({
        notepads: [
            { id: 'note-polish', name: '打磨综合验证', pinned: true, createdAt: 1700000000000, updatedAt: 1700000200000, editCount: 2 },
            { id: 'note-second', name: '对照文档', pinned: true, createdAt: 1700000000000, updatedAt: 1700000100000, editCount: 1 },
        ],
    }, null, 2));
    fs.writeFileSync(path.join(dataDir, '打磨综合验证.txt'), MERMAID_AND_TEXT_DOC, 'utf8');
    fs.writeFileSync(path.join(dataDir, '对照文档.txt'), '# 对照文档\n\n首次打开应始终停在顶部。\n\n' + '占位段落。\n\n'.repeat(16), 'utf8');

    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
        cwd: ROOT,
        env: {
            ...process.env,
            NODE_ENV: 'test',
            PORT: String(PORT),
            WS_PORT: String(PORT + 1),
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            AUTH_SECRET: 'polish-fixes-browser-test-secret',
            SHARE_SECRET: 'polish-fixes-share-test-secret-0123456789abcdef',
            ENABLE_AI: 'false',
        },
        stdio: 'ignore',
    });

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
        await waitForServer(PORT);
        const baseUrl = `http://127.0.0.1:${PORT}`;
        const shareApi = await apiRequest(PORT, 'GET', '/api/share/note-polish');
        assert.equal(shareApi.status, 200);
        const sharePath = new URL(shareApi.json.shareUrl).pathname + new URL(shareApi.json.shareUrl).search;

        const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });
        const warmPage = await context.newPage();
        const pageErrors = [];
        warmPage.on('pageerror', (err) => pageErrors.push(err.message));

        await warmPage.goto(`${baseUrl}/?id=${encodeURIComponent('打磨综合验证')}`, { waitUntil: 'networkidle' });
        await warmPage.waitForSelector('#hybrid-editor .tiptap[contenteditable]', { timeout: 20000 });
        await warmPage.waitForSelector('#hybrid-editor .dumbpad-mermaid-render svg rect', { timeout: 25000 });

        // 验证自定义主题配色已替代 Mermaid 默认紫色，且 scroll-helper 居中落在 40px 留白间隙内
        const lightVisuals = await warmPage.evaluate(() => {
            const svg = document.querySelector('#hybrid-editor .dumbpad-mermaid-render svg');
            const rect = svg?.querySelector('.node rect');
            const edge = svg?.querySelector('path.flowchart-link');
            const renderBox = document.querySelector('#hybrid-editor .dumbpad-mermaid-render').getBoundingClientRect();
            const editorMain = document.querySelector('.editor-main').getBoundingClientRect();
            const scrollBtn = document.getElementById('scroll-helper').getBoundingClientRect();
            return {
                rectFill: rect ? getComputedStyle(rect).fill : '',
                edgeFill: edge ? getComputedStyle(edge).fill : '',
                leftGap: scrollBtn.left - renderBox.right,
                rightGap: editorMain.right - scrollBtn.right,
            };
        });
        assert.notEqual(lightVisuals.rectFill, 'rgb(236, 236, 255)', 'custom Mermaid base theme should override default purple fill');
        assert.equal(lightVisuals.edgeFill, 'none', 'Mermaid edge fill must stay none');
        assert(lightVisuals.leftGap >= 3 && lightVisuals.rightGap >= 3,
            `scroll-helper must sit inside right gutter without overlapping card border or divider: ${JSON.stringify(lightVisuals)}`);

        // 等待 250ms 防抖缓存与渲染快照落盘
        await warmPage.waitForTimeout(350);
        await warmPage.evaluate(() => {
            window.dispatchEvent(new Event('pagehide'));
        });
        await warmPage.waitForTimeout(100);

        const storedState = await warmPage.evaluate(() => ({
            snap: JSON.parse(localStorage.getItem('dumbpad_rendered_html_v1') || 'null'),
            startup: JSON.parse(localStorage.getItem('dumbpad_startup_cache_v1') || 'null'),
        }));
        const snapHtml = storedState.snap?.entries?.['note-polish']?.html || '';
        assert(snapHtml.includes('<svg') && snapHtml.includes('<style'),
            `saved rendered snapshot must retain Mermaid inline <style> inside <svg>; len=${snapHtml.length}`);
        assert(Boolean(storedState.startup?.notes?.['note-polish']),
            'startup cache must retain note-polish content before reload');
        await warmPage.close();

        /* --- 1. 刷新重开过程中 #boot-preview Mermaid 不黑块 & 无报错 --- */
        const page = await context.newPage();
        page.on('pageerror', (err) => pageErrors.push(err.message));
        let releaseEditorRoute = null;
        const editorRouteGate = new Promise((resolve) => {
            releaseEditorRoute = resolve;
        });
        let heldOnce = false;
        await page.route('**/vendor/tiptap/tiptap.bundle.js', async (route) => {
            if (!heldOnce) {
                heldOnce = true;
                await editorRouteGate;
            }
            await route.continue();
        });
        await page.goto(`${baseUrl}/?id=${encodeURIComponent('打磨综合验证')}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#boot-preview:not([hidden]) .dumbpad-mermaid-render svg rect', { timeout: 6000 }).catch(async (err) => {
            const diag = await page.evaluate((heldFlag) => {
                const bp = document.getElementById('boot-preview');
                const be = document.getElementById('boot-editor');
                const he = document.getElementById('hybrid-editor');
                const render = bp?.querySelector('.dumbpad-mermaid-render');
                const snap = JSON.parse(localStorage.getItem('dumbpad_rendered_html_v1') || 'null');
                const startup = JSON.parse(localStorage.getItem('dumbpad_startup_cache_v1') || 'null');
                const note = startup?.notes?.['note-polish']?.content;
                return {
                    bpHidden: bp?.hidden,
                    beHidden: be?.hidden,
                    heDisplay: he?.style?.display,
                    bpClass: bp?.className,
                    renderFound: Boolean(render),
                    snapEntry: snap?.entries?.['note-polish'] ? { sig: snap.entries['note-polish'].sig, theme: snap.entries['note-polish'].theme } : null,
                    noteLen: note?.length,
                    docTheme: document.documentElement.getAttribute('data-theme'),
                    heldFlag,
                };
            }, heldOnce);
            releaseEditorRoute();
            throw new Error(`${err.message} :: ${JSON.stringify(diag)}`);
        });
        const bootMermaidColors = await page.evaluate(() => {
            const bp = document.getElementById('boot-preview');
            const svg = bp?.querySelector('.dumbpad-mermaid-render svg');
            const rect = svg?.querySelector('g.node rect, g.node polygon, rect');
            const edge = svg?.querySelector('path.flowchart-link');
            return {
                bpHidden: bp?.hidden,
                hasStyle: Boolean(svg?.querySelector('style')),
                rectFill: rect ? getComputedStyle(rect).fill : '',
                edgeFill: edge ? getComputedStyle(edge).fill : '',
            };
        });
        releaseEditorRoute();
        assert.equal(bootMermaidColors.bpHidden, false, 'boot preview should stay unhidden while editor loads');
        assert.equal(bootMermaidColors.hasStyle, true, 'boot preview Mermaid SVG must preserve <style>');
        assert.notEqual(bootMermaidColors.rectFill, 'rgb(0, 0, 0)',
            `boot preview Mermaid node fill must not collapse to solid black: ${bootMermaidColors.rectFill}`);
        assert.equal(bootMermaidColors.edgeFill, 'none',
            `boot preview Mermaid flowchart-link fill must remain none: ${bootMermaidColors.edgeFill}`);
        await page.waitForSelector('#hybrid-editor .dumbpad-mermaid-render svg rect', { timeout: 20000 });

        /* --- 2. 划词选区菜单首帧坐标直接落定，不先在旧位闪现后再抖动偏移 --- */
        await page.evaluate(() => {
            const menu = document.querySelector('.tiptap-selection-menu');
            window.__smSamples = [];
            const recordSample = () => {
                if (!menu || getComputedStyle(menu).display === 'none') return;
                const r = menu.getBoundingClientRect();
                window.__smSamples.push({
                    visibility: getComputedStyle(menu).visibility,
                    measuring: menu.classList.contains('sm-measuring'),
                    settled: menu.classList.contains('sm-settled'),
                    styleLeft: parseFloat(menu.style.left),
                    styleTop: parseFloat(menu.style.top),
                    rectWidth: r.width,
                    rectHeight: r.height,
                });
            };
            window.__smObserver = new MutationObserver(recordSample);
            window.__smObserver.observe(menu, { attributes: true, attributeFilter: ['style', 'class'] });
        });

        const dragSelectParagraph = async (index) => {
            const box = await page.evaluate((idx) => {
                const p = document.querySelectorAll('#hybrid-editor .tiptap > p')[idx];
                const r = p.getBoundingClientRect();
                return { startX: r.left + 12, endX: r.left + Math.min(220, r.width - 12), y: r.top + r.height / 2 };
            }, index);
            await page.mouse.move(box.startX, box.y);
            await page.mouse.down();
            await page.mouse.move(box.endX, box.y, { steps: 6 });
            await page.mouse.up();
            await page.waitForSelector('.tiptap-selection-menu[style*="display: flex"]', { timeout: 5000 });
            await page.waitForTimeout(240);
        };

        await dragSelectParagraph(0);
        const firstSamples = await page.evaluate(() => {
            const out = window.__smSamples.slice();
            window.__smSamples.length = 0;
            return out;
        });
        const firstVisible = firstSamples.filter((s) => s.visibility === 'visible' && !s.measuring);
        assert(firstVisible.length >= 1, 'selection menu should reveal in visible state after measuring');
        const firstFinal = firstVisible[firstVisible.length - 1];
        assert(firstVisible.every((s) => s.styleLeft === firstFinal.styleLeft && s.styleTop === firstFinal.styleTop),
            `first menu open drifted across frames: ${JSON.stringify(firstVisible)}`);
        assert(firstFinal.rectHeight <= 56, `selection menu buttons must stay single row (got height=${firstFinal.rectHeight})`);

        // 换到第二段再次划词：绝不能先把菜单画在第一段的 top 上再偏移过来
        await dragSelectParagraph(1);
        const secondSamples = await page.evaluate(() => {
            const out = window.__smSamples.slice();
            window.__smSamples.length = 0;
            return out;
        });
        const secondVisible = secondSamples.filter((s) => s.visibility === 'visible' && !s.measuring);
        assert(secondVisible.length >= 1, 'second selection must reveal visible menu');
        const secondFinal = secondVisible[secondVisible.length - 1];
        assert(Math.abs(secondFinal.styleTop - firstFinal.styleTop) > 20, 'second paragraph should place menu at a distinct vertical spot');
        assert(secondVisible.every((s) => s.styleLeft === secondFinal.styleLeft && s.styleTop === secondFinal.styleTop),
            `second menu open flashed at stale position before settling: ${JSON.stringify(secondVisible)}`);

        // 清空选区收起菜单
        await page.keyboard.press('Escape');
        await page.waitForTimeout(60);

        /* --- 3. Toast 入场/退场过渡曲线与平滑离场类校验 --- */
        const toastProbe = await page.evaluate(async () => {
            const el = window.toaster.show('已平滑保存', 'success', false, 2000);
            const syncHasShow = el.classList.contains('show');
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const shownHasClass = el.classList.contains('show');
            await new Promise((r) => setTimeout(r, 90));
            const enterMidOpacity = parseFloat(getComputedStyle(el).opacity);
            await new Promise((r) => setTimeout(r, 220));
            const settledOpacity = parseFloat(getComputedStyle(el).opacity);
            const shownTransition = getComputedStyle(el).transitionTimingFunction;
            el.click();
            const leavingHasClass = el.classList.contains('toast-leaving') && !el.classList.contains('show');
            await new Promise((r) => setTimeout(r, 75));
            const midOpacity = parseFloat(getComputedStyle(el).opacity);
            const stillMountedAt110ms = el.isConnected;
            await new Promise((r) => setTimeout(r, 340));
            const removedAfterExit = !el.isConnected;
            return { syncHasShow, shownHasClass, enterMidOpacity, settledOpacity, shownTransition, leavingHasClass, midOpacity, stillMountedAt110ms, removedAfterExit };
        });
        assert.equal(toastProbe.syncHasShow, false, 'toast must commit hidden initial frame before toggling .show');
        assert.equal(toastProbe.shownHasClass, true, 'toast must enter .show on animation frame');
        assert(toastProbe.enterMidOpacity > 0.05 && toastProbe.enterMidOpacity <= 1,
            `toast should animate smoothly on enter (enterMidOpacity=${toastProbe.enterMidOpacity})`);
        assert(toastProbe.settledOpacity >= 0.99, `toast must reach full opacity (settled=${toastProbe.settledOpacity})`);
        assert.equal(toastProbe.leavingHasClass, true, 'toast must switch to .toast-leaving on dismiss');
        assert.equal(toastProbe.stillMountedAt110ms, true, 'toast should remain mounted smoothly during exit fade');
        assert(toastProbe.midOpacity > 0.05 && toastProbe.midOpacity < 0.98,
            `toast should glide softly instead of cliff-vanishing (midOpacity=${toastProbe.midOpacity})`);
        assert.equal(toastProbe.removedAfterExit, true, 'toast should detach after exit transition');

        /* --- 4. 分享界面跟随主题设置变化（同源浏览器 + 无状态外部访客双路径） --- */
        // 在主应用切换深色并在设置面板选用「海盐研读」Preset + 保存
        await page.click('#settings-button');
        await page.waitForSelector('#settings-modal.visible', { timeout: 5000 });
        await page.click('#theme-toggle');
        await page.click('[data-settings-tab="appearance"]');
        await page.click('[data-appearance-bundle="calm-study"]');
        await page.click('#settings-save');
        await page.waitForTimeout(250);

        const mainAppState = await page.evaluate(() => ({
            theme: document.documentElement.getAttribute('data-theme'),
            primary: getComputedStyle(document.documentElement).getPropertyValue('--primary-color').trim(),
            headingStyle: document.documentElement.getAttribute('data-heading-style'),
            calloutStyle: document.documentElement.getAttribute('data-callout-style'),
            listStyle: document.documentElement.getAttribute('data-list-style'),
        }));
        assert.equal(mainAppState.theme, 'dark');
        assert.equal(mainAppState.headingStyle, 'bookmark');
        assert.equal(mainAppState.calloutStyle, 'tint');
        assert.equal(mainAppState.listStyle, 'guide');

        // 4a. 同源上下文打开分享链接：应直接跟随深色 + 海盐蓝预设
        const sameBrowserSharePage = await context.newPage();
        sameBrowserSharePage.on('pageerror', (err) => pageErrors.push(`share-same: ${err.message}`));
        await sameBrowserSharePage.goto(`${baseUrl}${sharePath}`, { waitUntil: 'domcontentloaded' });
        const sameShareAttrs = await sameBrowserSharePage.evaluate(() => ({
            theme: document.documentElement.getAttribute('data-theme'),
            accent: document.documentElement.getAttribute('data-accent'),
            headingStyle: document.documentElement.getAttribute('data-heading-style'),
            calloutStyle: document.documentElement.getAttribute('data-callout-style'),
            listStyle: document.documentElement.getAttribute('data-list-style'),
            primary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toUpperCase(),
        }));
        assert.equal(sameShareAttrs.theme, 'dark');
        assert.equal(sameShareAttrs.accent, 'blue');
        assert.equal(sameShareAttrs.headingStyle, 'bookmark');
        assert.equal(sameShareAttrs.calloutStyle, 'tint');
        assert.equal(sameShareAttrs.listStyle, 'guide');
        assert.equal(sameShareAttrs.primary, '#60A5FA');

        // 4b. 全新无缓存/无 Cookie 的外部访客上下文打开分享链接：SSR 亦必须携带同一主题设置
        const externalContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
        const externalSharePage = await externalContext.newPage();
        externalSharePage.on('pageerror', (err) => pageErrors.push(`share-ext: ${err.message}`));
        await externalSharePage.goto(`${baseUrl}${sharePath}`, { waitUntil: 'domcontentloaded' });
        const extShareAttrs = await externalSharePage.evaluate(() => ({
            theme: document.documentElement.getAttribute('data-theme'),
            accent: document.documentElement.getAttribute('data-accent'),
            headingStyle: document.documentElement.getAttribute('data-heading-style'),
            calloutStyle: document.documentElement.getAttribute('data-callout-style'),
            listStyle: document.documentElement.getAttribute('data-list-style'),
            primary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toUpperCase(),
        }));
        assert.deepEqual(extShareAttrs, sameShareAttrs, 'external viewer must inherit saved share theme from server');

        // 页内切换浅色时强调色需自动切至海盐蓝浅色值 #2563EB
        await externalSharePage.click('#theme-btn');
        const toggledShareAttrs = await externalSharePage.evaluate(() => ({
            theme: document.documentElement.getAttribute('data-theme'),
            primary: getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toUpperCase(),
        }));
        assert.equal(toggledShareAttrs.theme, 'light');
        assert.equal(toggledShareAttrs.primary, '#2563EB');

        await externalContext.close();
        await sameBrowserSharePage.close();

        /* --- 5. 深色+海盐蓝模式下 Mermaid 自动重绘匹配主题配色 --- */
        await page.waitForTimeout(300);
        const darkMermaidColors = await page.evaluate(() => {
            const svg = document.querySelector('#hybrid-editor .dumbpad-mermaid-render svg');
            const rect = svg?.querySelector('.node rect');
            const edge = svg?.querySelector('path.flowchart-link');
            return {
                hasStyle: Boolean(svg?.querySelector('style')),
                rectFill: rect ? getComputedStyle(rect).fill : '',
                edgeFill: edge ? getComputedStyle(edge).fill : '',
            };
        });
        assert.equal(darkMermaidColors.hasStyle, true, 'dark-mode Mermaid SVG must retain <style>');
        assert.notEqual(darkMermaidColors.rectFill, 'rgb(0, 0, 0)', 'dark-mode Mermaid rect must not be solid black');
        assert.equal(darkMermaidColors.edgeFill, 'none', 'dark-mode Mermaid edge fill must remain none');

        /* --- 6. 文档滚动位置记忆：即时切换、未读重置、跨宽度重排切回精确锁定同一标题 --- */
        await page.setViewportSize({ width: 1440, height: 860 });
        await page.waitForTimeout(150);
        const savedScrollState = await page.evaluate(() => {
            const scroller = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            const heading = Array.from(document.querySelectorAll('#hybrid-editor .tiptap h2'))
                .find((el) => el.textContent.includes('锚点第 12 节'));
            scroller.scrollTop = scroller.scrollTop + (heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - 22;
            return {
                top: scroller.scrollTop,
                offset: Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
            };
        });
        // 立即切换至从未打开过的「对照文档」，不等待 180ms 滚动防抖
        await page.click('#directory-tree .dir-item[data-id="note-second"] >> visible=true');
        await page.waitForTimeout(280);
        const untouchedNoteTop = await page.evaluate(
            () => document.querySelector('#hybrid-editor .vditor-wysiwyg')?.scrollTop ?? -1
        );
        assert(untouchedNoteTop <= 2, `unvisited note must reset scrollTop to 0 (got ${untouchedNoteTop})`);

        // 缩窄视口使正文折行变高，再切回「打磨综合验证」验证块级锚点零漂移
        await page.setViewportSize({ width: 1150, height: 860 });
        await page.waitForTimeout(120);
        await page.click('#directory-tree .dir-item[data-id="note-polish"] >> visible=true');
        await page.waitForSelector('#hybrid-editor .dumbpad-mermaid-render svg rect', { timeout: 20000 });
        await page.waitForTimeout(400);
        const returnedScrollState = await page.evaluate(() => {
            const scroller = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            const heading = Array.from(document.querySelectorAll('#hybrid-editor .tiptap h2'))
                .find((el) => el.textContent.includes('锚点第 12 节'));
            return {
                top: scroller.scrollTop,
                offset: Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top),
            };
        });
        assert(Math.abs(returnedScrollState.offset - savedScrollState.offset) <= 3,
            `anchored scroll drifted after rewrap switch: saved=${JSON.stringify(savedScrollState)}, returned=${JSON.stringify(returnedScrollState)}`);

        /* --- 7. 移动端 390×844：即时草稿样式就绪、侧栏新建不隐藏悬浮栏、删除按钮接线、caret 自愈 --- */
        const mobileContext = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
        });
        const mobilePage = await mobileContext.newPage();
        mobilePage.on('pageerror', (err) => pageErrors.push(`mobile: ${err.message}`));
        await mobilePage.goto(`${baseUrl}/#today`, { waitUntil: 'domcontentloaded' });
        await mobilePage.waitForSelector('#today-drafts-view .today-drafts-sheet', { state: 'visible', timeout: 15000 });
        const todayStylesState = await mobilePage.evaluate(() => {
            const sheet = document.querySelector('#today-drafts-view .today-drafts-sheet');
            const style = sheet ? getComputedStyle(sheet) : null;
            return {
                ready: document.documentElement.dataset.todayDraftsStylesReady,
                visibility: style?.visibility,
                borderRadius: style?.borderRadius,
                minHeight: parseFloat(style?.minHeight || '0'),
            };
        });
        assert.equal(todayStylesState.ready, 'true', 'mobile #today must resolve todayDraftsStylesReady=true');
        assert.equal(todayStylesState.visibility, 'visible', 'mobile #today sheet must become visible once styles ready');
        assert(parseFloat(todayStylesState.borderRadius || '0') > 0 && todayStylesState.minHeight >= 300,
            `today-drafts.css must be applied (${JSON.stringify(todayStylesState)})`);

        await mobilePage.fill('#today-drafts-input', '移动端即时草稿 Toast 验证');
        await mobilePage.click('#today-drafts-submit');
        await mobilePage.waitForFunction(
            () => [...document.querySelectorAll('#toast-container .toast')].some((el) => el.textContent.includes('已保存草稿')),
            null,
            { timeout: 5000 }
        );

        await mobilePage.goto(`${baseUrl}/#editor`, { waitUntil: 'domcontentloaded' });
        await mobilePage.waitForSelector('#hybrid-editor .tiptap', { timeout: 20000 });
        await mobilePage.waitForFunction(
            () => document.documentElement.dataset.appReady === 'true',
            null,
            { timeout: 15000 }
        );

        await mobilePage.click('#mobile-menu-toggle');
        await mobilePage.waitForFunction(() => document.body.classList.contains('mobile-sidebar-open'), null, { timeout: 5000 });
        await mobilePage.evaluate(() => {
            const btn = document.querySelector('#directory-tree .item-more-btn[data-id="note-second"]');
            const wrapper = btn?.closest('.sidebar-item-wrapper');
            wrapper?.classList.add('show-actions');
        });
        await mobilePage.click('#directory-tree .item-more-btn[data-id="note-second"]');
        await mobilePage.waitForSelector('#coauthor-doc-menu:not([hidden]) [data-doc-quick="rename"]', { timeout: 5000 });
        await mobilePage.click('#coauthor-doc-menu [data-doc-quick="rename"]');
        await mobilePage.waitForSelector('#rename-modal.visible', { timeout: 5000 });
        await mobilePage.click('#rename-cancel');
        await mobilePage.waitForFunction(() => {
            const fab = document.querySelector('.floating-actions');
            return !document.body.classList.contains('mobile-sidebar-open')
                && parseFloat(getComputedStyle(fab).opacity) >= 0.99;
        }, null, { timeout: 3000 });
        const mobileFabAfterSidebarRename = await mobilePage.evaluate(() => {
            const fab = document.querySelector('.floating-actions');
            const style = fab ? getComputedStyle(fab) : null;
            return {
                sidebarOpenClass: document.body.classList.contains('mobile-sidebar-open'),
                opacity: style?.opacity,
                pointerEvents: style?.pointerEvents,
            };
        });
        assert.equal(mobileFabAfterSidebarRename.sidebarOpenClass, false,
            'renaming notepad from mobile sidebar must clear body.mobile-sidebar-open');
        assert(parseFloat(mobileFabAfterSidebarRename.opacity) >= 0.99,
            `floating actions must stay visible after sidebar rename (got ${mobileFabAfterSidebarRename.opacity})`);
        assert.notEqual(mobileFabAfterSidebarRename.pointerEvents, 'none');

        await mobilePage.evaluate(() => {
            document.querySelector('#hybrid-editor .tiptap')?.classList.add('ProseMirror-hideselection');
        });
        await mobilePage.tap('#hybrid-editor .tiptap p');
        await mobilePage.waitForTimeout(120);
        const mobileCaretCheck = await mobilePage.evaluate(() => {
            const tm = document.querySelector('#hybrid-editor .tiptap');
            return {
                hasHideSelection: tm?.classList.contains('ProseMirror-hideselection'),
                inputmode: tm?.getAttribute('inputmode') ?? null,
                caretColor: tm ? getComputedStyle(tm).caretColor : '',
            };
        });
        assert.equal(mobileCaretCheck.hasHideSelection, false, 'stale ProseMirror-hideselection must clear on mobile tap/focus');
        assert.equal(mobileCaretCheck.inputmode, null, 'plain tap must unlock inputmode=none for mobile keyboard');
        assert.notEqual(mobileCaretCheck.caretColor, 'rgba(0, 0, 0, 0)', 'caret-color must never stay transparent after recovery');
        await mobilePage.evaluate(() => document.querySelector('#hybrid-editor .tiptap')?.blur?.());

        await mobilePage.click('#mobile-menu-toggle');
        await mobilePage.waitForFunction(() => document.body.classList.contains('mobile-sidebar-open'), null, { timeout: 5000 });
        await mobilePage.evaluate(() => {
            const btn = document.querySelector('#directory-tree .item-more-btn[data-id="note-second"]');
            const wrapper = btn?.closest('.sidebar-item-wrapper');
            wrapper?.classList.add('show-actions');
        });
        await mobilePage.click('#directory-tree .item-more-btn[data-id="note-second"]');
        await mobilePage.waitForSelector('#coauthor-doc-menu:not([hidden]) [data-doc-delete]', { timeout: 5000 });
        await mobilePage.click('#coauthor-doc-menu [data-doc-delete]');
        await mobilePage.waitForFunction(
            () => [...document.querySelectorAll('.undo-snackbar')].some((el) => el.textContent.includes('已删除')),
            null,
            { timeout: 5000 }
        );
        const modalShown = await mobilePage.evaluate(() => document.getElementById('delete-modal')?.classList.contains('visible') === true);
        assert.equal(modalShown, false, 'reversible notepad delete must use Undo Snackbar instead of #delete-modal');
        if (await mobilePage.evaluate(() => document.body.classList.contains('mobile-sidebar-open'))) {
            await mobilePage.mouse.click(365, 400);
        }
        await mobilePage.waitForFunction(() => {
            const fab = document.querySelector('.floating-actions');
            return !document.body.classList.contains('mobile-sidebar-open')
                && parseFloat(getComputedStyle(fab).opacity) >= 0.99;
        }, null, { timeout: 3000 });
        const mobileFabAfterSidebarDelete = await mobilePage.evaluate(() => {
            const fab = document.querySelector('.floating-actions');
            const style = fab ? getComputedStyle(fab) : null;
            return {
                sidebarOpenClass: document.body.classList.contains('mobile-sidebar-open'),
                opacity: style?.opacity,
            };
        });
        assert.equal(mobileFabAfterSidebarDelete.sidebarOpenClass, false,
            'deleting notepad from mobile sidebar must clear body.mobile-sidebar-open');
        assert(parseFloat(mobileFabAfterSidebarDelete.opacity) >= 0.99,
            `floating actions must stay visible after sidebar delete (got ${mobileFabAfterSidebarDelete.opacity})`);
        await mobileContext.close();

        assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`);
        console.log('Polish fixes real Chrome regression passed (100%)');
    } finally {
        await browser.close();
        child.kill('SIGTERM');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
