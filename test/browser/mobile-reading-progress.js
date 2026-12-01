/**
 * 移动端 / PWA 阅读模式顶部阅读进度条真机回归（Chrome + Playwright）：
 * - 390×844 触控视口下进入阅读模式，验证进度条仅绑定 `.reading-content`；
 * - 顶部 0% -> 滑动过程（包含 Headroom 收起 `<header>` 跨越 y > 96）连续平滑无跳变 ->
 *   `.reading-content` 底部对齐视口底沿即达 100% -> 反向滑回实时回退至 0%；
 * - 短内容默认隐藏、退出阅读模式隐藏、切 Thoughts 隐藏、1440×900 桌面端隐藏、
 *   冷重启 `#boot-preview` 0ms 阅读态正常渲染且无 console/pageerror。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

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
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10096);

function waitForServer(port, timeoutMs = 20000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const ping = () => {
            http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
                res.resume();
                resolve();
            }).on('error', () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error(`Server failed to respond on port ${port} within ${timeoutMs}ms`));
                } else {
                    setTimeout(ping, 200);
                }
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

const LONG_MARKDOWN = [
    '# 移动端阅读进度测试长文',
    '',
    '这是长文开篇导读段落，用来测量阅读起点贴合固定头部底沿时的 0% 基准位置。',
    '',
    ...Array.from({ length: 48 }, (_, idx) => (
        `## 第 ${idx + 1} 节\n\n第 ${idx + 1} 段较长的正文内容：用来确保在 390x844 移动端屏幕下有充分的纵向滚动行程，并经过 Headroom 隐藏阈值（y > 96）进行平滑测量。`
    )),
    '',
    '长文正文到此结束（底沿之后仍有 .vditor-wysiwyg padding 与 .article-meta）。',
].join('\n\n');

const SHORT_MARKDOWN = [
    '# 短内容文章',
    '',
    '只有两句话的短文，高度明显小于移动端一屏，不应显示顶部阅读进度条。',
].join('\n\n');

async function readProgressState(page) {
    return page.evaluate(() => {
        const bar = document.getElementById('reading-progress-bar');
        const fill = bar?.querySelector('.reading-progress-fill');
        const header = document.querySelector('header');
        const content = Array.from(document.querySelectorAll('.reading-content')).find((el) => {
            const shell = el.closest('.hybrid-editor, .boot-preview');
            return shell && !shell.hidden && shell.style.display !== 'none';
        });
        const barStyle = bar ? getComputedStyle(bar) : null;
        const fillRect = fill ? fill.getBoundingClientRect() : null;
        const barRect = bar ? bar.getBoundingClientRect() : null;
        const headerRect = header ? header.getBoundingClientRect() : null;
        const contentRect = content ? content.getBoundingClientRect() : null;
        const match = fill?.style.transform?.match(/scaleX\(([^)]+)\)/);
        const scaleX = match ? Number(match[1]) : null;
        return {
            scrollY: window.scrollY,
            viewportHeight: window.innerHeight,
            viewportWidth: window.innerWidth,
            readingMode: document.body.classList.contains('reading-mode-active'),
            headroomHidden: document.body.classList.contains('reading-headroom-hidden'),
            hasBar: Boolean(bar),
            barHidden: bar ? bar.hidden : true,
            barDisplay: barStyle ? barStyle.display : 'none',
            barTop: barRect ? Math.round(barRect.top * 10) / 10 : null,
            barHeight: barRect ? Math.round(barRect.height * 10) / 10 : null,
            barWidth: barRect ? Math.round(barRect.width) : null,
            fillWidth: fillRect ? Math.round(fillRect.width * 10) / 10 : null,
            scaleX,
            datasetProgress: bar?.dataset?.progress ?? null,
            headerBottom: headerRect ? Math.round(headerRect.bottom) : null,
            headerStaticBottom: header ? (header.offsetTop + header.offsetHeight) : 0,
            contentTop: contentRect ? Math.round(contentRect.top * 10) / 10 : null,
            contentBottom: contentRect ? Math.round(contentRect.bottom * 10) / 10 : null,
            contentHeight: contentRect ? Math.round(contentRect.height * 10) / 10 : null,
            metaBottom: document.querySelector('.article-meta')?.getBoundingClientRect().bottom ?? null,
        };
    });
}

(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-reading-prog-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            WS_PORT: String(PORT + 1),
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            NODE_ENV: 'test',
        },
        stdio: 'ignore',
    });

    let browser;
    const results = [];
    const check = (name, ok, detail) => {
        results.push({ name, ok, detail });
    };

    try {
        await waitForServer(PORT);

        const createdLong = await apiRequest(PORT, 'POST', '/api/notepads', { name: '长文阅读进度' });
        assert.equal(createdLong.status, 200);
        const longId = createdLong.json.id;
        const savedLong = await apiRequest(PORT, 'POST', `/api/notes/${encodeURIComponent(longId)}`, { content: LONG_MARKDOWN });
        assert.equal(savedLong.status, 200);

        const createdShort = await apiRequest(PORT, 'POST', '/api/notepads', { name: '短文阅读进度' });
        assert.equal(createdShort.status, 200);
        const shortId = createdShort.json.id;
        const savedShort = await apiRequest(PORT, 'POST', `/api/notes/${encodeURIComponent(shortId)}`, { content: SHORT_MARKDOWN });
        assert.equal(savedShort.status, 200);

        browser = await chromium.launch({ channel: 'chrome', headless: true });

        const context = await browser.newContext({
            viewport: { width: 390, height: 844 },
            hasTouch: true,
            isMobile: true,
        });
        const page = await context.newPage();
        const pageErrors = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));

        await page.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(longId)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#hybrid-editor .tiptap.reading-content');
        await page.waitForTimeout(300);

        const editState = await readProgressState(page);
        check('默认编辑模式下进度条隐藏', editState.barHidden === true && editState.barDisplay === 'none', editState);
        check('.reading-content 不包含页脚元数据 (.article-meta)', await page.evaluate(() => {
            const rc = document.querySelector('#hybrid-editor .reading-content');
            return Boolean(rc && !rc.querySelector('.article-meta'));
        }), true);

        // 进入阅读模式
        await page.click('#toggle-reading-mode');
        await page.waitForTimeout(250);

        const topState = await readProgressState(page);
        check('移动端阅读模式显示顶部进度条（y=0）',
            topState.readingMode && !topState.barHidden && topState.barDisplay !== 'none'
            && topState.barTop === 0 && topState.barWidth === 390 && topState.scaleX === 0,
            topState);

        // 连续向下滚动测试：覆盖 Headroom 收起前 (y=75) 与收起后 (y=160, y=320)，确认零跳变
        const scrollAndRead = async (y) => {
            await page.evaluate((targetY) => window.scrollTo(0, targetY), y);
            await page.waitForTimeout(180);
            return readProgressState(page);
        };

        const s75 = await scrollAndRead(75);
        const s160 = await scrollAndRead(160);
        const s320 = await scrollAndRead(320);

        // 验证 Headroom 确实收起了 header
        check('向下滚动后 Headroom 收起固定头部（header 移出视口）',
            s320.headroomHidden && s320.headerBottom < 0 && !s320.barHidden && s320.barTop === 0,
            { s75HeaderBottom: s75.headerBottom, s320 });

        // 验证从 s75 -> s160 -> s320 的比例完全符合 (staticOffset - rect.top) 线性递增（绝不跳变！）
        const stepJumpOk = s75.scaleX !== null && s160.scaleX !== null && s320.scaleX !== null
            && s75.scaleX < s160.scaleX && s160.scaleX < s320.scaleX
            && Math.abs((s160.scaleX - s75.scaleX) - ((160 - 75) / (s320.contentHeight - (844 - s320.headerStaticBottom)))) < 0.025;
        check('Headroom 收起前后进度条保持线性连续无跳变', stepJumpOk, { s75, s160, s320 });

        // 滚动到 .reading-content 底部恰好到达视口底部时应刚好 100%
        const exactBottomScrollY = await page.evaluate(() => {
            const content = Array.from(document.querySelectorAll('.reading-content')).find((el) => {
                const shell = el.closest('.hybrid-editor, .boot-preview');
                return shell && !shell.hidden && shell.style.display !== 'none';
            });
            const rect = content.getBoundingClientRect();
            return Math.max(0, Math.round(window.scrollY + rect.bottom - window.innerHeight));
        });
        const atContentBottom = await scrollAndRead(exactBottomScrollY);
        check('.reading-content 底部到达视口底沿时进度精确到达 100%',
            atContentBottom.scaleX >= 0.99 && atContentBottom.scaleX <= 1 && atContentBottom.datasetProgress === '100',
            atContentBottom);

        // 继续滚到页面最底端（含 .article-meta / 底部留白），进度保持钳制 100%
        const atPageEnd = await scrollAndRead(exactBottomScrollY + 400);
        check('继续下滑超出 .reading-content 底沿后钳制在 100%',
            atPageEnd.scaleX === 1 && atPageEnd.datasetProgress === '100',
            atPageEnd);

        // 反向向上滚动验证实时回退
        const midY = Math.round(exactBottomScrollY * 0.5);
        const sMidBack = await scrollAndRead(midY);
        const sZeroBack = await scrollAndRead(0);
        check('反向向上滚动实时回退并回到 0%',
            sMidBack.scaleX > 0.35 && sMidBack.scaleX < 0.65 && sZeroBack.scaleX === 0 && sZeroBack.datasetProgress === '0',
            { sMidBack, sZeroBack });

        // 测试 screenshot 保存（仅当设定 DUMBPAD_SAVE_SCREENSHOTS 时保存用于人工视觉检查）
        if (process.env.DUMBPAD_SAVE_SCREENSHOTS) {
            const scratchDir = process.env.DUMBPAD_SAVE_SCREENSHOTS;
            fs.mkdirSync(scratchDir, { recursive: true });
            await scrollAndRead(0);
            await page.screenshot({ path: path.join(scratchDir, 'mobile-progress-top.png') });
            await scrollAndRead(Math.round(exactBottomScrollY * 0.5));
            await page.waitForTimeout(250);
            await page.screenshot({ path: path.join(scratchDir, 'mobile-progress-headroom.png') });
        }

        // 切至短内容文章 -> 默认隐藏
        await page.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(shortId)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#hybrid-editor .tiptap.reading-content');
        await page.waitForTimeout(300);
        const shortState = await readProgressState(page);
        check('短内容（height <= viewportHeight）默认隐藏进度条',
            shortState.readingMode && shortState.contentHeight <= shortState.viewportHeight
            && shortState.barHidden === true && shortState.barDisplay === 'none',
            shortState);

        // 切回长文并检查工作区隔离（Thoughts 隐藏）与冷启动 #boot-preview 路径
        await page.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(longId)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('#hybrid-editor .tiptap.reading-content');
        await page.waitForTimeout(300);
        const warmBootReload = await readProgressState(page);
        const warmExpectedRatio = Math.min(1, Math.max(0,
            (warmBootReload.headerStaticBottom - warmBootReload.contentTop)
            / (warmBootReload.contentHeight - (warmBootReload.viewportHeight - warmBootReload.headerStaticBottom))
        ));
        check('阅读态刷新冷启动后长文正常恢复顶部进度条',
            warmBootReload.readingMode && !warmBootReload.barHidden && warmBootReload.scaleX !== null
            && Math.abs(warmBootReload.scaleX - warmExpectedRatio) < 0.02,
            { warmBootReload, warmExpectedRatio });

        await page.evaluate(() => { window.location.hash = 'thoughts'; });
        await page.waitForTimeout(350);
        const thoughtsState = await readProgressState(page);
        check('切换至 Thoughts 工作区时阅读进度条隐藏',
            thoughtsState.barHidden === true && thoughtsState.barDisplay === 'none',
            thoughtsState);

        await page.evaluate(() => { window.location.hash = ''; });
        await page.waitForTimeout(350);
        const backEditorState = await readProgressState(page);
        check('返回文章工作区后阅读进度条自动恢复',
            !backEditorState.barHidden && backEditorState.barDisplay !== 'none',
            backEditorState);

        // 桌面视口 1440×900 必须完全隐藏
        await page.setViewportSize({ width: 1440, height: 900 });
        await page.waitForTimeout(250);
        const desktopState = await readProgressState(page);
        check('桌面端（>= 768px）即使处于阅读模式也隐藏顶部进度条',
            desktopState.barHidden === true && desktopState.barDisplay === 'none',
            desktopState);

        // 退出阅读模式清理
        await page.click('#toggle-reading-mode');
        await page.waitForTimeout(200);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(200);
        const editAfterExit = await readProgressState(page);
        check('退出阅读模式后隐藏进度条', editAfterExit.barHidden === true, editAfterExit);

        check('运行期间零未捕获 JS 页面异常', pageErrors.length === 0, pageErrors);
    } finally {
        await browser?.close().catch(() => {});
        server.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }

    let failed = 0;
    for (const item of results) {
        console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.name}${!item.ok ? ` :: ${JSON.stringify(item.detail)}` : ''}`);
        if (!item.ok) failed += 1;
    }
    if (failed > 0) {
        console.error(`\n${failed} mobile-reading-progress browser check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll mobile-reading-progress browser checks passed.');
})();
