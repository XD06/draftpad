const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const artifactDir = path.join(os.tmpdir(), 'dumbpad-stage0-step2');

async function drawMousePolyline(page, waypoints, { stepsPerEdge = 8, holdAtEnd = false } = {}) {
    await page.mouse.move(waypoints[0][0], waypoints[0][1]);
    await page.mouse.down();
    for (let i = 1; i < waypoints.length; i += 1) {
        const [tx, ty] = waypoints[i];
        await page.mouse.move(tx, ty, { steps: stepsPerEdge });
    }
    if (!holdAtEnd) {
        await page.mouse.up();
    }
}

async function testTools(browser, url) {
    fs.mkdirSync(artifactDir, { recursive: true });
    const desktop = await browser.newPage({ viewport: { width: 1250, height: 820 } });
    const mobile = await browser.newPage({ viewport: { width: 412, height: 850 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    mobile.setDefaultTimeout(5000);
    const errors = [];
    const waitForTool = (page, tool) => page.waitForFunction(
        (expected) => __STAGE0_DEBUG__.getAppState().activeTool.type === expected, tool,
        { timeout: 5000 },
    );
    const waitForScene = (page, types) => page.waitForFunction(
        (expected) => JSON.stringify(__STAGE0_DEBUG__.getSceneElements().map((element) => element.type)) === JSON.stringify(expected), types,
        { timeout: 5000 },
    );
    const dragMouse = async (page, x, y) => {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 72, y + 48, { steps: 6 });
        await page.mouse.up();
    };

    try {
        for (const page of [desktop, mobile]) {
            page.on('pageerror', (error) => errors.push(error.message));
            await page.goto(url);
            await page.waitForFunction(() => window.__STAGE0_DEBUG__?.getAppState() && !__STAGE0_DEBUG__.getAppState().isLoading);
        }

        // Desktop stays 100% pure native excalidraw.com (zero custom touch overlays)
        assert.equal(await desktop.evaluate(() => __STAGE0_DEBUG__.getTouchMode()), 'none');
        assert.equal(await desktop.locator('#touch-studio-bar').isVisible(), false);
        assert.equal(await desktop.locator('#touch-selection-bar').isVisible(), false);
        assert.equal(await desktop.locator('#touch-connect-handles').isVisible(), false);

        const desktopTypes = [];
        for (const [tool, x, y] of [['rectangle', 340, 390], ['freedraw', 510, 480], ['arrow', 750, 350]]) {
            await desktop.getByTestId(`toolbar-${tool}`).click();
            await waitForTool(desktop, tool);
            await desktop.locator('.App-menu__left').waitFor({ state: 'visible' });
            await dragMouse(desktop, x, y);
            desktopTypes.push(tool);
            await waitForScene(desktop, desktopTypes);
        }

        // Verify native 0.18.0-30a4c63 extra tools (sticky note / minimap toggle) exist on desktop
        assert.ok(await desktop.getByTestId('toolbar-stickynote').isVisible());
        assert.ok(await desktop.locator('.minimap-toggle').count() >= 1);

        // Step 2 Desktop: Extended Autoshape live shadow preview + release commit + native non-regression + native Library
        await desktop.evaluate(() => {
            __STAGE0_DEBUG__.getHost().updateScene({
                elements: [],
                appState: {
                    currentItemStrokeColor: '#e03131',
                    currentItemBackgroundColor: '#fff3bf',
                    currentItemFillStyle: 'solid',
                    currentItemOpacity: 100,
                },
            });
        });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 0);

        const autoshapeBtn = desktop.getByTestId('toolbar-autoshape');
        if (!(await autoshapeBtn.isVisible().catch(() => false))) {
            await desktop.locator('.App-toolbar__extra-tools-trigger').click();
        }
        await autoshapeBtn.click();
        await waitForTool(desktop, 'autoshape');

        // 1) Draw a triangle with autoshape & verify live translucent shadow preview BEFORE mouseup (clear of .App-menu__left x<=211)
        await drawMousePolyline(desktop, [[260, 320], [360, 160], [460, 320], [262, 318]], { stepsPerEdge: 10, holdAtEnd: true });
        await desktop.waitForFunction(() => {
            const ne = __STAGE0_DEBUG__.getAppState().newElement;
            return ne && ne.type === 'line' && ne.polygon === true && ne.points?.length === 4;
        });
        const previewTri = await desktop.evaluate(() => __STAGE0_DEBUG__.getAppState().newElement);
        assert.equal(previewTri.type, 'line');
        assert.equal(previewTri.polygon, true);
        assert.equal(previewTri.points.length, 4);
        assert.ok(previewTri.opacity < 100, `expected translucent live preview opacity < 100, got ${previewTri.opacity}`);
        await desktop.screenshot({ path: path.join(artifactDir, 'autoshape-triangle-preview.png'), timeout: 5000 });
        await desktop.mouse.up();
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 1);
        const committedTri = await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[0]);
        assert.equal(committedTri.type, 'line');
        assert.equal(committedTri.polygon, true);
        assert.equal(committedTri.points.length, 4);
        assert.equal(committedTri.opacity, 100);

        // 2) Draw a 5-point pentagram star via autoshape
        const starWaypoints = [];
        for (let k = 0; k <= 5; k += 1) {
            const a = -Math.PI / 2 + (((k * 2) % 5) * 2 * Math.PI) / 5;
            starWaypoints.push([600 + 80 * Math.cos(a), 240 + 80 * Math.sin(a)]);
        }
        await drawMousePolyline(desktop, starWaypoints, { stepsPerEdge: 9 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 2);
        const committedStar = await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[1]);
        assert.equal(committedStar.type, 'line');
        assert.equal(committedStar.polygon, true);
        assert.equal(committedStar.points.length, 11);

        // 3) Draw a hexagon via autoshape
        const hexWaypoints = [];
        for (let k = 0; k <= 6; k += 1) {
            const a = (k * 2 * Math.PI) / 6;
            hexWaypoints.push([830 + 80 * Math.cos(a), 240 + 72 * Math.sin(a)]);
        }
        await drawMousePolyline(desktop, hexWaypoints, { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 3);
        const committedHex = await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[2]);
        assert.equal(committedHex.type, 'line');
        assert.equal(committedHex.polygon, true);
        assert.equal(committedHex.points.length, 7);

        // 4) Native rectangle & ellipse MUST still work via autoshape (no stealing)
        await drawMousePolyline(desktop, [[260, 420], [430, 420], [430, 530], [260, 530], [261, 422]], { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 4);
        assert.equal(await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[3].type), 'rectangle');

        const circleWaypoints = [];
        for (let i = 0; i <= 40; i += 1) {
            const a = (i / 40) * Math.PI * 2;
            circleWaypoints.push([590 + 70 * Math.cos(a), 475 + 70 * Math.sin(a)]);
        }
        await drawMousePolyline(desktop, circleWaypoints, { stepsPerEdge: 2 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 5);
        assert.equal(await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[4].type), 'ellipse');

        // 5) Draw a transparent triangle and bucket-fill it to confirm polygon compatibility with bucketfill
        await desktop.evaluate(() => {
            __STAGE0_DEBUG__.getHost().updateScene({
                appState: { currentItemBackgroundColor: 'transparent', currentItemStrokeColor: '#1971c2' },
            });
        });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getAppState().currentItemBackgroundColor === 'transparent');
        await drawMousePolyline(desktop, [[730, 540], [820, 390], [910, 540], [732, 538]], { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 6);
        const bucketBtn = desktop.getByTestId('toolbar-bucketfill');
        if (!(await bucketBtn.isVisible().catch(() => false))) {
            await desktop.locator('.App-toolbar__extra-tools-trigger').click();
        }
        await bucketBtn.click();
        await waitForTool(desktop, 'bucketfill');
        await desktop.evaluate(() => {
            __STAGE0_DEBUG__.getHost().updateScene({
                appState: { currentItemBackgroundColor: '#a5d8ff' },
            });
        });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getAppState().currentItemBackgroundColor === '#a5d8ff');
        await desktop.mouse.click(820, 495);
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 7);
        assert.equal(
            await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements().some((el) => el.type === 'line' && el.polygon === true && el.backgroundColor === '#a5d8ff')),
            true,
            'bucketfill must fill inside closed autoshape polygon',
        );

        // 6) Desktop native Library sidebar displays the 13 preloaded offline extended shapes
        await desktop.locator('.sidebar-trigger').click();
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getAppState().openSidebar?.tab === 'library');
        await desktop.waitForFunction(() => document.querySelectorAll('.library-unit').length >= 13);
        await desktop.screenshot({ path: path.join(artifactDir, 'desktop-library-extended.png'), timeout: 5000 });
        await desktop.keyboard.press('Escape');
        await desktop.waitForFunction(() => !__STAGE0_DEBUG__.getAppState().openSidebar);

        // 7) Module A Desktop E2E: boundary trim/extend, arrow magnetic anchor snapping, and near-closed autoshape recovery
        await desktop.evaluate(() => {
            __STAGE0_DEBUG__.getHost().updateScene({
                elements: [
                    {
                        id: 'snapRectA',
                        type: 'rectangle',
                        x: 280,
                        y: 220,
                        width: 180,
                        height: 120,
                        angle: 0,
                        strokeColor: '#1e1e1e',
                        backgroundColor: 'transparent',
                        fillStyle: 'solid',
                        strokeWidth: 2,
                        strokeStyle: 'solid',
                        roughness: 0,
                        opacity: 100,
                        groupIds: [],
                        roundness: null,
                        seed: 101,
                        version: 1,
                        versionNonce: 101,
                        isDeleted: false,
                        boundElements: [],
                    },
                    {
                        id: 'snapRectB',
                        type: 'rectangle',
                        x: 620,
                        y: 220,
                        width: 180,
                        height: 120,
                        angle: 0,
                        strokeColor: '#1e1e1e',
                        backgroundColor: 'transparent',
                        fillStyle: 'solid',
                        strokeWidth: 2,
                        strokeStyle: 'solid',
                        roughness: 0,
                        opacity: 100,
                        groupIds: [],
                        roundness: null,
                        seed: 102,
                        version: 1,
                        versionNonce: 102,
                        isDeleted: false,
                        boundElements: [],
                    },
                ],
                appState: {
                    scrollX: 0,
                    scrollY: 0,
                    zoom: { value: 1 },
                },
            });
        });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().length === 2);

        // 7a. Divider line inside snapRectA (close 10px overshoot left, 10px undershoot right) -> snaps to [280..460]
        await desktop.getByTestId('toolbar-line').click();
        await waitForTool(desktop, 'line');
        await drawMousePolyline(desktop, [[270, 278], [450, 282]], { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => {
            const line = __STAGE0_DEBUG__.getSceneElements().find((el) => el.type === 'line' && !el.polygon);
            return line && Math.abs(line.x - 280) <= 1.5 && Math.abs((line.x + line.points[1][0]) - 460) <= 1.5;
        });

        // Distant inner line (30px away from left/right borders) must NOT be yanked to edges
        await desktop.getByTestId('toolbar-line').click();
        await waitForTool(desktop, 'line');
        await drawMousePolyline(desktop, [[310, 312], [430, 312]], { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().filter((el) => el.type === 'line' && !el.polygon).length === 2);
        await desktop.waitForTimeout(120);
        const distantLine = await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements().filter((el) => el.type === 'line' && !el.polygon)[1]);
        assert.ok(Math.abs(distantLine.x - 310) <= 1.5 && Math.abs((distantLine.x + distantLine.points[1][0]) - 430) <= 1.5, 'distant line must not over-snap');

        // 7b. Arrow drawn close (~10px off edge near midpoint) between snapRectA and snapRectB -> snaps + FixedPointBinding
        await desktop.getByTestId('toolbar-arrow').click();
        await waitForTool(desktop, 'arrow');
        await drawMousePolyline(desktop, [[450, 276], [630, 286]], { stepsPerEdge: 8 });
        await desktop.waitForFunction(() => {
            const els = __STAGE0_DEBUG__.getSceneElements();
            const arr = els.find((el) => el.type === 'arrow');
            const rectA = els.find((el) => el.id === 'snapRectA');
            const rectB = els.find((el) => el.id === 'snapRectB');
            return Boolean(
                arr
                && arr.startBinding?.elementId === 'snapRectA'
                && arr.endBinding?.elementId === 'snapRectB'
                && Math.abs(arr.x - 460) <= 1.5
                && Math.abs((arr.x + arr.points[arr.points.length - 1][0]) - 620) <= 1.5
                && rectA?.boundElements?.some((b) => b.id === arr.id)
                && rectB?.boundElements?.some((b) => b.id === arr.id)
            );
        });

        // 7c. Small-gap hand-drawn circle (~12% gap) under autoshape -> snaps to native ellipse;
        //     wide-gap open C-arc (~30% gap) must stay freedraw without over-closure
        if (!(await desktop.getByTestId('toolbar-autoshape').isVisible().catch(() => false))) {
            await desktop.locator('.App-toolbar__extra-tools-trigger').click();
        }
        await desktop.getByTestId('toolbar-autoshape').click();
        await waitForTool(desktop, 'autoshape');
        const openCircleWaypoints = [];
        for (let i = 0; i <= 42; i += 1) {
            const a = (i / 42) * (Math.PI * 2 * 0.88);
            openCircleWaypoints.push([520 + 68 * Math.cos(a), 500 + 68 * Math.sin(a)]);
        }
        await drawMousePolyline(desktop, openCircleWaypoints, { stepsPerEdge: 2 });
        await desktop.waitForFunction(() => __STAGE0_DEBUG__.getSceneElements().some((el) => el.type === 'ellipse'));

        assert.equal(await desktop.evaluate(() => __STAGE0_DEBUG__.getAppState().activeTool.type), 'autoshape');
        const beforeWideArcCount = await desktop.evaluate(() => __STAGE0_DEBUG__.getSceneElements().length);
        const wideArcWaypoints = [];
        for (let i = 0; i <= 32; i += 1) {
            const a = (i / 32) * (Math.PI * 2 * 0.70);
            wideArcWaypoints.push([860 + 68 * Math.cos(a), 500 + 68 * Math.sin(a)]);
        }
        await drawMousePolyline(desktop, wideArcWaypoints, { stepsPerEdge: 2 });
        await desktop.waitForTimeout(150);
        const afterWideArc = await desktop.evaluate(() => ({
            count: __STAGE0_DEBUG__.getSceneElements().length,
            ellipses: __STAGE0_DEBUG__.getSceneElements().filter((el) => el.type === 'ellipse').length,
            polygons: __STAGE0_DEBUG__.getSceneElements().filter((el) => el.type === 'line' && el.polygon).length,
        }));
        assert.equal(afterWideArc.ellipses, 1, 'wide ~30% open C-arc must not over-close into a second ellipse');
        assert.equal(afterWideArc.polygons, 0, 'wide ~30% open C-arc must not over-close into a polygon');
        assert.equal(afterWideArc.count, beforeWideArcCount, 'unrecognized wide open C-arc under autoshape must not commit a closed shape');

        // Mobile phone touch + stylus + palm rejection + explicit pen-only toggle
        assert.equal(await mobile.evaluate(() => __STAGE0_DEBUG__.getTouchMode()), 'phone');
        const cdp = await mobile.context().newCDPSession(mobile);
        const touch = (type, ...points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points });
        const pen = (type, x, y) => cdp.send('Input.dispatchMouseEvent', {
            type, x, y, pointerType: 'pen', button: type === 'mouseMoved' ? 'none' : 'left',
            buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, force: 0.6,
        });
        const dragTouch = async (x, y, checkLongPress = false) => {
            await touch('touchStart', { x, y });
            if (checkLongPress) {
                await mobile.waitForTimeout(650);
                assert.equal(await mobile.locator('.context-menu').count(), 0, 'a slow brush stroke must not open the context menu');
            }
            for (let step = 1; step <= 6; step += 1) {
                await touch('touchMove', { x: x + step * 12, y: y + step * 8 });
            }
            await touch('touchEnd');
        };

        const brush = mobile.locator('.mobile-toolbar [data-testid="toolbar-freedraw"]');
        await brush.tap();
        await waitForTool(mobile, 'freedraw');

        // Stylus stroke with concurrent palm touch: stroke completes intact & does NOT auto-lock penMode
        await pen('mousePressed', 70, 260);
        await pen('mouseMoved', 110, 290);
        await touch('touchStart', { x: 280, y: 560 });
        await touch('touchMove', { x: 300, y: 580 });
        await touch('touchEnd');
        await pen('mouseMoved', 165, 328);
        await pen('mouseReleased', 165, 328);
        await waitForScene(mobile, ['freedraw']);
        assert.equal(await mobile.evaluate(() => __STAGE0_DEBUG__.getAppState().penMode), false, 'pen use must not latch pen-only mode');
        assert.ok(await mobile.evaluate(() => __STAGE0_DEBUG__.getSceneElements()[0].width >= 80), 'palm release must not truncate the pen stroke');

        // Finger immediately draws right after stylus
        await dragTouch(110, 440);
        await waitForScene(mobile, ['freedraw', 'freedraw']);

        // Explicit pen-only toggle via touch studio bar
        const penOnly = mobile.locator('#touch-pen-only-btn');
        await penOnly.tap();
        await mobile.waitForFunction(() => __STAGE0_DEBUG__.getAppState().penMode === true);
        await dragTouch(220, 520);
        await waitForScene(mobile, ['freedraw', 'freedraw']);
        await penOnly.tap();
        await mobile.waitForFunction(() => __STAGE0_DEBUG__.getAppState().penMode === false);

        // Slow brush touch start does not pop up context menu
        await dragTouch(220, 520, true);
        await waitForScene(mobile, ['freedraw', 'freedraw', 'freedraw']);

        for (const page of [desktop, mobile]) {
            assert.equal(await page.evaluate(() => __STAGE0_DEBUG__.getMetrics().externalCount), 0);
        }
        assert.deepEqual(errors, []);
    } finally {
        await Promise.all([desktop.close(), mobile.close()]);
    }
}

async function main() {
    const { chromium } = require(process.env.DUMBPAD_PLAYWRIGHT_MODULE || 'playwright');
    const app = express();
    app.use(express.static(path.resolve(__dirname, '../../public')));
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const url = process.argv[2] || `http://127.0.0.1:${server.address().port}/vendor/excalidraw/spike.html`;
        const browser = await chromium.launch({ channel: 'chrome' });
        try {
            await testTools(browser, url);
            console.log('Excalidraw spike tools passed (desktop native + touch/pen/palm rejection; no external requests).');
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
