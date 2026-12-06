const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const artifactDir = path.join(os.tmpdir(), 'dumbpad-stage0-responsive');

async function ready(page, url) {
    await page.goto(url);
    await page.waitForFunction(() => window.__STAGE0_DEBUG__?.getAppState()?.isLoading === false);
}

function overlaps(a, b, gap = 1) {
    const ax1 = a.left ?? a.x;
    const ay1 = a.top ?? a.y;
    const ax2 = a.right ?? (ax1 + a.width);
    const ay2 = a.bottom ?? (ay1 + a.height);
    const bx1 = b.left ?? b.x;
    const by1 = b.top ?? b.y;
    const bx2 = b.right ?? (bx1 + b.width);
    const by2 = b.bottom ?? (by1 + b.height);
    return !(ax2 + gap <= bx1 || ax1 - gap >= bx2 || ay2 + gap <= by1 || ay1 - gap >= by2);
}

async function assertTouchLayout(page, expected) {
    await page.waitForFunction((layout) => document.body.dataset.touchUi === layout && __STAGE0_DEBUG__.getTouchMode() === layout, expected);
    await page.waitForTimeout(80);
    const geometry = await page.evaluate(() => {
        const visibleRects = (selector) => [...document.querySelectorAll(selector)]
            .filter((el) => el.getClientRects().length && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden')
            .map((el) => ({ cls: el.className, ...el.getBoundingClientRect().toJSON() }))
            .filter((r) => r.width > 0 && r.height > 0);
        const studio = document.querySelector('#touch-studio-bar').getBoundingClientRect().toJSON();
        const mobileToolbar = document.querySelector('.mobile-toolbar');
        return {
            width: innerWidth,
            height: innerHeight,
            overflow: document.documentElement.scrollWidth > innerWidth,
            studio,
            studioButtons: [...document.querySelectorAll('#touch-studio-bar button')]
                .filter((b) => b.getClientRects().length)
                .map((b) => ({ id: b.id, ...b.getBoundingClientRect().toJSON() })),
            nativeControls: visibleRects('.main-menu-trigger, .sidebar-trigger, .App-bottom-bar, .undo-redo-buttons, .minimap-toggle, .help-icon'),
            mobileToolbarRect: mobileToolbar && mobileToolbar.getClientRects().length ? mobileToolbar.getBoundingClientRect().toJSON() : null,
        };
    });

    assert.equal(geometry.overflow, false, 'must not overflow horizontally');
    assert.ok(geometry.studio.width > 0 && geometry.studio.height > 0, 'touch-studio-bar must be visible');
    assert.ok(
        geometry.studio.left >= 0 && geometry.studio.right <= geometry.width + 1 && geometry.studio.top >= 0 && geometry.studio.bottom <= geometry.height + 1,
        `studio bar outside viewport: ${JSON.stringify(geometry.studio)}`,
    );
    for (const nativeRect of geometry.nativeControls) {
        assert.equal(
            overlaps(geometry.studio, nativeRect, 2),
            false,
            `studio bar ${JSON.stringify(geometry.studio)} overlaps native ${nativeRect.cls} ${JSON.stringify(nativeRect)}`,
        );
    }
    const minW = geometry.height <= 500 ? 36 : 40;
    const minH = geometry.height <= 500 ? 34 : 38;
    for (const btn of geometry.studioButtons) {
        assert.ok(btn.width >= minW && btn.height >= minH, `${btn.id} too small: ${btn.width}x${btn.height}`);
    }
    if (expected === 'phone' && geometry.mobileToolbarRect) {
        assert.ok(geometry.mobileToolbarRect.height <= 64, `mobile-toolbar wrapped into multiple rows: height=${geometry.mobileToolbarRect.height}`);
        const extraTriggerRect = await page.evaluate(() => {
            const btn = document.querySelector('.App-toolbar__extra-tools-trigger--mobile');
            return btn ? btn.getBoundingClientRect().toJSON() : null;
        });
        assert.ok(extraTriggerRect && extraTriggerRect.width > 0 && extraTriggerRect.right <= geometry.width + 1, `extra tools ⋮ clipped: ${JSON.stringify(extraTriggerRect)}`);
    }
}

async function touchDrag(cdp, from, to) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...from, id: 1 }] });
    for (let step = 1; step <= 8; step += 1) {
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: from.x + (to.x - from.x) * step / 8, y: from.y + (to.y - from.y) * step / 8, id: 1 }],
        });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function multiFingerTap(cdp, points) {
    await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: points.map((p, idx) => ({ x: p.x, y: p.y, id: idx + 1 })),
    });
    await new Promise((r) => setTimeout(r, 55));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function testTouchSurface(browser, url, viewport, expected) {
    const page = await browser.newPage({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
        await ready(page, url);
        await assertTouchLayout(page, expected);
        const cdp = await page.context().newCDPSession(page);

        // 1. Native Main Menu opens cleanly, stays inside viewport, hides custom touch bar while open
        await page.locator('.main-menu-trigger').tap();
        await page.locator('.dropdown-menu').waitFor({ state: 'visible' });
        const menuRect = await page.locator('.dropdown-menu').boundingBox();
        assert.ok(menuRect.x >= 0 && menuRect.y >= 0 && menuRect.y + menuRect.height <= viewport.height + 1);
        assert.equal(await page.locator('#touch-studio-bar').isVisible(), false, 'studio bar hides when native menu opens');
        await page.locator('.main-menu-trigger').tap();
        await page.locator('#touch-studio-bar').waitFor({ state: 'visible' });

        // 1b. Phone extra tools (⋮ -> bucket fill & sticky note) must be reachable without clipping
        if (expected === 'phone') {
            await page.locator('.App-toolbar__extra-tools-trigger--mobile').tap();
            await page.getByTestId('toolbar-bucketfill').waitFor({ state: 'visible' });
            assert.equal(await page.getByTestId('toolbar-stickynote').isVisible(), true);
            await page.getByTestId('toolbar-bucketfill').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'bucketfill');
            // Extra-menu-only tool (bucketfill) immediately reveals unified tool config popover without transparent swatch
            const bucketPop = page.getByTestId('touch-tool-config-popover');
            await bucketPop.waitFor({ state: 'visible' });
            assert.equal(await page.getByTestId('tool-config-bg-transparent').count(), 0);
            const bucketBox = await bucketPop.boundingBox();
            assert.ok(bucketBox && bucketBox.x >= 0 && bucketBox.y >= 0 && bucketBox.x + bucketBox.width <= viewport.width + 1 && bucketBox.y + bucketBox.height <= viewport.height + 1);
            await page.getByTestId('tool-config-close').tap();
            await bucketPop.waitFor({ state: 'hidden' });
            await page.waitForFunction(() => {
                const el = document.querySelector('.mobile-shape-actions > div:first-child');
                return el && getComputedStyle(el).visibility === 'visible';
            });
            await page.locator('.mobile-toolbar button[data-testid="toolbar-selection"]:not(.tool-popover-content button)').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'selection');
        }

        // 1d. Phone & Tablet two-stage tool disclosure (Tap 1 = choose tool/sub-tools, Tap 2 = expand unified config popover; zero overlap)
        if (expected === 'phone' && viewport.width === 412) {
            const mobileToolBtn = (name) => page.locator(`.mobile-toolbar button[data-testid="toolbar-${name}"]:not(.tool-popover-content button)`);
            const configPop = page.getByTestId('touch-tool-config-popover');
            const mobileStyleVis = () => page.evaluate(() => {
                const row = document.querySelector('.mobile-shape-actions > div:first-child');
                return row ? getComputedStyle(row).visibility : 'missing';
            });
            assert.equal(await mobileStyleVis(), 'hidden', 'selection tool starts with style config collapsed');

            // Tap 1 on freedraw group -> sub-tools popover opens, unified config & native style bar stay closed (Undo remains right-aligned)
            await mobileToolBtn('freedraw').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'visible' });
            assert.equal(await configPop.count(), 0);
            await page.waitForFunction(() => getComputedStyle(document.querySelector('.mobile-shape-actions > div:first-child')).visibility === 'hidden');
            const undoBtn = page.locator('.mobile-shape-actions > div:last-child button[aria-label="撤销"]');
            assert.equal(await undoBtn.isVisible(), true);
            const undoBox = await undoBtn.boundingBox();
            assert.ok(undoBox && undoBox.x > 200, `expected Undo button to remain right-aligned, got ${JSON.stringify(undoBox)}`);
            await page.screenshot({ path: path.join(artifactDir, '412x850-tap1-subtools.png'), timeout: 5000 });

            // Tap 2 on freedraw group -> sub-tools popover closes, unified config popover opens cleanly without covering toolbar/Undo
            await mobileToolBtn('freedraw').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'hidden' });
            await configPop.waitFor({ state: 'visible' });
            assert.equal(await mobileStyleVis(), 'hidden');
            const popBox1 = await configPop.boundingBox();
            const toolbarBox1 = await page.locator('.mobile-toolbar').boundingBox();
            assert.ok(popBox1 && toolbarBox1 && popBox1.y + popBox1.height <= toolbarBox1.y);
            assert.ok(popBox1.x >= 0 && popBox1.x + popBox1.width <= viewport.width + 1);
            await page.getByTestId('tool-config-stroke-#e03131').tap();
            await page.getByTestId('tool-config-width-bold').tap();
            await page.getByTestId('tool-config-opacity').fill('70');
            await page.getByTestId('tool-config-opacity').dispatchEvent('change');
            await page.waitForFunction(() => {
                const st = __STAGE0_DEBUG__.getAppState();
                return st.currentItemStrokeColor === '#e03131' && st.currentItemStrokeWidthKey === 'bold' && st.currentItemOpacity === 70;
            });
            const penCasePhoneCheck = await page.evaluate(() => {
                const shell = document.querySelector('.dp-excalidraw-shell');
                const freedrawIcon = document.querySelector('.mobile-toolbar [data-testid="toolbar-freedraw"] .ToolIcon__icon');
                const freedrawSvg = freedrawIcon?.querySelector('svg');
                const eraserIcon = document.querySelector('.mobile-toolbar [data-testid="toolbar-eraser"] .ToolIcon__icon');
                const eraserSvg = eraserIcon?.querySelector('svg');
                return {
                    surface: shell?.dataset?.dpTouchSurface,
                    hasStyleEl: Boolean(document.getElementById('dp-pen-case-icons')),
                    inkColor: shell ? getComputedStyle(shell).getPropertyValue('--dp-ink-color').trim().toLowerCase() : '',
                    freedrawBeforeBg: freedrawIcon ? getComputedStyle(freedrawIcon, '::before').backgroundImage : '',
                    freedrawSvgOpacity: freedrawSvg ? getComputedStyle(freedrawSvg).opacity : '',
                    eraserBeforeBg: eraserIcon ? getComputedStyle(eraserIcon, '::before').backgroundImage : '',
                    eraserSvgOpacity: eraserSvg ? getComputedStyle(eraserSvg).opacity : '',
                };
            });
            assert.equal(penCasePhoneCheck.surface, 'phone');
            assert.equal(penCasePhoneCheck.hasStyleEl, true);
            assert.equal(penCasePhoneCheck.inkColor, '#e03131');
            assert.ok(penCasePhoneCheck.freedrawBeforeBg.startsWith('url("data:image/svg+xml'), penCasePhoneCheck.freedrawBeforeBg);
            assert.equal(penCasePhoneCheck.freedrawSvgOpacity, '0');
            assert.ok(penCasePhoneCheck.eraserBeforeBg.startsWith('url("data:image/svg+xml'), penCasePhoneCheck.eraserBeforeBg);
            assert.equal(penCasePhoneCheck.eraserSvgOpacity, '0');
            const freedrawBgBefore = penCasePhoneCheck.freedrawBeforeBg;
            const smartSnapBtn = page.getByTestId('tool-config-smart-snap');
            await smartSnapBtn.waitFor({ state: 'visible' });
            assert.equal(await smartSnapBtn.getAttribute('aria-checked'), 'true');
            await smartSnapBtn.tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSmartSnapEnabled() === false);
            assert.equal(await smartSnapBtn.getAttribute('aria-checked'), 'false');
            await smartSnapBtn.tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSmartSnapEnabled() === true);
            assert.equal(await smartSnapBtn.getAttribute('aria-checked'), 'true');
            await page.waitForTimeout(160);
            await page.screenshot({ path: path.join(artifactDir, '412x850-tap2-config.png'), timeout: 5000 });
            // Restore defaults so downstream fixtures stay standard
            await page.getByTestId('tool-config-stroke-#1e1e1e').tap();
            await page.getByTestId('tool-config-width-medium').tap();
            await page.getByTestId('tool-config-opacity').fill('100');
            await page.getByTestId('tool-config-opacity').dispatchEvent('change');

            // Tap 3 on freedraw group -> unified config collapses back cleanly
            await mobileToolBtn('freedraw').tap();
            await configPop.waitFor({ state: 'hidden' });

            // Post-stroke regression (problem 2): draw 2 strokes with freedraw and verify re-tapping ALWAYS opens unified config
            await touchDrag(cdp, { x: 110, y: 260 }, { x: 240, y: 310 });
            await page.waitForTimeout(600);
            await mobileToolBtn('freedraw').tap();
            await configPop.waitFor({ state: 'visible' });

            await touchDrag(cdp, { x: 120, y: 140 }, { x: 250, y: 190 });
            await configPop.waitFor({ state: 'hidden' });
            await page.waitForTimeout(600);
            await mobileToolBtn('freedraw').tap();
            await configPop.waitFor({ state: 'visible' });

            // Switch sub-tool directly from unified config panel header (freedraw -> autoshape)
            await page.getByTestId('tool-config-subtool-autoshape').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'autoshape');
            await configPop.waitFor({ state: 'visible' });
            assert.equal(await page.getByTestId('tool-config-bg-#ffc9c9').isVisible(), true);
            const autoshapeIconState = await page.evaluate(() => {
                const shell = document.querySelector('.dp-excalidraw-shell');
                const freedrawIcon = document.querySelector('.mobile-toolbar [data-testid="toolbar-freedraw"] .ToolIcon__icon');
                return {
                    penSubtool: shell?.dataset?.dpPenSubtool,
                    beforeBg: freedrawIcon ? getComputedStyle(freedrawIcon, '::before').backgroundImage : '',
                };
            });
            assert.equal(autoshapeIconState.penSubtool, 'autoshape');
            assert.ok(autoshapeIconState.beforeBg.startsWith('url("data:image/svg+xml'));
            assert.notEqual(autoshapeIconState.beforeBg, freedrawBgBefore, 'pen-case icon must switch when sub-tool changes to autoshape');
            await page.getByTestId('tool-config-close').tap();
            await configPop.waitFor({ state: 'hidden' });
            await page.waitForTimeout(160);
            await page.screenshot({ path: path.join(artifactDir, '412x850-pen-case-light.png'), timeout: 5000 });
            await page.evaluate(() => __STAGE0_DEBUG__.getHost().setTheme('dark'));
            await page.waitForFunction(() => document.body.dataset.theme === 'dark' && document.querySelector('.dp-excalidraw-shell')?.dataset?.dpTheme === 'dark');
            await page.waitForTimeout(160);
            await page.screenshot({ path: path.join(artifactDir, '412x850-pen-case-dark.png'), timeout: 5000 });
            await page.evaluate(() => __STAGE0_DEBUG__.getHost().setTheme('light'));
            await page.waitForFunction(() => document.body.dataset.theme === 'light' && document.querySelector('.dp-excalidraw-shell')?.dataset?.dpTheme === 'light');

            // Pick a sub-tool from rectangle group -> popover auto-closes with config closed; next tap on trigger expands config for ellipse directly
            await mobileToolBtn('rectangle').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'visible' });
            assert.equal(await configPop.count(), 0);
            await page.locator('.tool-popover-content [data-testid="toolbar-ellipse"]').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'ellipse');
            await page.locator('.tool-popover-content').waitFor({ state: 'hidden' });
            assert.equal(await configPop.count(), 0);
            await mobileToolBtn('rectangle').tap();
            await configPop.waitFor({ state: 'visible' });
            assert.equal(await configPop.getAttribute('data-tool'), 'ellipse');

            // Clean up strokes so subsequent section 1c starts from empty canvas
            await page.evaluate(() => __STAGE0_DEBUG__.getHost().updateScene({ elements: [] }));
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 0);
            await mobileToolBtn('selection').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'selection');
        }
        if (expected === 'tablet' && viewport.width === 768) {
            const tabletToolBtn = (name) => page.locator(`.App-toolbar button[data-testid="toolbar-${name}"]:not(.tool-popover-content button)`);
            const configPop = page.getByTestId('touch-tool-config-popover');
            const tabletIslandDisplay = () => page.evaluate(() => {
                const el = document.querySelector('.compact-shape-actions-island');
                return el ? getComputedStyle(el).display : 'missing';
            });
            // Tap 1 on freedraw group -> sub-tools open, unified config & compact island stay hidden
            await tabletToolBtn('freedraw').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'visible' });
            assert.equal(await configPop.count(), 0);
            assert.equal(await tabletIslandDisplay(), 'none');
            // Tap 2 on freedraw group -> sub-tools close, unified config expands below toolbar without overlapping App-toolbar or studio-bar
            await tabletToolBtn('freedraw').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'hidden' });
            await configPop.waitFor({ state: 'visible' });
            assert.equal(await tabletIslandDisplay(), 'none');
            const tabPopBox = await configPop.boundingBox();
            const tabToolbarBox = await page.locator('.App-toolbar').boundingBox();
            const tabStudioBox = await page.locator('#touch-studio-bar').boundingBox();
            assert.ok(tabPopBox && tabToolbarBox && tabPopBox.y >= tabToolbarBox.y + tabToolbarBox.height);
            assert.equal(overlaps(tabPopBox, tabStudioBox, 2), false, 'tablet config popover must not overlap studio bar');
            const tabletPenCaseCheck = await page.evaluate(() => {
                const shell = document.querySelector('.dp-excalidraw-shell');
                const readIcon = (tid) => {
                    const icon = document.querySelector(`.App-toolbar [data-testid="${tid}"] .ToolIcon__icon`);
                    const svg = icon?.querySelector('svg');
                    return {
                        bg: icon ? getComputedStyle(icon, '::before').backgroundImage : '',
                        svgOpacity: svg ? getComputedStyle(svg).opacity : '',
                    };
                };
                return {
                    surface: shell?.dataset?.dpTouchSurface,
                    shapeSubtool: shell?.dataset?.dpShapeSubtool,
                    diamondInMain: document.querySelectorAll('.App-toolbar [data-testid="toolbar-diamond"]:not(.tool-popover-content *)').length,
                    ellipseInMain: document.querySelectorAll('.App-toolbar [data-testid="toolbar-ellipse"]:not(.tool-popover-content *)').length,
                    arrowInMain: document.querySelectorAll('.App-toolbar [data-testid="toolbar-arrow"]:not(.tool-popover-content *)').length,
                    lineInMain: document.querySelectorAll('.App-toolbar [data-testid="toolbar-line"]:not(.tool-popover-content *)').length,
                    freedraw: readIcon('toolbar-freedraw'),
                    eraser: readIcon('toolbar-eraser'),
                    stickynote: readIcon('toolbar-stickynote'),
                    bucketfill: readIcon('toolbar-bucketfill'),
                    laser: readIcon('toolbar-laser'),
                    lock: readIcon('toolbar-lock'),
                };
            });
            assert.equal(tabletPenCaseCheck.surface, 'tablet');
            assert.equal(tabletPenCaseCheck.shapeSubtool, 'shapes', 'tablet initial shape trigger must show combo shapes icon');
            assert.equal(tabletPenCaseCheck.diamondInMain, 0, 'tablet diamond must collapse under shapes trigger');
            assert.equal(tabletPenCaseCheck.ellipseInMain, 0, 'tablet ellipse must collapse under shapes trigger');
            assert.equal(tabletPenCaseCheck.arrowInMain, 1, 'tablet arrow must stay independent');
            assert.equal(tabletPenCaseCheck.lineInMain, 1, 'tablet line/ruler must stay independent');
            for (const tid of ['freedraw', 'eraser', 'stickynote', 'bucketfill', 'laser']) {
                assert.ok(tabletPenCaseCheck[tid].bg.includes('data:image/svg+xml'), `tablet ${tid} missing pen-case data URI`);
                assert.equal(tabletPenCaseCheck[tid].svgOpacity, '0', `tablet ${tid} native svg must yield to pen-case`);
            }
            assert.equal(tabletPenCaseCheck.lock.svgOpacity, '1', 'tablet lock icon must stay native visible');
            await page.screenshot({ path: path.join(artifactDir, '768x1024-tap2-config.png'), timeout: 5000 });
            await page.screenshot({ path: path.join(artifactDir, '768x1024-pen-case-tablet.png'), timeout: 5000 });
            // Grouped shapes trigger on tablet: Tap 1 opens [rect/diamond/ellipse] popover, pick diamond switches icon, Tap 2 expands unified config
            await tabletToolBtn('rectangle').tap();
            await page.locator('.tool-popover-content').waitFor({ state: 'visible' });
            assert.equal(await configPop.count(), 0);
            assert.equal(await page.locator('.tool-popover-content [data-testid="toolbar-diamond"]').isVisible(), true);
            assert.equal(await page.locator('.tool-popover-content [data-testid="toolbar-ellipse"]').isVisible(), true);
            await page.locator('.tool-popover-content [data-testid="toolbar-diamond"]').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'diamond' && document.querySelector('.dp-excalidraw-shell')?.dataset?.dpShapeSubtool === 'diamond');
            await page.locator('.tool-popover-content').waitFor({ state: 'hidden' });
            await tabletToolBtn('rectangle').tap();
            await configPop.waitFor({ state: 'visible' });
            assert.equal(await configPop.getAttribute('data-tool'), 'diamond');
            // Promoted bucketfill & laser on tablet main bar (zero duplicates in extra tools dropdown)
            await tabletToolBtn('bucketfill').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'bucketfill');
            await tabletToolBtn('laser').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'laser');
            await page.locator('.App-toolbar__extra-tools-trigger').tap();
            await page.locator('.App-toolbar__extra-tools-dropdown').waitFor({ state: 'visible' });
            assert.equal(await page.locator('.App-toolbar__extra-tools-dropdown [data-testid="toolbar-bucketfill"]').count(), 0, 'tablet extra dropdown must not duplicate bucketfill');
            assert.equal(await page.locator('.App-toolbar__extra-tools-dropdown [data-testid="toolbar-laser"]').count(), 0, 'tablet extra dropdown must not duplicate laser');
            await page.locator('.App-toolbar__extra-tools-trigger').tap();
            await page.locator('.App-toolbar__extra-tools-dropdown').waitFor({ state: 'hidden' });
            await tabletToolBtn('selection').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'selection');
        }

        // 1c. Phone extended shape picker + autoshape live triangle preview (on 412x850)
        if (expected === 'phone' && viewport.width === 412) {
            await page.locator('#touch-templates-btn').tap();
            await page.locator('#touch-shapes-grid [data-shape="hexagon"]').waitFor({ state: 'visible' });
            assert.equal(await page.locator('#touch-shapes-grid button[data-shape]').count(), 13);
            await page.screenshot({ path: path.join(artifactDir, '412x850-popover-shapes.png'), timeout: 5000 });

            await page.locator('#touch-shapes-grid [data-shape="hexagon"]').tap();
            await page.locator('#touch-templates-popover').waitFor({ state: 'hidden' });
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 1);
            const hexEl = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[0]);
            assert.equal(hexEl.type, 'line');
            assert.equal(hexEl.polygon, true);
            assert.equal(hexEl.points.length, 7);

            // Selecting polygon exposes [edit-text] & creates grouped label text on tap
            await page.locator('#touch-selection-bar [data-action="edit-text"]').waitFor({ state: 'visible' });
            await page.screenshot({ path: path.join(artifactDir, '412x850-hexagon-selected.png'), timeout: 5000 });
            await page.locator('#touch-selection-bar [data-action="edit-text"]').tap();
            await page.locator('.excalidraw-wysiwyg').waitFor({ state: 'visible' });
            await page.keyboard.press('Escape');
            await page.locator('.excalidraw-wysiwyg').waitFor({ state: 'hidden' });

            // Mobile touch autoshape triangle live shadow preview + commit
            await page.locator('.App-toolbar__extra-tools-trigger--mobile').tap();
            await page.getByTestId('toolbar-autoshape').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'autoshape');
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 120, y: 540, id: 1 }] });
            const mobileTriPts = [[210, 410], [300, 540], [122, 538]];
            let prevX = 120;
            let prevY = 540;
            for (const [nx, ny] of mobileTriPts) {
                for (let step = 1; step <= 8; step += 1) {
                    await cdp.send('Input.dispatchTouchEvent', {
                        type: 'touchMove',
                        touchPoints: [{ x: prevX + (nx - prevX) * step / 8, y: prevY + (ny - prevY) * step / 8, id: 1 }],
                    });
                }
                prevX = nx;
                prevY = ny;
            }
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().newElement?.polygon === true && __STAGE0_DEBUG__.getAppState().newElement?.points?.length === 4);
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().some((e) => e.type === 'line' && e.polygon === true && e.points?.length === 4));

            // Clear scene back to empty & wait past Chromium CDP touch-drag gesture cooldown before tapping native toolbar button
            await page.evaluate(() => __STAGE0_DEBUG__.getHost().updateScene({ elements: [] }));
            await page.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 0);
            await page.waitForTimeout(600);
            await page.locator('.mobile-toolbar [data-testid="toolbar-selection"]').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().activeTool.type === 'selection');
        }

        // 2. Templates popover: outside canvas tap dismisses without drawing/editing text
        await page.locator('#touch-templates-btn').tap();
        await page.locator('#touch-templates-popover').waitFor({ state: 'visible' });
        const popBox = await page.locator('#touch-templates-popover').boundingBox();
        assert.ok(popBox.x >= 0 && popBox.y >= 0 && popBox.x + popBox.width <= viewport.width + 1 && popBox.y + popBox.height <= viewport.height + 1);
        const dismissPoint = popBox.x >= 28
            ? { x: 14, y: Math.round(popBox.y + Math.min(120, popBox.height / 2)) }
            : (popBox.x + popBox.width + 24 <= viewport.width - 8
                ? { x: Math.round(popBox.x + popBox.width + 18), y: Math.round(popBox.y + 80) }
                : { x: Math.round(popBox.x + popBox.width / 2), y: Math.round(popBox.y + popBox.height + 20) });
        await page.touchscreen.tap(dismissPoint.x, dismissPoint.y);
        await page.locator('#touch-templates-popover').waitFor({ state: 'hidden' });
        assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length), 0, 'dismissing popover must not draw');
        assert.equal(await page.locator('.excalidraw-wysiwyg').count(), 0, 'dismissing popover must not open text editor');

        // 3. Load flowchart via touch UI & switch style presets
        await page.locator('#touch-templates-btn').tap();
        await page.locator('#preset-sketch').tap();
        await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().currentItemRoughness === 1 && __STAGE0_DEBUG__.getAppState().currentItemStrokeWidthKey === 'medium');
        await page.locator('#preset-standard').tap();
        await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().currentItemRoughness === 0 && __STAGE0_DEBUG__.getAppState().currentItemStrokeWidthKey === 'thin');
        await page.locator('#tpl-flowchart').tap();
        await page.locator('#touch-templates-popover').waitFor({ state: 'hidden' });
        await page.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length >= 5);
        const starterArrowCheck = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements()
            .filter((el) => el.type === 'arrow')
            .map((a) => ({
                dx: a.points?.at(-1)?.[0] ?? 999,
                dy: a.points?.at(-1)?.[1] ?? 0,
                startMode: a.startBinding?.mode,
                endMode: a.endBinding?.mode,
            })));
        assert.equal(starterArrowCheck.length, 2);
        for (const a of starterArrowCheck) {
            assert.ok(Math.abs(a.dx) <= 2 && a.dy > 20, `starter flowchart arrow must be vertical, got ${JSON.stringify(a)}`);
            assert.equal(a.startMode, 'orbit');
            assert.equal(a.endMode, 'orbit');
        }

        // 4. Tap a flowchart rectangle on canvas -> contextual selection bar appears, no overlap with bottom bar
        const rectTapPoint = await page.evaluate(() => {
            const s = __STAGE0_DEBUG__.getAppState();
            const r = __STAGE0_DEBUG__.getSceneElements().find((el) => el.type === 'rectangle');
            const host = document.querySelector('#canvas-host').getBoundingClientRect();
            return {
                x: Math.round((r.x + r.width / 2 + s.scrollX) * s.zoom.value + host.left),
                y: Math.round((r.y + r.height / 2 + s.zoom.value * 0 + s.scrollY) * s.zoom.value + host.top),
            };
        });
        await page.touchscreen.tap(rectTapPoint.x, rectTapPoint.y);
        await page.locator('#touch-selection-bar').waitFor({ state: 'visible' });
        if (viewport.width === 412) {
            await page.screenshot({ path: path.join(artifactDir, '412x850-selected.png'), timeout: 5000 });
        }
        const selBarGeom = await page.evaluate(() => {
            const bar = document.querySelector('#touch-selection-bar').getBoundingClientRect().toJSON();
            const bottom = document.querySelector('.App-bottom-bar')?.getBoundingClientRect().toJSON() || null;
            return { bar, bottom, vw: innerWidth, vh: innerHeight };
        });
        assert.ok(selBarGeom.bar.left >= 0 && selBarGeom.bar.right <= selBarGeom.vw + 1 && selBarGeom.bar.top >= 0 && selBarGeom.bar.bottom <= selBarGeom.vh + 1);
        if (selBarGeom.bottom) {
            assert.equal(overlaps(selBarGeom.bar, selBarGeom.bottom, 0), false, 'selection bar must not overlap App-bottom-bar');
        }

        // 5. Tap [↓ 下一步] -> creates bound node + arrow with 0.18.0 FixedPointBinding + drag-follow verification
        const beforeNodeCount = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
        await page.locator('#touch-selection-bar [data-action="node-down"]').tap();
        await page.waitForFunction((before) => __STAGE0_DEBUG__.getSceneElements().length === before + 3, beforeNodeCount);
        const bindingCheck = await page.evaluate(() => {
            const els = __STAGE0_DEBUG__.getSceneElements();
            const s = __STAGE0_DEBUG__.getAppState();
            const host = document.querySelector('#canvas-host').getBoundingClientRect();
            const arrow = els.filter((e) => e.type === 'arrow').at(-1);
            const src = els.find((e) => e.id === arrow.startBinding?.elementId);
            const dst = els.find((e) => e.id === arrow.endBinding?.elementId);
            return {
                hasStartFp: Array.isArray(arrow.startBinding?.fixedPoint),
                hasEndFp: Array.isArray(arrow.endBinding?.fixedPoint),
                startMode: arrow.startBinding?.mode,
                endMode: arrow.endBinding?.mode,
                srcHasArrow: Boolean(src?.boundElements?.some((b) => b.id === arrow.id)),
                dstHasArrow: Boolean(dst?.boundElements?.some((b) => b.id === arrow.id)),
                arrowId: arrow.id,
                arrowX: arrow.x,
                arrowY: arrow.y,
                arrowEndX: arrow.points?.at(-1)?.[0] ?? 0,
                arrowEndY: arrow.points?.at(-1)?.[1] ?? 0,
                dstCenter: dst ? {
                    x: Math.round((dst.x + dst.width / 2 + s.scrollX) * s.zoom.value + host.left),
                    y: Math.round((dst.y + dst.height / 2 + s.scrollY) * s.zoom.value + host.top),
                } : null,
            };
        });
        assert.equal(bindingCheck.hasStartFp, true);
        assert.equal(bindingCheck.hasEndFp, true);
        assert.equal(bindingCheck.startMode, 'orbit');
        assert.equal(bindingCheck.endMode, 'orbit');
        assert.equal(bindingCheck.srcHasArrow, true);
        assert.equal(bindingCheck.dstHasArrow, true);

        // Drag newly selected target shape with touch & verify bound arrow endpoint follows it
        if (bindingCheck.dstCenter) {
            await touchDrag(cdp, bindingCheck.dstCenter, { x: bindingCheck.dstCenter.x + 42, y: bindingCheck.dstCenter.y + 18 });
            const movedArrow = await page.evaluate(
                (id) => __STAGE0_DEBUG__.getSceneElements().find((e) => e.id === id),
                bindingCheck.arrowId,
            );
            const endX = movedArrow.points?.at(-1)?.[0] ?? 0;
            const endY = movedArrow.points?.at(-1)?.[1] ?? 0;
            assert.ok(
                Math.abs(movedArrow.x - bindingCheck.arrowX) > 5
                || Math.abs(movedArrow.y - bindingCheck.arrowY) > 5
                || Math.abs(endX - bindingCheck.arrowEndX) > 5
                || Math.abs(endY - bindingCheck.arrowEndY) > 5,
                'bound arrow must follow dragged connected shape',
            );
        }

        // Tablet-only: 4-direction + handles spawn connected node too
        if (expected === 'tablet') {
            await page.locator('#touch-connect-handles').waitFor({ state: 'visible' });
            const handleDot = page.locator('#touch-connect-handles .dp-connect-dot').first();
            const countBeforeHandle = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
            await handleDot.tap();
            await page.waitForFunction((before) => __STAGE0_DEBUG__.getSceneElements().length === before + 3, countBeforeHandle);
        }

        // 6. Tap [✎ 改字] -> opens .excalidraw-wysiwyg & hides custom bars, Escape exits
        await page.locator('#touch-selection-bar [data-action="edit-text"]').tap();
        await page.locator('.excalidraw-wysiwyg').waitFor({ state: 'visible' });
        await page.locator('#touch-selection-bar').waitFor({ state: 'hidden' });
        await page.locator('#touch-studio-bar').waitFor({ state: 'hidden' });
        await page.locator('.excalidraw-wysiwyg').press('Escape');
        await page.locator('.excalidraw-wysiwyg').waitFor({ state: 'hidden' });
        await page.locator('#touch-studio-bar').waitFor({ state: 'visible' });

        // 7. Two-finger tap Undo & Three-finger tap Redo & Two-finger Pinch-Zoom
        await page.evaluate(() => __STAGE0_DEBUG__.getHost().updateScene({ appState: { selectedElementIds: {} }, captureUpdate: 'NEVER' }));
        await page.waitForFunction(() => !Object.values(__STAGE0_DEBUG__.getAppState().selectedElementIds).some(Boolean));
        await page.waitForTimeout(350);

        const snapBeforeUndo = await page.evaluate(() => JSON.stringify(
            __STAGE0_DEBUG__.getSceneElements()
                .filter((e) => e.type !== 'arrow')
                .map((e) => [e.id, Math.round(e.x), Math.round(e.y)]),
        ));
        const tapA = { x: viewport.width - 95, y: viewport.height - 155 };
        const tapB = { x: viewport.width - 45, y: viewport.height - 155 };
        const tapC = { x: viewport.width - 70, y: viewport.height - 125 };
        await multiFingerTap(cdp, [tapA, tapB]);
        await page.waitForFunction((before) => JSON.stringify(
            __STAGE0_DEBUG__.getSceneElements()
                .filter((e) => e.type !== 'arrow')
                .map((e) => [e.id, Math.round(e.x), Math.round(e.y)]),
        ) !== before, snapBeforeUndo);
        await page.waitForTimeout(350);
        await multiFingerTap(cdp, [tapA, tapB, tapC]);
        await page.waitForFunction((before) => JSON.stringify(
            __STAGE0_DEBUG__.getSceneElements()
                .filter((e) => e.type !== 'arrow')
                .map((e) => [e.id, Math.round(e.x), Math.round(e.y)]),
        ) === before, snapBeforeUndo);
        await page.waitForTimeout(350);

        // Two-finger pinch zoom increases zoom, never triggers undo or document scroll
        const startZoom = await page.evaluate(() => __STAGE0_DEBUG__.getAppState().zoom.value);
        const countBeforePinch = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
        await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: 110, y: 155, id: 1 }, { x: 210, y: 155, id: 2 }],
        });
        for (let step = 1; step <= 6; step += 1) {
            await cdp.send('Input.dispatchTouchEvent', {
                type: 'touchMove',
                touchPoints: [{ x: 110 - step * 6, y: 155, id: 1 }, { x: 210 + step * 6, y: 155, id: 2 }],
            });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        assert.ok(await page.evaluate((z) => __STAGE0_DEBUG__.getAppState().zoom.value > z, startZoom), 'pinch must zoom in');
        assert.equal(await page.evaluate(() => scrollY), 0);
        assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length), countBeforePinch, 'pinch must not trigger undo');

        // 8. Multi-select group / duplicate / delete via #touch-selection-bar
        await page.evaluate(() => {
            const rects = __STAGE0_DEBUG__.getSceneElements().filter((e) => e.type === 'rectangle');
            __STAGE0_DEBUG__.getHost().updateScene({
                appState: { selectedElementIds: { [rects[0].id]: true, [rects[1].id]: true } },
            });
        });
        await page.locator('#touch-selection-bar [data-action="group"]').waitFor({ state: 'visible' });
        await page.locator('#touch-selection-bar [data-action="group"]').tap();
        await page.locator('#touch-selection-bar [data-action="ungroup"]').waitFor({ state: 'visible' });
        const countPreDup = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
        await page.locator('#touch-selection-bar [data-action="duplicate"]').tap();
        await page.waitForFunction((before) => __STAGE0_DEBUG__.getSceneElements().length > before, countPreDup);
        const countPostDup = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
        await page.locator('#touch-selection-bar [data-action="delete"]').tap();
        await page.waitForFunction((before) => __STAGE0_DEBUG__.getSceneElements().length < before, countPostDup);

        await page.screenshot({ path: path.join(artifactDir, `${viewport.width}x${viewport.height}-${expected}.png`), timeout: 5000 });

        // 9. Extra checks on 412x850: Mermaid dialog, Library sidebar, orientation flip, 10x heap bench
        if (viewport.width === 412) {
            await page.evaluate(() => __STAGE0_DEBUG__.getHost().openMermaidDialog());
            await page.locator('.ttd-dialog').waitFor({ state: 'visible' });
            await page.locator('#touch-studio-bar').waitFor({ state: 'hidden' });
            await page.locator('.ttd-dialog .Dialog__close').tap();
            await page.locator('.ttd-dialog').waitFor({ state: 'hidden' });
            await page.locator('#touch-studio-bar').waitFor({ state: 'visible' });

            await page.locator('.sidebar-trigger').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().openSidebar?.tab === 'library');
            await page.locator('#touch-studio-bar').waitFor({ state: 'hidden' });
            await page.getByRole('button', { name: '关闭', exact: true }).tap();
            await page.locator('#touch-studio-bar').waitFor({ state: 'visible' });

            // 8b. Module B (phone): 5 diagram templates, directional ⊕ handles on phone, de-overlapped selection bar, theme switch & bidirectional Outline drawer
            await page.locator('#touch-templates-btn').tap();
            await page.locator('#touch-templates-popover').waitFor({ state: 'visible' });
            for (const layoutId of ['tpl-mindmap', 'tpl-logic', 'tpl-org', 'tpl-tree', 'tpl-timeline']) {
                assert.equal(await page.locator(`#${layoutId}`).isVisible(), true, `${layoutId} missing`);
            }
            assert.ok(await page.locator('#touch-themes-grid [data-mindmap-theme]').count() >= 6);
            await page.locator('#tpl-mindmap').tap();
            await page.locator('#touch-templates-popover').waitFor({ state: 'hidden' });
            await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.layout === 'mindmap');

            // Select branch node 2 (bottom/right child) on phone -> selection bar avoids covering root node & directional ⊕ handle appears
            const branch2TapPoint = await page.evaluate(() => {
                const s = __STAGE0_DEBUG__.getAppState();
                const info = __STAGE0_DEBUG__.getMindmapInfo();
                const targetId = info.tree.children[info.tree.children.length - 1].id;
                const r = __STAGE0_DEBUG__.getSceneElements().find((el) => el.id === targetId);
                const host = document.querySelector('#canvas-host').getBoundingClientRect();
                return {
                    id: targetId,
                    x: Math.round((r.x + r.width / 2 + s.scrollX) * s.zoom.value + host.left),
                    y: Math.round((r.y + r.height / 2 + s.scrollY) * s.zoom.value + host.top),
                };
            });
            await page.touchscreen.tap(branch2TapPoint.x, branch2TapPoint.y);
            await page.locator('#touch-selection-bar').waitFor({ state: 'visible' });
            await page.locator('#touch-connect-handles .dp-connect-dot').first().waitFor({ state: 'visible' });
            const phoneDeOverlap = await page.evaluate(() => {
                const s = __STAGE0_DEBUG__.getAppState();
                const info = __STAGE0_DEBUG__.getMindmapInfo();
                const root = __STAGE0_DEBUG__.getSceneElements().find((el) => el.id === info.tree.id);
                const host = document.querySelector('#canvas-host').getBoundingClientRect();
                const rootRect = {
                    left: (root.x + s.scrollX) * s.zoom.value + host.left,
                    top: (root.y + s.scrollY) * s.zoom.value + host.top,
                    right: (root.x + root.width + s.scrollX) * s.zoom.value + host.left,
                    bottom: (root.y + root.height + s.scrollY) * s.zoom.value + host.top,
                };
                const barRect = document.querySelector('#touch-selection-bar').getBoundingClientRect().toJSON();
                const dots = [...document.querySelectorAll('#touch-connect-handles .dp-connect-dot')].map((d) => d.getBoundingClientRect().toJSON());
                return { rootRect, barRect, dots };
            });
            assert.equal(overlaps(phoneDeOverlap.barRect, phoneDeOverlap.rootRect, 0), false, 'selection bar must not overlap root mindmap node');
            for (const d of phoneDeOverlap.dots) {
                assert.equal(overlaps(phoneDeOverlap.barRect, d, 0), false, 'directional handle must not overlap selection bar');
            }

            // Tap phone directional ⊕ child handle -> adds child & keeps non-overlapping layout
            const beforeMindmapNodes = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().filter((e) => e.customData?.dumbpad?.role === 'mindmap-node').length);
            await page.locator('#touch-connect-handles .dp-connect-dot[data-action="child"]').first().tap();
            await page.waitForFunction((prevNodes) => {
                const nodes = __STAGE0_DEBUG__.getSceneElements().filter((e) => e.customData?.dumbpad?.role === 'mindmap-node');
                return nodes.length === prevNodes + 1;
            }, beforeMindmapNodes);

            // Switch layout to org & timeline + apply forest theme via popover, preserving child additions
            await page.locator('#touch-templates-btn').tap();
            await page.locator('#tpl-org').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.layout === 'org');
            await page.locator('#touch-templates-btn').tap();
            await page.locator('#tpl-timeline').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.layout === 'timeline');
            await page.locator('#touch-templates-btn').tap();
            await page.locator('#touch-themes-grid [data-mindmap-theme="forest"]').tap();
            await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.theme === 'forest');
            await page.locator('#touch-popover-backdrop').tap({ position: { x: 14, y: 120 } });
            await page.locator('#touch-templates-popover').waitFor({ state: 'hidden' });

            // Open Outline drawer from #touch-outline-btn, edit root title + add child, verify live canvas sync
            await page.locator('#touch-outline-btn').tap();
            await page.getByTestId('mindmap-outline-drawer').waitFor({ state: 'visible' });
            await page.locator('#touch-studio-bar').waitFor({ state: 'hidden' });
            const rootInput = page.getByTestId('outline-node-input').first();
            await rootInput.fill('模块B演进导图');
            await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.tree?.text === '模块B演进导图');
            const nodeCountBeforeOutlineAdd = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().filter((e) => e.customData?.dumbpad?.role === 'mindmap-node').length);
            await page.getByTestId('outline-add-child').tap();
            await page.waitForFunction((n) => __STAGE0_DEBUG__.getSceneElements().filter((e) => e.customData?.dumbpad?.role === 'mindmap-node').length === n + 1, nodeCountBeforeOutlineAdd);
            await page.getByTestId('outline-close').tap();
            await page.getByTestId('mindmap-outline-drawer').waitFor({ state: 'hidden' });
            await page.locator('#touch-studio-bar').waitFor({ state: 'visible' });

            const beforeRotation = await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().map((el) => el.id));
            await page.locator('#touch-templates-btn').tap();
            await page.setViewportSize({ width: 850, height: 412 });
            await assertTouchLayout(page, 'phone');
            assert.equal(await page.locator('#touch-templates-popover').isVisible(), false);
            assert.deepEqual(await page.evaluate(() => __STAGE0_DEBUG__.getSceneElements().map((el) => el.id)), beforeRotation);
            await page.setViewportSize(viewport);
            await assertTouchLayout(page, 'phone');

            await page.locator('#touch-templates-btn').tap();
            await page.locator('#touch-toggle-hud').tap();
            await page.locator('#stage0-hud').waitFor({ state: 'visible' });
            await page.locator('#btn-mem-bench').click();
            await page.waitForFunction(() => !document.querySelector('#btn-mem-bench').disabled, undefined, { timeout: 15000 });
            const heap = await page.locator('#hud-heap').innerText();
            assert.match(heap, /Δ|10\/10/);
            const delta = heap.match(/Δ([+-]?[\d.]+)/);
            if (delta) assert.ok(Number(delta[1]) < 25, heap);
            console.log(`Heap sample (Chrome, no forced GC): ${heap}`);
        }
        if (viewport.width === 1024) {
            await page.evaluate(() => __STAGE0_DEBUG__.loadFlowchartTemplate('sketch'));
            await page.evaluate(() => document.fonts.ready);
            const preview = Buffer.from(await page.evaluate(() => __STAGE0_DEBUG__.exportWebpBase64()), 'base64');
            assert.equal(preview.subarray(0, 4).toString(), 'RIFF');
            assert.equal(preview.subarray(8, 12).toString(), 'WEBP');
            fs.writeFileSync(path.join(artifactDir, 'canvas-preview.webp'), preview);
        }

        assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getMetrics().externalCount), 0);
        assert.deepEqual(errors, []);
        console.log(`PASS ${expected} ${viewport.width}x${viewport.height}: touch layout, menus, templates, FixedPointBinding, gestures, overlays`);
    } catch (error) {
        console.error(await page.evaluate(() => ({
            touchUi: document.body.dataset.touchUi,
            tool: window.__STAGE0_DEBUG__?.getAppState()?.activeTool,
            dialog: window.__STAGE0_DEBUG__?.getAppState()?.openDialog,
        })));
        throw error;
    } finally {
        await page.close();
    }
}

async function testDesktop(browser, url) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
        await page.addInitScript(() => {
            delete window.showOpenFilePicker;
            delete window.showSaveFilePicker;
        });
        await ready(page, url);
        assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getTouchMode()), 'none');
        const desktopNativeCheck = await page.evaluate(() => {
            const shell = document.querySelector('.dp-excalidraw-shell');
            const svg = document.querySelector('.App-toolbar [data-testid="toolbar-freedraw"] .ToolIcon__icon svg');
            return {
                surface: shell?.dataset?.dpTouchSurface,
                svgOpacity: svg ? getComputedStyle(svg).opacity : '',
            };
        });
        assert.equal(desktopNativeCheck.surface, 'none');
        assert.equal(desktopNativeCheck.svgOpacity, '1', 'desktop native toolbar svg must stay 100% untouched');
        assert.equal(await page.locator('[data-testid="touch-tool-config-popover"]').count(), 0);
        assert.equal(await page.locator('#touch-studio-bar').isVisible(), false);
        assert.equal(await page.locator('#touch-selection-bar').isVisible(), false);
        assert.equal(await page.locator('#touch-connect-handles').isVisible(), false);
        assert.equal(await page.getByTestId('toolbar-rectangle').isVisible(), true);
        assert.equal(await page.getByTestId('toolbar-stickynote').isVisible(), true);
        assert.ok(await page.locator('.minimap-toggle').isVisible());

        await page.getByTestId('main-menu-trigger').click();
        for (const tid of ['load-button', 'json-export-button', 'image-export-button']) {
            assert.equal(await page.getByTestId(tid).isVisible(), true, tid);
        }
        const darkModeRadio = page.locator('input[name="theme"][aria-label*="深色模式"]');
        assert.equal(await darkModeRadio.isVisible(), true);

        const fileChooser = page.waitForEvent('filechooser');
        await page.getByTestId('load-button').click();
        const chooser = await fileChooser;
        await chooser.setFiles({
            name: 'roundtrip.excalidraw',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: { viewBackgroundColor: '#f8f9fa' } })),
        });
        await page.waitForFunction(() => __STAGE0_DEBUG__.getAppState().viewBackgroundColor === '#f8f9fa');
        if (await darkModeRadio.count() === 0 || !(await darkModeRadio.isVisible())) {
            await page.getByTestId('main-menu-trigger').click();
        }
        await darkModeRadio.click();
        await page.waitForFunction(() => document.body.dataset.theme === 'dark' && __STAGE0_DEBUG__.getAppState().theme === 'dark');
        await page.screenshot({ path: path.join(artifactDir, 'desktop-dark.png'), timeout: 5000 });
        await page.evaluate(() => __STAGE0_DEBUG__.loadFlowchartTemplate('standard'));
        if (await page.getByTestId('json-export-button').count() === 0 || !(await page.getByTestId('json-export-button').isVisible())) {
            await page.getByTestId('main-menu-trigger').click();
        }
        await page.getByTestId('json-export-button').click();
        const download = page.waitForEvent('download');
        await page.getByRole('button', { name: '保存为文件', exact: true }).click();
        const exported = JSON.parse(fs.readFileSync(await (await download).path(), 'utf8'));
        assert.equal(exported.type, 'excalidraw');
        assert.ok(exported.elements.length > 3);

        // Desktop Module B: outline drawer reachable cleanly from native MainMenu without polluting idle desktop DOM
        await page.getByTestId('main-menu-trigger').click();
        await page.getByTestId('menu-mindmap-outline').click();
        await page.getByTestId('mindmap-outline-drawer').waitFor({ state: 'visible' });
        await page.getByTestId('outline-create-logic').click();
        await page.waitForFunction(() => __STAGE0_DEBUG__.getMindmapInfo()?.layout === 'logic');
        await page.getByTestId('outline-close').click();
        await page.getByTestId('mindmap-outline-drawer').waitFor({ state: 'hidden' });

        assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getMetrics().externalCount), 0);
        assert.deepEqual(errors, []);
        console.log('PASS desktop: native 0.18.0 toolbar, minimap, file import, JSON download, theme');
    } finally {
        await page.close();
    }
}

async function main() {
    const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');
    fs.mkdirSync(artifactDir, { recursive: true });
    const app = express();
    app.use(express.static(path.resolve(__dirname, '../../public')));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    try {
        const browser = await chromium.launch({ channel: 'chrome' });
        try {
            const url = process.argv[2] || `http://127.0.0.1:${server.address().port}/vendor/excalidraw/spike.html`;
            await testDesktop(browser, url);
            for (const [width, height, layout] of [[320, 720, 'phone'], [412, 850, 'phone'], [850, 412, 'phone'], [768, 1024, 'tablet'], [1024, 768, 'tablet']]) {
                await testTouchSurface(browser, url, { width, height }, layout);
            }
            console.log(`Stage 0 responsive Chrome regression passed. Screenshots: ${artifactDir}`);
        } finally {
            await browser.close();
        }
    } finally {
        server.close();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
