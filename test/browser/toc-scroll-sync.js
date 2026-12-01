/**
 * PC 端、平板抽屉端与移动端长文章目录双向跟随真机回归（Chrome + Playwright）：
 * 1) PC 端（1280×800）：向下/向上滚动长文章时，高亮章节推进，且 #article-toc-list
 *    自身滚动跟随使当前高亮条目始终处于侧栏可视区内；手动浏览目录且停留在同一节时不抢滚；
 *    折叠右栏后继续滚动再重新展开右栏，目录自动滚动定位到当前章节；
 * 2) 移动端（390×844）：从顶部 `第 1` 节滑至中后段及文末，window 整页滚动实时推进
 *    `.toc-item.active`（不再因 `.vditor-wysiwyg` 随页面滚走而被数学抵消死锁），
 *    点开右侧目录抽屉时 `#article-toc-list` 自动滚动至当前高亮章节；反向滚回顶部后高亮与
 *    目录位置同步归位；
 * 3) 平板端（820×1024）：打开右侧抽屉同样能随滚动同步高亮与自动定位，零 JS 页面异常。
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
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10097);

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

const LONG_TOC_MARKDOWN = [
    '# 目录同步总纲',
    '',
    '开篇引言段落，占据足够首屏高度以确保第 1 章位于首屏下方或靠近阅读起始线。',
    '',
    ...Array.from({ length: 42 }, (_, idx) => [
        `## 第 ${idx + 1} 章 目录定位章节示例`,
        '',
        `第 ${idx + 1} 章第一段正文，填充纵向内容验证滚动探针与目录侧栏联动效果。`,
        '',
        `第 ${idx + 1} 章第二段正文，持续增加文章与目录高度确保超出视口边界。`,
    ].join('\n\n')),
].join('\n\n');

async function readTocState(page) {
    return page.evaluate(() => {
        const list = document.getElementById('article-toc-list');
        const active = list?.querySelector('.toc-item.active');
        const listRect = list?.getBoundingClientRect();
        const activeRect = active?.getBoundingClientRect();
        const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
        return {
            wyScrollTop: wy ? Math.round(wy.scrollTop) : 0,
            winScrollY: Math.round(window.scrollY),
            listScrollTop: list ? Math.round(list.scrollTop) : 0,
            listClientH: list ? Math.round(list.clientHeight) : 0,
            listScrollH: list ? Math.round(list.scrollHeight) : 0,
            activeText: active?.querySelector('.toc-item-text')?.textContent?.trim() || null,
            activeInView: (activeRect && listRect && listRect.height > 0)
                ? (activeRect.top >= listRect.top - 1 && activeRect.bottom <= listRect.bottom + 1)
                : false,
        };
    });
}

(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-toc-sync-'));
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
    const check = (name, ok, detail) => results.push({ name, ok, detail });

    try {
        await waitForServer(PORT);
        const created = await apiRequest(PORT, 'POST', '/api/notepads', { name: '长目录双向跟随' });
        assert.equal(created.status, 200);
        const id = created.json.id;
        const saved = await apiRequest(PORT, 'POST', `/api/notes/${encodeURIComponent(id)}`, { content: LONG_TOC_MARKDOWN });
        assert.equal(saved.status, 200);

        browser = await chromium.launch({ channel: 'chrome', headless: true });
        const errors = [];

        // 1. PC 端 (1280×800)
        const pc = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        pc.on('pageerror', (e) => errors.push(`pc:${e.message}`));
        await pc.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
        await pc.waitForSelector('#article-toc-list .toc-item.active');
        await pc.waitForTimeout(300);

        const pcTop = await readTocState(pc);
        check('PC 初始处于总纲/第 1 章区域且目录不溢出偏移',
            pcTop.activeText === '目录同步总纲' && pcTop.listScrollTop === 0 && pcTop.listScrollH > pcTop.listClientH,
            pcTop);

        // 滚到 72% 处 -> 高亮跳至后面章节，且 #article-toc-list 跟随滚动使高亮项在视区内
        await pc.evaluate(() => {
            const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            wy.scrollTop = Math.round(wy.scrollHeight * 0.72);
        });
        await pc.waitForTimeout(250);
        const pcDown = await readTocState(pc);
        check('PC 向下滚动文章后目录高亮前进且目录列表自动跟随至可视区内',
            pcDown.activeText && !pcDown.activeText.includes('总纲') && pcDown.listScrollTop > 100 && pcDown.activeInView,
            pcDown);

        // 在同一节内手动滚动目录浏览顶部，再微调文章滚动不触发章节切换时不得抢回目录滚动
        await pc.evaluate(() => {
            const list = document.getElementById('article-toc-list');
            list.scrollTop = 0;
            const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            wy.scrollTop += 4;
        });
        await pc.waitForTimeout(150);
        const pcManualBrowse = await readTocState(pc);
        check('PC 手动滚动目录并在同节内微滚文章时不抢夺目录位置',
            pcManualBrowse.listScrollTop === 0,
            pcManualBrowse);

        // 滚回顶部 -> 高亮退回总纲，目录列表同步滚回 0
        await pc.evaluate(() => {
            const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            wy.scrollTop = 0;
        });
        await pc.waitForTimeout(250);
        const pcBack = await readTocState(pc);
        check('PC 滚回文首时高亮与目录位置同步回到顶部',
            pcBack.activeText === '目录同步总纲' && pcBack.listScrollTop === 0 && pcBack.activeInView,
            pcBack);

        // 折叠右栏 -> 滚到后半段 -> 重新展开右栏 -> 必须立即滚动对齐高亮章节
        await pc.click('#toggle-sidebar-right');
        await pc.waitForTimeout(200);
        await pc.evaluate(() => {
            const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            wy.scrollTop = Math.round(wy.scrollHeight * 0.75);
        });
        await pc.waitForTimeout(200);
        await pc.click('#toggle-sidebar-right');
        await pc.waitForTimeout(250);
        const pcReopened = await readTocState(pc);
        check('PC 折叠右栏滚动后重开右栏，目录自动滚动使当前高亮项居中可见',
            pcReopened.listScrollTop > 100 && pcReopened.activeInView,
            pcReopened);

        // 2. 移动端 (390×844)
        const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
        const mob = await mobCtx.newPage();
        mob.on('pageerror', (e) => errors.push(`mob:${e.message}`));
        await mob.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
        await mob.waitForSelector('#article-toc-list .toc-item.active', { state: 'attached' });
        await mob.waitForTimeout(300);

        const mobStart = await readTocState(mob);
        check('移动端文首（scrollY=0）应高亮首节而非误中第 8 章',
            mobStart.activeText === '目录同步总纲',
            mobStart);

        // 向下滚动整页至 72%
        await mob.evaluate(() => window.scrollTo(0, Math.round(document.documentElement.scrollHeight * 0.72)));
        await mob.waitForTimeout(250);
        const mobScrolled = await readTocState(mob);
        check('移动端整页向下滚动后目录高亮实时跟随前进（非死锁）',
            mobScrolled.winScrollY > 2000 && mobScrolled.activeText && mobScrolled.activeText !== mobStart.activeText
            && /第 (2[5-9]|3[0-9]|4[0-2]) 章/.test(mobScrolled.activeText),
            mobScrolled);

        // 打开移动端右侧目录抽屉 -> 目录列表应自动滚至当前高亮项
        await mob.click('#toggle-article-toc');
        await mob.waitForTimeout(350);
        const mobDrawerOpen = await readTocState(mob);
        check('移动端打开目录抽屉时高亮条目自动滚动进入抽屉可视区',
            mobDrawerOpen.listScrollTop > 100 && mobDrawerOpen.activeInView,
            mobDrawerOpen);

        // 点击遮罩关闭抽屉并滚回顶端，再次验证回退
        await mob.click('#close-sidebar-right');
        await mob.waitForTimeout(200);
        await mob.evaluate(() => window.scrollTo(0, 0));
        await mob.waitForTimeout(250);
        await mob.click('#toggle-article-toc');
        await mob.waitForTimeout(300);
        const mobDrawerBack = await readTocState(mob);
        check('移动端滚回文首后高亮回退至首节且目录自动回到顶部',
            mobDrawerBack.activeText === '目录同步总纲' && mobDrawerBack.listScrollTop === 0 && mobDrawerBack.activeInView,
            mobDrawerBack);

        // 3. 平板抽屉端 (820×1024)
        const tab = await browser.newPage({ viewport: { width: 820, height: 1024 } });
        tab.on('pageerror', (e) => errors.push(`tab:${e.message}`));
        await tab.goto(`http://127.0.0.1:${PORT}/?id=${encodeURIComponent(id)}`, { waitUntil: 'networkidle' });
        await tab.waitForSelector('#article-toc-list .toc-item.active', { state: 'attached' });
        await tab.waitForTimeout(300);
        await tab.evaluate(() => {
            const wy = document.querySelector('#hybrid-editor .vditor-wysiwyg');
            wy.scrollTop = Math.round(wy.scrollHeight * 0.72);
        });
        await tab.waitForTimeout(250);
        await tab.click('#toggle-sidebar-right');
        await tab.waitForTimeout(300);
        const tabOpen = await readTocState(tab);
        check('平板端抽屉打开时目录高亮同步与列表自动定位正常',
            tabOpen.activeText && tabOpen.activeText !== '目录同步总纲' && tabOpen.listScrollTop > 100 && tabOpen.activeInView,
            tabOpen);

        check('运行期间零未捕获 JS 异常', errors.length === 0, errors);
    } finally {
        await browser?.close().catch(() => {});
        server.kill();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }

    let failed = 0;
    for (const r of results) {
        console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${!r.ok ? ` :: ${JSON.stringify(r.detail)}` : ''}`);
        if (!r.ok) failed += 1;
    }
    if (failed > 0) {
        console.error(`\n${failed} toc-scroll-sync browser check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll toc-scroll-sync browser checks passed.');
})();
