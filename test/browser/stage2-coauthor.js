/*
 * Real Chromium (Playwright) regression for Stage 2 Co-Authoring Frontend (Variant A):
 * - Pending proposal topbar pill + slide-over drawer + Accept live editor sync
 * - Optional AI provenance mark styles: dotted underline vs heading micro-capsule
 * - Edit ledger safe revert from right panel without mutating unrelated content
 * - Left sidebar organization filters (all / inbox / archived) + Settings persistence
 */
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 19048;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '123456';
const PROPOSAL_TOKEN = 'dp_ag_browser_prop_0123456789abcdef0123';
const DIRECT_TOKEN = 'dp_ag_browser_dir_0123456789abcdef01234';
const SCREENSHOT_DIR = process.env.STAGE2_SCREENSHOT_DIR || '';

async function waitForServer(child) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited early: ${child.exitCode}`);
        try {
            const res = await fetch(`${BASE_URL}/health`);
            if (res.ok) return;
        } catch {}
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('Timed out waiting for Stage 2 browser test server');
}

async function api(route, options = {}) {
    const res = await fetch(`${BASE_URL}${route}`, {
        ...options,
        headers: {
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...(options.headers || {})
        }
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function run() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-stage2-browser-'));
    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            DUMBPAD_AGENT_TOKENS: `claude:proposal:${PROPOSAL_TOKEN},codex:direct:${DIRECT_TOKEN}`
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let browser = null;
    try {
        await waitForServer(child);

        const ownerHeaders = { Authorization: `Bearer ${PIN}`, Origin: BASE_URL };
        const propHeaders = { Authorization: `Bearer ${PROPOSAL_TOKEN}`, Origin: BASE_URL };
        const directHeaders = { Authorization: `Bearer ${DIRECT_TOKEN}`, Origin: BASE_URL };

        // 1. Seed a project note, an inbox note, and an archived note
        const proj = await api('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({
                name: 'Apollo 架构方案',
                type: 'project',
                projects: ['apollo'],
                content: '# Apollo 架构方案\n\n## 存储定论\n画布正文独立存放。\n\n## 共维策略\n外部 AI 默认走提案队列。'
            })
        });
        assert.strictEqual(proj.status, 200);
        const noteId = proj.body.id;

        const inboxNote = await api('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: '随手速记收件箱', content: '一条待整理想法。' })
        });
        assert.strictEqual(inboxNote.status, 200);
        assert.strictEqual(inboxNote.body.status, 'inbox');

        const archNote = await api('/api/notepads', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: '历史归档备忘', status: 'archived', content: '归档内容。' })
        });
        assert.strictEqual(archNote.status, 200);

        // Seed a Canvas and Thought under the same #apollo project to verify cross-domain aggregation
        const apolloCanvas = await api('/api/canvases', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ name: 'Apollo 架构图', template: 'flowchart', projects: ['apollo'] })
        });
        assert.strictEqual(apolloCanvas.status, 201);
        const apolloThought = await api('/api/thoughts', {
            method: 'POST',
            headers: ownerHeaders,
            body: JSON.stringify({ text: 'Apollo 触控笔验收记录' })
        });
        assert.strictEqual(apolloThought.status, 200);
        const apolloThoughtId = apolloThought.body.thought?.id || apolloThought.body.id;
        const thoughtMetaRes = await api(`/api/thoughts/${apolloThoughtId}/meta`, {
            method: 'PATCH',
            headers: ownerHeaders,
            body: JSON.stringify({ projects: ['apollo'] })
        });
        assert.strictEqual(thoughtMetaRes.status, 200);

        // 2. Direct agent edits `## 存储定论` (creates active AI ledger entry for visual decoration!)
        const directEdit = await api(`/api/notes/${noteId}`, {
            method: 'PATCH',
            headers: directHeaders,
            body: JSON.stringify({
                baseVersion: 1,
                action: 'replace',
                target: '画布正文独立存放。',
                replacement: '画布正文独立存放于 canvases 目录，Markdown 正文保持纯净。',
                summary: '补充画布存储路径说明'
            })
        });
        assert.strictEqual(directEdit.status, 200);

        // Add a sidecar keypoint too
        const kpRes = await api(`/api/notes/${noteId}/keypoints`, {
            method: 'POST',
            headers: directHeaders,
            body: JSON.stringify({ label: '提案队列原则', role: 'decision', quote: '外部 AI 默认走提案队列。' })
        });
        assert.strictEqual(kpRes.status, 201);

        // 3. Proposal agent submits a pending proposal on `## 共维策略` via MCP
        const propRpc = await api('/api/mcp', {
            method: 'POST',
            headers: propHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: {
                    name: 'edit_article_content',
                    arguments: {
                        noteId,
                        baseVersion: 2,
                        summary: '补充变更账本安全撤回说明',
                        citations: [
                            { type: 'thought', id: apolloThoughtId, label: 'Apollo 触控笔验收记录' }
                        ],
                        edits: [{
                            action: 'replace_section',
                            section: '共维策略',
                            text: '外部 AI 默认走提案队列。\n所有落盘改动均记入旁路变更账本，可精准安全撤回。'
                        }]
                    }
                }
            })
        });
        assert.strictEqual(propRpc.status, 200);

        // 4. Launch real Chromium at desktop viewport 1440x900
        browser = await chromium.launch({ channel: 'chrome', headless: true });
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();

        const pageErrors = [];
        page.on('pageerror', err => pageErrors.push(err.message));

        // Login via API into the browser context so session cookies are set cleanly
        const loginRes = await context.request.post(`${BASE_URL}/api/verify-pin`, {
            headers: { Origin: BASE_URL },
            data: { pin: PIN }
        });
        assert.strictEqual(loginRes.status(), 200, 'PIN login must succeed');

        // Open the seeded project note directly
        await page.goto(`${BASE_URL}/?id=${encodeURIComponent(noteId)}`, { waitUntil: 'networkidle' });
        await page.waitForSelector('.tiptap', { timeout: 10000 });

        // Wait for idle coauthor manager bootstrap & pending proposal badge
        await page.waitForFunction(() => {
            const btn = document.getElementById('coauthor-proposals-btn');
            return btn && !btn.hidden && document.getElementById('coauthor-proposals-count')?.textContent === '1';
        }, { timeout: 10000 });

        // Verify default underline mode renders `.dumbpad-prov-span.is-ai` & `.dumbpad-kp-span`,
        // and clicking the AI mark keeps `#coauthor-prov-popover` visibly open (no click-bubble auto-close)
        await page.waitForSelector('.tiptap .dumbpad-prov-span.is-ai', { timeout: 8000 });
        await page.waitForSelector('.tiptap .dumbpad-kp-span', { timeout: 8000 });
        await page.waitForSelector('#article-toc-list .toc-item.keypoint-entry', { timeout: 8000 });
        await page.click('.tiptap .dumbpad-prov-span.is-ai');
        await page.waitForSelector('#coauthor-prov-popover:not([hidden])', { timeout: 3000 });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.getElementById('coauthor-prov-popover')?.hidden === true, { timeout: 3000 });
        // Verify sidebar row shows subtle project micro-badge
        await page.waitForSelector('#directory-tree .item-type-pill.is-project', { timeout: 5000 });

        if (SCREENSHOT_DIR) {
            fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_underline.png') });
        }

        // Switch right panel to Ledger tab (`记录`) and verify metadata inputs were moved out to `⋯` menu
        await page.click('#coauthor-right-tabs [data-coauthor-tab="ledger"]');
        await page.waitForSelector('#coauthor-mark-style-inline', { timeout: 5000 });
        const tocHiddenInLedger = await page.$eval('#article-toc-list', el => getComputedStyle(el).display === 'none');
        assert.strictEqual(tocHiddenInLedger, true, '#article-toc-list must be hidden when Ledger tab is active');
        const legacyMetaCount = await page.$$eval('#coauthor-ledger-pane [data-meta-field]', els => els.length);
        assert.strictEqual(legacyMetaCount, 0, 'Right Ledger tab must not contain legacy metadata inputs');
        await page.click('#coauthor-mark-style-inline [data-mark-style-choice="heading-chip"]');

        // Verify html[data-ai-mark-style="heading-chip"]
        await page.waitForFunction(() => document.documentElement.dataset.aiMarkStyle === 'heading-chip', { timeout: 5000 });
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_ledger_heading_chip.png') });
        }

        // Open Flomo-inspired Document Settings & Actions popover via topbar `⋯` button
        await page.click('#coauthor-doc-menu-btn');
        await page.waitForSelector('#coauthor-doc-menu:not([hidden])', { timeout: 5000 });
        const menuFooterText = await page.$eval('#coauthor-doc-menu .doc-menu-footer', el => el.textContent || '');
        assert.ok(menuFooterText.includes('字数统计：') && menuFooterText.includes('创建时间：'), 'Doc menu footer must show char count and timestamps');
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_doc_menu.png') });
        }

        // Switch document type to `log` and add project `atlas` from the `⋯` popover
        await page.click('#coauthor-doc-menu [data-doc-type="log"]');
        await page.waitForSelector('#directory-tree .item-type-pill.is-log', { timeout: 5000 });
        await page.fill('#coauthor-doc-proj-input', 'atlas');
        await page.press('#coauthor-doc-proj-input', 'Enter');
        await page.waitForFunction(() => {
            return (document.getElementById('coauthor-doc-menu')?.textContent || '').includes('#atlas');
        }, { timeout: 5000 });
        // Restore type back to `project` and close via Escape
        await page.click('#coauthor-doc-menu [data-doc-type="project"]');
        await page.waitForSelector('#directory-tree .item-type-pill.is-project', { timeout: 5000 });
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.getElementById('coauthor-doc-menu')?.hidden === true, { timeout: 3000 });

        // Verify sidebar row collapsed inline pin/rename/delete into single `⋯` button and org filters have no native <select>
        const sidebarActionAudit = await page.evaluate(() => ({
            legacyInlineActions: document.querySelectorAll('#directory-tree .item-pin-btn, #directory-tree .item-rename-btn, #directory-tree .item-delete-btn').length,
            moreButtons: document.querySelectorAll('#directory-tree .item-more-btn').length,
            nativeOrgSelects: document.querySelectorAll('#directory-org-filters select').length,
            projectTrigger: document.querySelectorAll('#directory-org-filters [data-org-project-trigger]').length
        }));
        assert.strictEqual(sidebarActionAudit.legacyInlineActions, 0, 'Pin/rename/delete must be collapsed into ⋯ menu');
        assert.ok(sidebarActionAudit.moreButtons >= 1, 'Sidebar rows must expose ⋯ button');
        assert.strictEqual(sidebarActionAudit.nativeOrgSelects, 0, 'Sidebar org filters must not render native <select>');
        assert.strictEqual(sidebarActionAudit.projectTrigger, 1, 'Single-row org filter bar must render # 项目 popover trigger');

        // Also verify hovering a sidebar row reveals `.item-more-btn` and opens the `⋯` popover cleanly
        const sidebarItemRow = page.locator(`#directory-tree .sidebar-item-wrapper:has(.dir-item[data-id="${noteId}"])`).first();
        await sidebarItemRow.hover();
        await sidebarItemRow.locator('.item-more-btn').click();
        await page.waitForSelector('#coauthor-doc-menu:not([hidden])', { timeout: 5000 });
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_sidebar_doc_menu.png') });
        }
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.getElementById('coauthor-doc-menu')?.hidden === true, { timeout: 3000 });

        // Open Proposal Drawer via topbar pill & verify citation chip + edit-before-accept button
        await page.click('#coauthor-proposals-btn');
        await page.waitForSelector('#coauthor-proposal-drawer:not([hidden])', { timeout: 5000 });
        await page.waitForSelector('#coauthor-drawer-body [data-accept-proposal]', { timeout: 5000 });
        await page.waitForSelector('#coauthor-drawer-body .coauthor-citation-chip', { timeout: 5000 });
        await page.waitForSelector('#coauthor-drawer-body [data-edit-proposal]', { timeout: 5000 });

        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_proposal_drawer.png') });
        }

        await page.click('#coauthor-drawer-body [data-accept-proposal]');

        // Wait for live editor content update & heading-chip widget on `## 共维策略`!
        await page.waitForFunction(() => {
            const text = document.querySelector('.tiptap')?.textContent || '';
            return text.includes('所有落盘改动均记入旁路变更账本');
        }, { timeout: 8000 });

        await page.waitForSelector('.tiptap .dumbpad-heading-prov-chip[data-prov-section="共维策略"]', { timeout: 8000 });
        const chipAudit = await page.$eval('.tiptap .dumbpad-heading-prov-chip[data-prov-section="共维策略"]', (el) => ({
            text: el.textContent || '',
            iconSrc: el.querySelector('img.ai-brand-icon')?.getAttribute('src') || ''
        }));
        assert.strictEqual(chipAudit.iconSrc, '/Assets/ai-icons/claude-color.svg', 'Claude heading chip must render official LobeHub Claude SVG icon');
        assert.ok(!/\d+[mhd]前/.test(chipAudit.text), `Heading chip time must not mix English unit with Chinese 前 (got: ${chipAudit.text})`);
        const codexChipSrc = await page.$eval('.tiptap .dumbpad-heading-prov-chip[data-prov-section="存储定论"] img.ai-brand-icon', el => el.getAttribute('src') || '');
        assert.strictEqual(codexChipSrc, '/Assets/ai-icons/openai.svg', 'Codex replace edit must also infer enclosing heading chip');

        // Close drawer and verify topbar proposal button auto-hides (0 pending)
        await page.click('#coauthor-proposal-drawer [data-close-drawer]');
        await page.waitForFunction(() => document.getElementById('coauthor-proposals-btn')?.hidden === true, { timeout: 5000 });

        // Reload while in heading-chip mode and confirm <head> sets data-ai-mark-style before first paint (no underline flash)
        await page.reload({ waitUntil: 'domcontentloaded' });
        const bootStyle = await page.evaluate(() => document.documentElement.dataset.aiMarkStyle || '');
        assert.strictEqual(bootStyle, 'heading-chip', '<head> inline script must restore data-ai-mark-style="heading-chip" before first paint');
        await page.waitForSelector('.tiptap .dumbpad-heading-prov-chip', { timeout: 10000 });
        await page.click('#coauthor-right-tabs [data-coauthor-tab="ledger"]');
        await page.waitForSelector('#coauthor-ledger-pane [data-revert-entry]', { timeout: 5000 });

        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_after_accept_chip.png') });
        }

        // Test safe revert of the accepted proposal right from the Ledger tab!
        await page.click('#coauthor-ledger-pane [data-revert-entry]');
        await page.waitForFunction(() => {
            const text = document.querySelector('.tiptap')?.textContent || '';
            return !text.includes('所有落盘改动均记入旁路变更账本');
        }, { timeout: 8000 });

        // Test 4th right-panel tab: Built-in Article AI Assistant (`✦ AI`) + selection quote handoff
        await page.click('#coauthor-right-tabs [data-coauthor-tab="ai"]');
        await page.waitForSelector('#coauthor-ai-pane:not([hidden])', { timeout: 5000 });
        await page.waitForSelector('#coauthor-ai-input', { timeout: 5000 });
        await page.evaluate(() => {
            window.dispatchEvent(new CustomEvent('dumbpad:ask-article-ai', {
                detail: { quote: '外部 AI 默认走提案队列。' }
            }));
        });
        await page.waitForSelector('#coauthor-ai-pane .ai-attached-quote', { timeout: 5000 });
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_ai_panel.png') });
        }

        // Test cross-domain #apollo project filter via custom # 项目 popover menu
        await page.click('#directory-org-filters [data-org-project-trigger]');
        await page.waitForSelector('#coauthor-org-project-menu:not([hidden]) [data-org-project="apollo"]', { timeout: 5000 });
        await page.click('#coauthor-org-project-menu [data-org-project="apollo"]');
        await page.waitForSelector('#coauthor-project-cross-items:not([hidden])', { timeout: 5000 });
        const crossText = await page.$eval('#coauthor-project-cross-items', el => el.textContent || '');
        assert.ok(crossText.includes('Apollo 架构图') && crossText.includes('Apollo 触控笔验收记录'),
            `Cross-domain #project panel must list Canvas & Thought (got: ${crossText})`);
        if (SCREENSHOT_DIR) {
            await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'stage2_cross_project.png') });
        }

        // Test left-sidebar organization filters: 收件箱 & 归档
        await page.click('#directory-org-filters [data-org-filter="inbox"]');
        await page.waitForFunction(() => {
            const txt = document.getElementById('directory-tree')?.textContent || '';
            return txt.includes('随手速记收件箱') && !txt.includes('Apollo 架构方案');
        }, { timeout: 5000 });

        await page.click('#directory-org-filters [data-org-filter="archived"]');
        await page.waitForFunction(() => {
            const txt = document.getElementById('directory-tree')?.textContent || '';
            return txt.includes('历史归档备忘');
        }, { timeout: 5000 });

        // Verify Settings modal persisted `aiMarkStyle === 'heading-chip'`
        await page.click('#settings-button');
        await page.waitForSelector('#settings-modal.visible #settings-ai-mark-style', { timeout: 5000 });
        const persistedStyle = await page.$eval('#settings-ai-mark-style', el => el.value);
        assert.strictEqual(persistedStyle, 'heading-chip', 'Settings modal must reflect persisted aiMarkStyle');

        assert.strictEqual(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join('; ')}`);
        console.log('stage2-coauthor-browser: PASS');
    } finally {
        if (browser) await browser.close();
        child.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
