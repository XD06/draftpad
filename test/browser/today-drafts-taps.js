// 即时草稿点按类行为的真机回归（jsdom 证不了指针捕获与真实 click 链路）：
// 1) 复选框可点：无编辑器时直接点、行编辑器开着时点，都必须完成勾选（真机根因：
//    翻页手势 down 就捕获指针 + 失焦同步重绘，把进行中的 click 吃掉了）；
// 2) 空草稿不残留：行内 Enter 产生的空草稿，点空白纸面失焦后被删除（真机根因：
//    手势捕获把 click 改派到 view，编辑器失焦从不发生）；
// 3) 认领点按可以捕获指针但不产生翻页副作用，真正的翻页拖拽照常落页；
// 4) 行尾复制按钮：桌面 hover 亮出、点击写剪贴板 + toast；
// 5) 长按行唤出操作菜单（复制 / 转为 Thought / 转为文章 / 删除）：按住不动才开、
//    抬手不关、点动作才关；按住后横向移动即取消（横拖只归翻页）。
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright');

function localDayKey(offsetDays = 0) {
    const date = new Date();
    date.setDate(date.getDate() - offsetDays);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

async function main() {
    const app = express();
    const puts = [];
    const deletes = [];
    const draft = id => ({ id, text: `草稿 ${id}`, completed: false, day: localDayKey(0), version: 1, createdAt: Date.now(), updatedAt: Date.now() });
    const archiveItems = [
        { id: 'arch-1', text: '三天前的只读历史草稿', completed: false, day: localDayKey(4), createdAt: Date.now() - 4 * 86400000, updatedAt: Date.now() - 4 * 86400000, archivedAt: Date.now() },
        { id: 'arch-2', text: '过往链接参考 https://example.org', completed: true, day: localDayKey(5), createdAt: Date.now() - 5 * 86400000, updatedAt: Date.now() - 5 * 86400000, archivedAt: Date.now() }
    ];
    app.get('/api/config', (_req, res) => res.json({ hiddenFloatingActions: [] }));
    app.get('/api/spaces', (_req, res) => res.json({ spaces: [] }));
    app.get('/api/assets', (_req, res) => res.json({ assets: [] }));
    app.get('/api/trash', (_req, res) => res.json({ trash: [] }));
    app.get('/api/notepads', (_req, res) => res.json({ notepads: [] }));
    app.get('/api/instant-drafts/archive', (_req, res) => res.json({ total: archiveItems.length, items: archiveItems }));
    app.get('/api/instant-drafts', (_req, res) => res.json({
        day: localDayKey(0),
        items: [
            { id: 'y1', text: '昨天的草稿记录', completed: false, day: localDayKey(1), createdAt: Date.now() - 86400000 },
            { id: 't1', text: '测试一下', completed: false, day: localDayKey(0), createdAt: Date.now() - 120000 },
            { id: 't2', text: 'WiFi和我', completed: false, day: localDayKey(0), createdAt: Date.now() - 60000 }
        ]
    }));
    app.put('/api/instant-drafts/:id', express.json(), (req, res) => {
        puts.push({ id: req.params.id, body: req.body });
        res.json({ success: true, created: false, draft: { ...draft(req.params.id), text: req.body.text, completed: req.body.completed === true, version: 2 } });
    });
    app.delete('/api/instant-drafts/:id', express.json(), (req, res) => {
        deletes.push({ id: req.params.id, body: req.body });
        res.json({ success: true, deleted: true, draft: draft(req.params.id) });
    });
    app.use('/font', express.static(path.resolve(__dirname, '../..', 'font')));
    app.use(express.static(path.resolve(__dirname, '../..', 'public')));

    const listener = await new Promise(resolve => {
        const l = app.listen(0, '127.0.0.1', () => resolve(l));
    });

    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({
        viewport: { width: 1024, height: 768 },
        permissions: ['clipboard-read', 'clipboard-write']
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${listener.address().port}/#today`);
    await page.waitForTimeout(600);

    const rowCount = () => page.$$eval('#today-drafts-base [data-today-draft-id]', els => els.length);
    const rowState = id => page.$eval(`#today-drafts-base [data-today-draft-id="${id}"]`, row => ({
        checked: row.querySelector('[data-today-draft-complete]')?.checked ?? null,
        completedClass: row.classList.contains('is-completed'),
        hasEditor: Boolean(row.querySelector('[data-today-draft-text]'))
    }));

    // ---- 1a. 无编辑器：点复选框直接勾选 ----
    const check1 = await page.locator('#today-drafts-base [data-today-draft-id="t1"] .today-draft-check').boundingBox();
    await page.mouse.click(check1.x + check1.width / 2, check1.y + check1.height / 2);
    await page.waitForTimeout(350);
    assert.deepEqual(await rowState('t1'), { checked: true, completedClass: true, hasEditor: false }, 'plain checkbox click must complete the draft');
    assert.equal(puts.at(-1)?.id, 't1', 'checkbox toggle must reach the API');

    // ---- 1b. 行编辑器开着：点另一行复选框仍要勾选（修复前被捕获+重绘吃掉）----
    await page.click('#today-drafts-base [data-today-draft-id="t2"] [data-today-draft-text-display]');
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('#today-drafts-base [data-today-draft-id="t2"] [data-today-draft-text]'))), true, 'row editor must be open');
    const check2 = await page.locator('#today-drafts-base [data-today-draft-id="t1"] .today-draft-check').boundingBox();
    await page.mouse.click(check2.x + check2.width / 2, check2.y + check2.height / 2);
    await page.waitForTimeout(450);
    const stateAfter = await rowState('t1');
    assert.equal(stateAfter.checked, false, 'second click must untoggle the checkbox (click must not be swallowed)');
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('#today-drafts-base [data-today-draft-id="t2"] [data-today-draft-text-display]'))), true, 'blurred editor must fall back to display mode');
    // 重新勾回，保持后续步骤干净
    await page.mouse.click(check2.x + check2.width / 2, check2.y + check2.height / 2);
    await page.waitForTimeout(350);
    assert.equal((await rowState('t1')).checked, true, 'checkbox stays interactive');

    // ---- 2. 空草稿失焦清除：行内 Enter 造空行，点空白纸面后必须删除 ----
    await page.click('#today-drafts-base [data-today-draft-id="t2"] [data-today-draft-text-display]');
    await page.waitForTimeout(250);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(350);
    const rowsWithEmpty = await rowCount();
    assert.equal(rowsWithEmpty, 3, 'Enter in the row editor must append an empty draft');
    const emptyId = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#today-drafts-base [data-today-draft-id]')];
        return rows.map(row => row.dataset.todayDraftId).find(id => !['t1', 't2'].includes(id));
    });
    assert.ok(emptyId, 'empty draft id must be discoverable');
    const area = await page.locator('#today-drafts-writing-area').boundingBox();
    await page.mouse.click(area.x + area.width / 2, area.y + area.height - 12);
    await page.waitForTimeout(450);
    assert.equal(await rowCount(), 2, 'tapping blank paper must dismiss the empty draft');
    assert.deepEqual(deletes.map(entry => entry.id), [emptyId], 'empty draft must be deleted through the API');
    const storedItems = await page.evaluate(() => JSON.parse(localStorage.getItem('dumbpad_today_drafts_v1') || '{"items":[]}').items);
    assert.ok(storedItems.every(item => String(item.text || '').trim()), 'local cache must not keep the empty draft');

    // ---- 3. 认领点按的捕获不产生翻页副作用；真正的翻页拖拽照常落页 ----
    await page.evaluate(() => {
        window.__captureCount = 0;
        document.getElementById('today-drafts-view').addEventListener('gotpointercapture', () => {
            window.__captureCount += 1;
        });
    });
    const eyebrowBeforeTap = await page.$eval('#today-drafts-eyebrow', el => el.textContent.trim());
    await page.mouse.click(area.x + area.width / 2, area.y + area.height - 12);
    await page.waitForTimeout(250);
    assert.equal(
        await page.$eval('#today-drafts-eyebrow', el => el.textContent.trim()),
        eyebrowBeforeTap,
        'plain tap must not turn a page'
    );

    const pager = await page.locator('#today-drafts-pager').boundingBox();
    const startX = pager.x + pager.width * 0.35;
    const startY = pager.y + pager.height * 0.75;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 300, startY, { steps: 12 });
    await page.waitForTimeout(120);
    assert.ok(await page.evaluate(() => window.__captureCount) >= 1, 'flip drag must capture the pointer once dragging starts');
    await page.mouse.up();
    await page.waitForTimeout(600);
    const eyebrow = await page.$eval('#today-drafts-eyebrow', el => el.textContent.trim());
    assert.ok(eyebrow.includes('yest'), `right swipe must flip to the older day, got: ${eyebrow}`);

    // ---- 4a. 复制按钮：hover 亮出，点击写剪贴板 + toast ----
    await page.evaluate(() => {
        // 翻回今天页，避免只读行的文案差异
        const manager = window.instantDraftsManagerRef;
        if (manager) manager.viewDay = manager.items[0]?.day || manager.viewDay;
    }).catch(() => {});
    // 直接回到今天：左滑一次翻回（newer）
    const backX = pager.x + pager.width * 0.65;
    await page.mouse.move(backX, startY);
    await page.mouse.down();
    await page.mouse.move(backX - 300, startY, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(600);

    const rowBox = await page.locator('#today-drafts-base [data-today-draft-id="t1"]').boundingBox();
    await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
    await page.waitForTimeout(250);
    const hoverOpacity = await page.$eval('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-copy]', el => getComputedStyle(el).opacity);
    assert.equal(Number(hoverOpacity), 1, 'copy button must be revealed on row hover');
    await page.mouse.move(5, 5);
    await page.waitForTimeout(250);
    const idleOpacity = await page.$eval('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-copy]', el => getComputedStyle(el).opacity);
    assert.equal(Number(idleOpacity), 0, 'copy button must stay hidden when not hovering');

    await page.hover('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-text-display]');
    await page.click('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-copy]');
    await page.waitForTimeout(300);
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(clipboardText, '测试一下', 'copy button must write the draft text to the clipboard');
    const toastText = await page.$eval('.toast.success', el => el.textContent);
    assert.ok(toastText.includes('已复制'), `copy must surface a success toast, got: ${toastText}`);
    const successShown = await page.$eval('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-copy]', el => el.classList.contains('is-copy-success'));
    assert.equal(successShown, true, 'copy success must swap the icon to the checkmark');

    // ---- 4b. 触摸长按行：唤出操作菜单（真实指针管线 + 真实捕获时序） ----
    const longPress = await page.evaluate(async () => {
        const row = document.querySelector('#today-drafts-base [data-today-draft-id="t2"]');
        const rect = row.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const options = { bubbles: true, cancelable: true, composed: true, pointerId: 7, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y };
        row.dispatchEvent(new PointerEvent('pointerdown', options));
        await new Promise(resolve => setTimeout(resolve, 560));
        const menu = document.querySelector('.today-draft-action-menu');
        const open = Boolean(menu && !menu.hidden);
        const actions = [...document.querySelectorAll('.today-draft-action-menu button[data-tdam-action]')].map(button => button.dataset.tdamAction);
        const highlighted = row.classList.contains('is-menu-target');
        // 松手不关菜单：菜单要留在原地等用户选动作
        row.dispatchEvent(new PointerEvent('pointerup', options));
        await new Promise(resolve => setTimeout(resolve, 80));
        const stillOpen = Boolean(document.querySelector('.today-draft-action-menu') && !document.querySelector('.today-draft-action-menu').hidden);
        return { open, actions, highlighted, stillOpen };
    });
    assert.equal(longPress.open, true, 'holding still on a row must open the action menu');
    assert.equal(longPress.highlighted, true, 'the row under the menu must highlight');
    assert.deepEqual(longPress.actions, ['copy', 'thought', 'article', 'plan', 'delete'],
        'the today menu offers copy, Thought, article, the plan placeholder and delete');
    assert.equal(longPress.stillOpen, true, 'lifting the finger must not close the menu');

    await page.click('.today-draft-action-menu button[data-tdam-action="copy"]');
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'WiFi和我',
        'the menu copy action must write that draft into the clipboard');
    assert.equal(await page.evaluate(() => {
        const menu = document.querySelector('.today-draft-action-menu');
        return !menu || menu.hidden;
    }), true, 'choosing an action must close the menu');
    assert.equal(await page.$eval('#today-drafts-base [data-today-draft-id="t2"]', row => row.classList.contains('is-menu-target')), false,
        'closing the menu must clear the row highlight');

    // ---- 4c. 长按后横向拖动即取消：横拖只翻页，不会弹出菜单 ----
    const dragCancel = await page.evaluate(async () => {
        const row = document.querySelector('#today-drafts-base [data-today-draft-id="t2"]');
        const rect = row.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const options = { bubbles: true, cancelable: true, composed: true, pointerId: 9, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y };
        row.dispatchEvent(new PointerEvent('pointerdown', options));
        row.dispatchEvent(new PointerEvent('pointermove', { ...options, clientX: x + 26 }));
        await new Promise(resolve => setTimeout(resolve, 560));
        const menu = document.querySelector('.today-draft-action-menu');
        const opened = Boolean(menu && !menu.hidden);
        row.dispatchEvent(new PointerEvent('pointerup', { ...options, clientX: x + 26 }));
        return opened;
    });
    assert.equal(dragCancel, false, 'moving past the tolerance must cancel the long-press instead of opening the menu');

    // ---- 5. 链接图标 + 贴近纸纹基线 + 满行复制按钮不产生多余空行（桌面与移动端触屏） ----
    const desktopLayout = await page.evaluate(async () => {
        await document.fonts.ready;
        const list = document.getElementById('today-drafts-list');
        // 构造一条包含链接的草稿和一条写满到右侧边缘的草稿
        const row1 = document.querySelector('#today-drafts-base [data-today-draft-id="t1"]');
        const disp1 = row1.querySelector('[data-today-draft-text-display]');
        const copy1 = row1.querySelector('[data-today-draft-copy]');
        const link = document.createElement('a');
        link.className = 'today-draft-link';
        link.dataset.todayDraftLink = '';
        link.href = 'https://example.com';
        link.textContent = 'https://example.com';
        disp1.insertBefore(link, copy1);

        const row2 = document.querySelector('#today-drafts-base [data-today-draft-id="t2"]');
        const disp2 = row2.querySelector('[data-today-draft-text-display]');
        const copy2 = row2.querySelector('[data-today-draft-copy]');
        let txt = '桌面端写满到最后一像素看看复制按钮是否会折出空行桌面端写满到最后一像素看看复制按钮是否会折出空行';
        while (txt.length < 150) {
            disp2.firstChild.textContent = txt;
            const tr = document.createRange();
            tr.setStart(disp2, 0);
            tr.setEndBefore(copy2);
            const rects = [...tr.getClientRects()].filter(x => x.width > 0);
            if (rects.length === 2 && disp2.getBoundingClientRect().right - 6 - rects[1].right < 14) break;
            if (rects.length > 2) { txt = txt.slice(0, -1); disp2.firstChild.textContent = txt; break; }
            txt += '字';
        }

        const r1Rect = row1.getBoundingClientRect();
        const r2Rect = row2.getBoundingClientRect();
        const tr1 = document.createRange();
        tr1.selectNodeContents(disp1);
        const line1Bottom = tr1.getClientRects()[0].bottom - r1Rect.top;
        const check1Center = row1.querySelector('.today-draft-check span').getBoundingClientRect().top + 8 - r1Rect.top;
        const beforeMask = getComputedStyle(link, '::before').maskImage || getComputedStyle(link, '::before').webkitMaskImage;
        return {
            linkMask: beforeMask,
            row1Height: r1Rect.height,
            row2Height: r2Rect.height,
            line1Bottom,
            check1Center,
            listScrollHeight: list.scrollHeight,
            listClientHeight: list.clientHeight
        };
    });
    assert.ok(desktopLayout.linkMask && desktopLayout.linkMask.includes('data:image/svg+xml'),
        `instant draft links must render the shared vector link icon, got ${desktopLayout.linkMask}`);
    assert.equal(desktopLayout.row1Height % 44, 0, 'link icon must keep ruled row height a multiple of 44px');
    assert.equal(desktopLayout.row2Height, 88, 'a full-width desktop line must not wrap the invisible copy button into a 3rd blank line');
    assert.ok(desktopLayout.line1Bottom >= 38 && desktopLayout.line1Bottom <= 43,
        `text line should sit close to the 43px ruled line (got bottom=${desktopLayout.line1Bottom})`);
    assert.ok(desktopLayout.check1Center >= 28 && desktopLayout.check1Center <= 33,
        `checkbox should shift down together with the ruled text (got center=${desktopLayout.check1Center})`);
    assert.equal(desktopLayout.listScrollHeight, desktopLayout.listClientHeight,
        'shifted ink padding must not leak into list.scrollHeight');

    // ---- 6. 桌面端 ··· 按钮、头部 3 天胶囊、行内提交按钮、纯图标历史抽屉与主题设置联动 ----
    // 6a. hover t1 露出 ··· 且时间戳保持可见，点击开菜单不进编辑
    const row1Box = await page.locator('#today-drafts-base [data-today-draft-id="t1"]').boundingBox();
    await page.mouse.move(row1Box.x + row1Box.width / 2, row1Box.y + row1Box.height / 2);
    await page.waitForTimeout(200);
    const hoverMoreState = await page.$eval('#today-drafts-base [data-today-draft-id="t1"]', row => ({
        moreOpacity: Number(getComputedStyle(row.querySelector('[data-today-draft-more]')).opacity),
        timeOpacity: Number(getComputedStyle(row.querySelector('.today-draft-time')).opacity)
    }));
    assert.equal(hoverMoreState.moreOpacity, 1, 'desktop row hover reveals the ··· menu trigger');
    assert.ok(hoverMoreState.timeOpacity > 0.5, 'inline ··· preserves top-right timestamp visibility');

    await page.click('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-more]');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => {
        const menu = document.querySelector('.today-draft-action-menu');
        return Boolean(menu && !menu.hidden && !document.querySelector('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-text]'));
    }), true, 'clicking ··· opens the action menu without entering inline edit');
    await page.click('#today-drafts-base [data-today-draft-id="t1"] [data-today-draft-more]');
    await page.waitForTimeout(100);

    // 6b. 头部 3 天胶囊切换昨天与返回今天
    await page.click('[data-today-day-tab="yest"]');
    await page.waitForTimeout(200);
    assert.equal(
        await page.$eval('#today-drafts-eyebrow', el => el.textContent.includes('yest')),
        true,
        'clicking 昨天 capsule switches to yesterday view'
    );
    await page.click('[data-today-day-tab="today"]');
    await page.waitForTimeout(200);

    // 6c. 输入行内 ↵ 提交按钮
    await page.fill('#today-drafts-input', '通过行内按钮创建草稿');
    assert.equal(await page.$eval('#today-drafts-form', f => f.classList.contains('has-value')), true);
    await page.click('#today-drafts-submit');
    await page.waitForTimeout(250);
    assert.equal(
        await page.$$eval('#today-drafts-base [data-today-draft-id]', els => els.some(el => el.textContent.includes('通过行内按钮创建草稿'))),
        true,
        'clicking the inline submit button creates a new draft row'
    );

    // 6d. 纯 SVG 历史按钮（无「归档」字样）+ 只读历史抽屉检索与加入今日
    const archBtnCheck = await page.$eval('#today-drafts-archive-btn', btn => ({
        hasSvg: Boolean(btn.querySelector('svg')),
        text: (btn.textContent || '').trim()
    }));
    assert.equal(archBtnCheck.hasSvg, true);
    assert.equal(archBtnCheck.text.includes('归档'), false, 'archive button must render SVG icon only without visible "归档" label');
    await page.click('#today-drafts-archive-btn');
    await page.waitForTimeout(300);
    assert.equal(await page.$eval('#today-drafts-archive-modal', el => el.hidden), false, 'archive modal opens on icon click');
    assert.equal(await page.$$eval('#today-drafts-archive-list [data-today-archive-id]', els => els.length), 2);
    await page.fill('#today-drafts-archive-search', '过往链接');
    assert.equal(await page.$$eval('#today-drafts-archive-list [data-today-archive-id]', els => els.length), 1);
    await page.click('#today-drafts-archive-list [data-today-archive-readd="arch-2"]');
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(260);
    assert.equal(await page.$eval('#today-drafts-archive-modal', el => el.hidden), true, 'Escape closes archive modal');
    assert.equal(
        await page.$$eval('#today-drafts-base [data-today-draft-id]', els => els.some(el => el.textContent.includes('过往链接参考'))),
        true,
        're-adding from history vault inserts draft into today'
    );

    // 6e. 设置 -> 主题与外观：预览舞台视觉分离、6套搭配联动纸面、高级折叠无裁剪
    await page.click('#settings-button');
    await page.waitForTimeout(200);
    await page.click('[data-settings-tab="appearance"]');
    await page.waitForTimeout(200);
    const appearanceCheck = await page.evaluate(() => {
        const preview = document.querySelector('.settings-appearance-preview');
        const card = document.querySelector('.settings-bundle-card');
        const details = document.getElementById('settings-appearance-drafts-details');
        const label = document.querySelector('.settings-appearance-preview-label');
        return {
            previewBg: getComputedStyle(preview).backgroundColor,
            cardBg: getComputedStyle(card).backgroundColor,
            previewFontWeight: Number(getComputedStyle(label).fontWeight),
            hasBadge: Boolean(document.querySelector('.settings-appearance-preview-badge')),
            hasMiniDraft: Boolean(document.querySelector('.settings-preview-draft-card')),
            detailsOpenInitially: details.open
        };
    });
    assert.notEqual(appearanceCheck.previewBg, appearanceCheck.cardBg, 'live preview canvas must have distinct background from option cards');
    assert.ok(appearanceCheck.previewFontWeight >= 700, 'preview title must be bold');
    assert.equal(appearanceCheck.hasBadge && appearanceCheck.hasMiniDraft, true);
    assert.equal(appearanceCheck.detailsOpenInitially, false, 'instant drafts paper panel starts folded');

    await page.click('[data-appearance-bundle="sage-forest"]');
    await page.click('#settings-appearance-drafts-details > summary');
    await page.waitForTimeout(200);
    const afterBundle = await page.evaluate(() => ({
        draftLine: document.documentElement.dataset.draftLine,
        draftPaper: document.documentElement.dataset.draftPaper,
        paperBg: getComputedStyle(document.getElementById('today-drafts-base')).backgroundColor,
        summaryHeight: document.querySelector('#settings-appearance-drafts-details > summary').getBoundingClientRect().height
    }));
    assert.equal(afterBundle.draftLine, 'dot');
    assert.equal(afterBundle.draftPaper, 'sage');
    assert.ok(afterBundle.summaryHeight >= 34, 'expanded advanced summary must not be clipped');
    await page.click('#settings-cancel');
    await page.waitForTimeout(150);

    // 移动端 PWA（触摸上下文）：满行末尾不折出空行，且相邻行上沿点击仍能准确命中该行
    const mobileContext = await browser.newContext({
        viewport: { width: 393, height: 852 },
        hasTouch: true,
        isMobile: true
    });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('pageerror', error => errors.push(error.message));
    await mobilePage.goto(`http://127.0.0.1:${listener.address().port}/#today`);
    await mobilePage.evaluate(() => document.fonts.ready);
    await mobilePage.waitForTimeout(350);
    const mobileState = await mobilePage.evaluate(() => {
        const row = document.querySelector('#today-drafts-base [data-today-draft-id="t2"]');
        const disp = row.querySelector('[data-today-draft-text-display]');
        const copy = row.querySelector('[data-today-draft-copy]');
        const more = row.querySelector('[data-today-draft-more]');
        disp.firstChild.textContent = '即时草稿本也增加链接🔗符号，统一风格，另外文本位置离文本线太远了，不够仿真，正常书写都是靠近文本线的位置书写✍️吧？';
        return {
            copyDisplay: getComputedStyle(copy).display,
            moreDisplay: getComputedStyle(more).display,
            rowHeight: row.getBoundingClientRect().height,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
        };
    });
    assert.equal(mobileState.copyDisplay, 'none', 'touch devices must hide the desktop-only copy button from layout');
    assert.equal(mobileState.moreDisplay, 'none', 'touch devices must hide the desktop-only ··· button from layout');
    assert.equal(mobileState.overflowX, 0, 'mobile today drafts header + controls must not overflow horizontally');
    assert.equal(mobileState.rowHeight, 132, 'a 3-line draft reaching the right edge on mobile must stay 3 lines (132px), never 4 lines (176px)');

    // 点击第二行最顶部 2px 区域仍应进入第二行编辑态（不被第一行负外边距干扰）
    const mobileRow2Box = await mobilePage.locator('#today-drafts-base [data-today-draft-id="t2"]').boundingBox();
    await mobilePage.mouse.click(mobileRow2Box.x + 120, mobileRow2Box.y + 2);
    await mobilePage.waitForTimeout(150);
    assert.equal(
        await mobilePage.evaluate(() => Boolean(document.querySelector('#today-drafts-base [data-today-draft-id="t2"] [data-today-draft-text]'))),
        true,
        'tapping the top margin of row 2 must edit row 2 rather than being hijacked by row 1'
    );
    await mobileContext.close();

    assert.deepEqual(errors, [], 'no page errors expected');
    await browser.close();
    listener.close();
    console.log('Instant drafts taps browser regression passed');
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
