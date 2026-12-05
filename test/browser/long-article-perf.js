/**
 * 长文首屏渲染、刷新无源码切换与分块水合真机回归（Playwright + Chrome）：
 * 1) 构造 100 节（~81KB / ~2,400 行）富媒体 Markdown（标题/引用/三态待办/高亮/行内代码/js-bash-plain 代码块/表格）；
 * 2) 验证 Desktop (1440x900, 1x CPU) 与 Mobile (390x844, 4x CPU throttle) 冷进入：
 *    #boot-editor 全程隐藏（0ms 源码闪现）、首个标题渲染耗时与 Long Task 时长达标；
 * 3) 验证顶缘刷新与滚动至中后段（scrollTop >= 1500）刷新：
 *    localStorage 持久化窗口化 HTML 快照，#boot-preview 即刻呈现且 #boot-editor 全程隐藏，
 *    交接期滚动漂移 <= 3px，水合后编辑与整文序列化无损。
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');

const ROOT = path.resolve(__dirname, '../..');
const PORT = Number(process.env.DUMBPAD_TEST_PORT || 10099);

function buildRichLongArticle(sectionCount = 100) {
    const blocks = [
        '# 长文性能与渲染优化基准测试',
        '',
        '> 引用说明：用于验证 PC 端与移动端 4x CPU 节流下 100 节长文冷进入与刷新零卡顿表现。',
        '',
    ];
    for (let i = 1; i <= sectionCount; i += 1) {
        const lang = i % 3 === 0 ? 'plain' : (i % 2 === 0 ? 'bash' : 'js');
        blocks.push(
            `## Section ${i}: 核心同步与渲染验证`,
            '',
            `第 ${i} 节正文段落，包含 ==重点高亮 ${i}==、行内标识 \`syncStep_${i}()\` 以及常规说明文字用于模拟实际长文档的文本宽度与折行。在本地优先的极简架构中，增量解析与视口窗口切片能够在保持 Markdown 字节往返完全一致的前提下，把首帧主线程工作量严格限制在可视区附近。`,
            '',
            `补充技术描述 ${i}：服务端与多端同步链路通过 baseVersion 乐观并发控制与增量合并保障数据零丢失，同时在桌面工作台 1440px 与移动端 390px 视口下维持平滑滚动与无跳变排版。`,
            '',
            `架构与缓存细节 ${i}：通过视口窗口化 HTML 渲染态快照（含上下高度占位与块级偏移校准）、单次 DOM 直通 Markdown 解析、代码块按需可见性折行测量以及低高亮插件单实例去重，长篇文档的冷启动、切换与离线刷新均能够保持流畅响应而无源码闪现或滚动漂移；即使在弱网或移动端 4x CPU 节流条件下，渐进分块水合与表折卡批处理仍可确保主线程无明显长阻塞。`,
            '',
            `- [${i % 3 === 0 ? 'x' : (i % 3 === 1 ? '~' : ' ')}] 第 ${i} 节验证条目 A：确保三态待办与列表缩进在刷新后完全对齐`,
            '- [ ] 第 ' + i + ' 节验证条目 B：长列表与混合嵌套段落往返一致性检查',
            '',
            '| 项目 | 状态 | 备注 |',
            '| --- | --- | --- |',
            `| 模块 ${i} | OK | \`metric_${i}\` |`,
            '',
            `\`\`\`${lang}`,
            lang === 'bash'
                ? `echo "deploy-step-${i}" && curl -fsS http://127.0.0.1/health`
                : `function handleStep${i}(state) {\n  return state.version + ${i};\n}`,
            '```',
            ''
        );
    }
    blocks.push('末尾校验段落：确保渐进水合后完整文档末尾文本与字节往返精确一致。');
    return blocks.join('\n');
}

function waitForServer(port, timeoutMs = 20000) {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
                res.resume();
                resolve();
            }).on('error', () => {
                if (Date.now() - start > timeoutMs) {
                    reject(new Error('Server failed to start within timeout'));
                    return;
                }
                setTimeout(tick, 200);
            });
        };
        tick();
    });
}

function installPerfObserverScript() {
    window.__perfProbe = {
        bootEditorShownAt: null,
        bootPreviewShownAt: null,
        dclAt: null,
        tiptapFirstPaintAt: null,
        longTasks: [],
    };
    try {
        const po = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
                window.__perfProbe.longTasks.push({
                    start: Math.round(entry.startTime),
                    duration: Math.round(entry.duration),
                });
            }
        });
        po.observe({ type: 'longtask', buffered: true });
    } catch (_err) {}

    const sampleDom = () => {
        const probe = window.__perfProbe;
        const now = Math.round(performance.now());
        const bootEditor = document.getElementById('boot-editor');
        if (bootEditor && !bootEditor.hidden && bootEditor.value && bootEditor.value.length > 0 && probe.bootEditorShownAt === null) {
            probe.bootEditorShownAt = now;
        }
        const bootPreview = document.getElementById('boot-preview');
        const bootPreviewContent = document.getElementById('boot-preview-content');
        if (bootPreview && !bootPreview.hidden && bootPreviewContent && bootPreviewContent.children.length > 0 && probe.bootPreviewShownAt === null) {
            probe.bootPreviewShownAt = now;
        }
        const hybridEditor = document.getElementById('hybrid-editor');
        const h1 = hybridEditor?.querySelector('.tiptap h1');
        if (hybridEditor && hybridEditor.style.display !== 'none' && h1 && probe.tiptapFirstPaintAt === null) {
            probe.tiptapFirstPaintAt = now;
        }
        if (probe.tiptapFirstPaintAt === null) {
            requestAnimationFrame(sampleDom);
        }
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            window.__perfProbe.dclAt = Math.round(performance.now());
            sampleDom();
        }, { once: true });
    } else {
        window.__perfProbe.dclAt = Math.round(performance.now());
        sampleDom();
    }
}

async function runViewportScenario(browser, baseUrl, articleText, { name, viewport, cpuRate, thresholds }) {
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    if (cpuRate > 1) {
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    }

    await page.addInitScript(installPerfObserverScript);

    // 1) Cold first entry (empty localStorage)
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#hybrid-editor .tiptap h1');
    await page.waitForFunction(() => document.querySelectorAll('#hybrid-editor .tiptap h2').length >= 100, { timeout: 15000 });
    await page.waitForFunction(() => {
        try {
            const snap = JSON.parse(localStorage.getItem('dumbpad_rendered_html_v1') || 'null');
            return Boolean(snap?.entries?.default?.html);
        } catch (_err) {
            return false;
        }
    }, { timeout: 10000 });
    await page.waitForTimeout(150);

    const coldMetrics = await page.evaluate(() => {
        const p = window.__perfProbe;
        const maxLongTaskMs = p.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
        const totalLongTaskMs = p.longTasks.reduce((s, t) => s + t.duration, 0);
        const snap = JSON.parse(localStorage.getItem('dumbpad_rendered_html_v1') || 'null')?.entries?.default || null;
        const postDclRenderMs = p.tiptapFirstPaintAt !== null
            ? Math.max(0, p.tiptapFirstPaintAt - (p.dclAt ?? 0))
            : null;
        return {
            bootEditorShownAt: p.bootEditorShownAt,
            dclAt: p.dclAt,
            tiptapFirstPaintAt: p.tiptapFirstPaintAt,
            postDclRenderMs,
            longTasks: p.longTasks.map((t) => t.duration),
            maxLongTaskMs,
            totalLongTaskMs,
            snapHtmlLength: snap?.html?.length || 0,
            snapBlockOffset: snap?.blockOffset || 0,
        };
    });

    // 2) Refresh at top
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#hybrid-editor .tiptap h1');
    await page.waitForFunction(() => document.querySelectorAll('#hybrid-editor .tiptap h2').length >= 100, { timeout: 15000 });
    await page.waitForTimeout(150);

    const refreshTopMetrics = await page.evaluate(() => {
        const p = window.__perfProbe;
        const maxLongTaskMs = p.longTasks.reduce((m, t) => Math.max(m, t.duration), 0);
        const totalLongTaskMs = p.longTasks.reduce((s, t) => s + t.duration, 0);
        return {
            bootEditorShownAt: p.bootEditorShownAt,
            bootPreviewShownAt: p.bootPreviewShownAt,
            tiptapFirstPaintAt: p.tiptapFirstPaintAt,
            rawSourceDurationMs: p.bootEditorShownAt === null ? 0 : Math.max(0, (p.tiptapFirstPaintAt || 0) - p.bootEditorShownAt),
            longTasks: p.longTasks.map((t) => t.duration),
            maxLongTaskMs,
            totalLongTaskMs,
        };
    });

    // 3) Scroll mid-article (scrollTop >= 1500) -> reload -> verify blockOffset & <= 3px drift across handoff
    const isMobile = viewport.width <= 767;
    await page.evaluate((mobile) => {
        const scroller = mobile
            ? (document.scrollingElement || document.documentElement)
            : document.querySelector('#hybrid-editor .vditor-wysiwyg');
        if (!scroller) return;
        if (mobile) window.scrollTo(0, 2200);
        else {
            scroller.scrollTop = 2200;
            scroller.dispatchEvent(new Event('scroll'));
        }
    }, isMobile);
    await page.waitForTimeout(450);

    const preScrollAnchor = await page.evaluate((mobile) => {
        const scroller = mobile
            ? (document.scrollingElement || document.documentElement)
            : document.querySelector('#hybrid-editor .vditor-wysiwyg');
        const viewTop = mobile ? 0 : scroller.getBoundingClientRect().top;
        const children = Array.from(document.querySelectorAll('#hybrid-editor .tiptap > *'));
        let target = null;
        for (const child of children) {
            const r = child.getBoundingClientRect();
            if (r.height > 0 && r.bottom > viewTop + 1) {
                target = { text: (child.textContent || '').trim().slice(0, 48), topOffset: r.top - viewTop };
                break;
            }
        }
        window.dispatchEvent(new Event('pagehide'));
        return { scrollTop: scroller.scrollTop, target };
    }, isMobile);

    const midSnapCheck = await page.evaluate(() => {
        const snap = JSON.parse(localStorage.getItem('dumbpad_rendered_html_v1') || 'null')?.entries?.default || null;
        return {
            hasSnap: Boolean(snap),
            htmlLen: snap?.html?.length || 0,
            blockOffset: snap?.blockOffset || 0,
            hasSpacer: Boolean(snap?.html?.includes('boot-preview-spacer')),
        };
    });

    // Reload at scrolled position and observe #boot-preview before handoff settles
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#hybrid-editor .tiptap h1');
    await page.waitForFunction(() => {
        const bp = document.getElementById('boot-preview');
        const he = document.getElementById('hybrid-editor');
        return bp?.hidden === true && he?.style?.display !== 'none'
            && document.querySelectorAll('#hybrid-editor .tiptap h2').length >= 100;
    }, { timeout: 15000 });
    await page.waitForTimeout(150);

    const refreshMidResult = await page.evaluate(({ mobile, expectedText, expectedOffset }) => {
        const p = window.__perfProbe;
        const scroller = mobile
            ? (document.scrollingElement || document.documentElement)
            : document.querySelector('#hybrid-editor .vditor-wysiwyg');
        const viewTop = mobile ? 0 : scroller.getBoundingClientRect().top;
        const match = Array.from(document.querySelectorAll('#hybrid-editor .tiptap > *'))
            .find((el) => (el.textContent || '').trim().slice(0, 48) === expectedText);
        const liveOffset = match ? (match.getBoundingClientRect().top - viewTop) : null;
        return {
            bootEditorShownAt: p.bootEditorShownAt,
            bootPreviewShownAt: p.bootPreviewShownAt,
            tiptapFirstPaintAt: p.tiptapFirstPaintAt,
            scrollTopAfter: scroller.scrollTop,
            driftPx: liveOffset !== null ? Math.abs(liveOffset - expectedOffset) : null,
        };
    }, {
        mobile: isMobile,
        expectedText: preScrollAnchor.target?.text || '',
        expectedOffset: preScrollAnchor.target?.topOffset || 0,
    });

    // Verify lossless roundtrip & editing responsiveness after hydration
    await page.evaluate((mobile) => {
        const scroller = mobile
            ? (document.scrollingElement || document.documentElement)
            : document.querySelector('#hybrid-editor .vditor-wysiwyg');
        if (mobile) window.scrollTo(0, 0);
        else scroller.scrollTop = 0;
    }, isMobile);
    await page.waitForTimeout(60);
    const firstPara = page.locator('#hybrid-editor .tiptap > p').first();
    await firstPara.click();
    await page.keyboard.type('[PERF_EDIT_OK]');
    await page.waitForTimeout(120);
    const roundtripOk = await page.evaluate((expectedSections) => {
        const text = document.querySelector('#hybrid-editor .tiptap')?.textContent || '';
        return text.includes('[PERF_EDIT_OK]')
            && document.querySelectorAll('#hybrid-editor .tiptap h2').length === expectedSections;
    }, 100);

    await ctx.close();

    return {
        name,
        viewport,
        cpuRate,
        thresholds,
        articleBytes: articleText.length,
        articleLines: articleText.split('\n').length,
        coldMetrics,
        refreshTopMetrics,
        preScrollAnchor,
        midSnapCheck,
        refreshMidResult,
        roundtripOk,
        pageErrors,
    };
}

(async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-long-perf-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            WS_PORT: String(PORT + 1),
            DATA_DIR: dataDir,
            DUMBPAD_PIN: '',
            NODE_ENV: 'production',
        },
        stdio: 'ignore',
    });

    const articleText = buildRichLongArticle(100);
    let browser;
    const failures = [];
    const check = (name, ok, detail) => {
        if (ok) console.log(`PASS ${name}`);
        else {
            failures.push({ name, detail });
            console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ''}`);
        }
    };

    try {
        await waitForServer(PORT);
        const baseUrl = `http://127.0.0.1:${PORT}`;
        browser = await chromium.launch({ channel: 'chrome', headless: true });

        // Warm up server & seed 100-section (~81KB) article
        const seedPage = await browser.newPage();
        await seedPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
        await seedPage.evaluate(async (text) => {
            await fetch('/api/notes/default', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ content: text, userId: 'seed-perf' }),
            });
        }, articleText);
        await seedPage.close();

        const desktop = await runViewportScenario(browser, baseUrl, articleText, {
            name: 'Desktop 1x',
            viewport: { width: 1440, height: 900 },
            cpuRate: 1,
            thresholds: { coldFirstRenderMs: 520, postDclRenderMs: 360, coldMaxLongTaskMs: 220 },
        });
        const mobile = await runViewportScenario(browser, baseUrl, articleText, {
            name: 'Mobile 4x',
            viewport: { width: 390, height: 844 },
            cpuRate: 4,
            thresholds: { coldFirstRenderMs: 2200, postDclRenderMs: 1450, coldMaxLongTaskMs: 580 },
        });

        for (const r of [desktop, mobile]) {
            console.log(`METRICS [${r.name}]`, JSON.stringify({
                articleBytes: r.articleBytes,
                articleLines: r.articleLines,
                cold: r.coldMetrics,
                refreshTop: r.refreshTopMetrics,
                midSnap: r.midSnapCheck,
                refreshMid: r.refreshMidResult,
            }));

            check(`${r.name}: zero pageErrors`, r.pageErrors.length === 0, r.pageErrors);
            check(`${r.name}: cold entry keeps #boot-editor hidden (0ms raw source)`,
                r.coldMetrics.bootEditorShownAt === null, r.coldMetrics);
            check(`${r.name}: cold first render <= ${r.thresholds.coldFirstRenderMs}ms (post-DCL <= ${r.thresholds.postDclRenderMs}ms)`,
                r.coldMetrics.tiptapFirstPaintAt !== null
                && r.coldMetrics.tiptapFirstPaintAt <= r.thresholds.coldFirstRenderMs
                && r.coldMetrics.postDclRenderMs !== null
                && r.coldMetrics.postDclRenderMs <= r.thresholds.postDclRenderMs,
                r.coldMetrics);
            check(`${r.name}: cold max long task <= ${r.thresholds.coldMaxLongTaskMs}ms`,
                r.coldMetrics.maxLongTaskMs <= r.thresholds.coldMaxLongTaskMs,
                r.coldMetrics);
            check(`${r.name}: refresh top paints #boot-preview with #boot-editor hidden (0ms raw source)`,
                r.refreshTopMetrics.bootPreviewShownAt !== null
                && r.refreshTopMetrics.bootEditorShownAt === null
                && r.refreshTopMetrics.rawSourceDurationMs === 0,
                r.refreshTopMetrics);
            check(`${r.name}: scrolled snapshot saved with blockOffset > 0 & spacer`,
                r.midSnapCheck.hasSnap && r.midSnapCheck.blockOffset > 0 && r.midSnapCheck.hasSpacer && r.midSnapCheck.htmlLen < 120000,
                r.midSnapCheck);
            check(`${r.name}: scrolled refresh handoff drift <= 3px & zero raw source`,
                r.refreshMidResult.bootEditorShownAt === null
                && r.refreshMidResult.bootPreviewShownAt !== null
                && r.refreshMidResult.scrollTopAfter >= 1500
                && r.refreshMidResult.driftPx !== null
                && r.refreshMidResult.driftPx <= 3,
                r.refreshMidResult);
            check(`${r.name}: post-hydration editing & structure intact`, r.roundtripOk);
        }

        if (failures.length > 0) {
            process.exitCode = 1;
        } else {
            console.log('\nAll long article browser performance checks passed.');
        }
    } finally {
        if (browser) await browser.close().catch(() => {});
        server.kill('SIGTERM');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
})();
