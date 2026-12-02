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
    return !(a.right + gap <= b.left || a.left - gap >= b.right || a.bottom + gap <= b.top || a.top - gap >= b.bottom);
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
            await page.locator('.mobile-toolbar [data-testid="toolbar-selection"]').tap();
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
