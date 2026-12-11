/**
 * 综合体验简化与动效系统回归门禁：
 * 1) 全量 11 份 CSS 样式表不得包含 `transition: all`，且全部遵守 `prefers-reduced-motion: reduce`；
 * 2) 校验 GPU 合成优先（上传进度条 scaleX、Today Drafts 翻页、抽屉关闭首帧回流）、预览表配色混色与数字等宽 tabular-nums；
 * 3) 真实运行时验证 `ConfirmationManager` 无障碍语义、高危默认聚焦取消、Tab 焦点圈、Escape 关闭及焦点归还；
 * 4) 真实运行时验证 `renderShareErrorPage` 的 XSS 转义、暗黑模式跟随与减动效规则。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const CSS_DIR = path.join(ROOT, 'public', 'Assets');
const EXPECTED_CSS_FILES = [
    'attachment-viewer-modal.css',
    'canvas.css',
    'coauthor.css',
    'desktop-workbench.css',
    'intelligence.css',
    'ios-theme.css',
    'login.css',
    'preview-styles.css',
    'styles.css',
    'thoughts.css',
    'today-drafts.css',
];

let failures = 0;
function check(name, condition, detail) {
    if (condition) {
        console.log(`PASS ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL ${name}`);
        if (detail !== undefined) console.error(`  ${detail}`);
    }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
    // 1. All stylesheets avoid transition: all and support prefers-reduced-motion: reduce
    const actualCss = fs.readdirSync(CSS_DIR).filter((f) => f.endsWith('.css')).sort();
    check(
        'all 11 stylesheets exist under public/Assets',
        JSON.stringify(actualCss) === JSON.stringify(EXPECTED_CSS_FILES.slice().sort()),
        actualCss.join(', ')
    );

    for (const file of EXPECTED_CSS_FILES) {
        const css = fs.readFileSync(path.join(CSS_DIR, file), 'utf8');
        check(`${file} has zero transition: all`, !/transition\s*:\s*all\b/i.test(css));
        check(
            `${file} defines @media (prefers-reduced-motion: reduce)`,
            /@media\b[^{]*prefers-reduced-motion\s*:\s*reduce/i.test(css)
        );
    }

    // 2. Targeted CSS & JS motion / UX hooks
    const previewCss = fs.readFileSync(path.join(CSS_DIR, 'preview-styles.css'), 'utf8');
    check(
        'preview-styles.css replaces broken rgba(var(--primary/secondary-color)) with color-mix',
        previewCss.includes('color-mix(in srgb,')
        && !previewCss.includes('rgba(var(--primary-color)')
        && !previewCss.includes('rgba(var(--secondary-color)')
    );

    const stylesCss = fs.readFileSync(path.join(CSS_DIR, 'styles.css'), 'utf8');
    check('styles.css animates upload bar with GPU scaleX', stylesCss.includes('transform: scaleX(var(--upload-scale'));
    check('styles.css applies tabular-nums to numeric counters', stylesCss.includes('font-variant-numeric: tabular-nums;'));

    const drawerJs = fs.readFileSync(path.join(ROOT, 'public/managers/mobile-drawer-gestures.js'), 'utf8');
    check('mobile-drawer-gestures.js forces layout before closing', drawerJs.includes('void drawer.offsetWidth;'));

    const draftsJs = fs.readFileSync(path.join(ROOT, 'public/managers/today-drafts/today-drafts-manager.js'), 'utf8');
    check(
        'today-drafts-manager.js uses GPU scaleX(-1) flip & prefersReducedMotion',
        draftsJs.includes('scaleX(-1)') && draftsJs.includes('prefersReducedMotion()')
    );

    const thoughtsJs = fs.readFileSync(path.join(ROOT, 'public/managers/thoughts.js'), 'utf8');
    check(
        'thoughts.js guards scrollIntoView with prefersReducedMotion and provides 清除筛选',
        thoughtsJs.includes('prefersReducedMotion()')
        && thoughtsJs.includes("behavior: 'auto'")
        && thoughtsJs.includes('data-clear-all-filters')
    );

    const shareRendererJs = fs.readFileSync(path.join(ROOT, 'scripts/share-renderer.js'), 'utf8');
    check(
        'share-renderer.js marks lightbox dialog modal and uses honest copy helper',
        shareRendererJs.includes('id="lightbox" role="dialog" aria-modal="true"')
        && shareRendererJs.includes('var copyTextToClipboard = function')
    );

    // 3. Share error page runtime test
    const { renderShareErrorPage } = require(path.join(ROOT, 'routes/share-routes.js'));
    check('renderShareErrorPage is exported', typeof renderShareErrorPage === 'function');
    const errHtml = renderShareErrorPage({
        title: '链接 <script>alert(1)</script>',
        detail: '无法访问 "详情"',
    });
    check('renderShareErrorPage escapes XSS payloads', !errHtml.includes('<script>alert(1)</script>') && errHtml.includes('&lt;script&gt;'));
    check('renderShareErrorPage embeds theme bootstrap & reduced-motion rule', errHtml.includes('dumbpad_share_theme') && errHtml.includes('prefers-reduced-motion: reduce'));
    check('renderShareErrorPage includes home recovery link', errHtml.includes('<a class="share-err-btn" href="/">'));

    // 4. ConfirmationManager real JSDOM runtime behavior
    const dom = new JSDOM('<!doctype html><html><body><button id="trigger-btn" type="button">删除</button></body></html>', {
        url: 'http://localhost/',
    });
    global.window = dom.window;
    global.document = dom.window.document;
    global.Element = dom.window.Element;
    global.HTMLElement = dom.window.HTMLElement;
    global.KeyboardEvent = dom.window.KeyboardEvent;
    global.MouseEvent = dom.window.MouseEvent;
    global.requestAnimationFrame = (cb) => setTimeout(cb, 0);

    const { default: ConfirmationManager } = await import('../public/managers/confirmation.js');
    const conf = new ConfirmationManager();
    const dialog = document.querySelector('#universal-confirmation-modal .confirmation-dialog');
    const confirmBtn = document.getElementById('confirmation-confirm');
    const cancelBtn = document.getElementById('confirmation-cancel');
    const triggerBtn = document.getElementById('trigger-btn');

    check('confirmation dialog exposes alertdialog & aria-modal semantics', dialog?.getAttribute('role') === 'alertdialog' && dialog?.getAttribute('aria-modal') === 'true');

    triggerBtn.focus();
    const dangerPromise = conf.show({ title: '危险删除', message: '确认？', confirmType: 'danger' });
    await wait(20);
    check('danger confirmation defaults focus to Cancel button', document.activeElement === cancelBtn, document.activeElement?.id);

    // Tab forward from Cancel wraps/moves to Confirm; Tab forward from Confirm wraps back to Cancel
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    check('Shift+Tab from Cancel traps focus onto Confirm button', document.activeElement === confirmBtn, document.activeElement?.id);
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, bubbles: true, cancelable: true }));
    check('Tab from Confirm traps focus back onto Cancel button', document.activeElement === cancelBtn, document.activeElement?.id);

    // Escape cancels and restores focus
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const dangerResult = await dangerPromise;
    check('Escape resolves danger prompt as false and restores trigger focus', dangerResult === false && document.activeElement === triggerBtn);

    // Primary confirmation defaults focus to Confirm button & confirm click resolves true
    const primaryPromise = conf.show({ title: '普通确认', message: '继续？', confirmType: 'primary' });
    await wait(20);
    check('primary confirmation defaults focus to Confirm button', document.activeElement === confirmBtn, document.activeElement?.id);
    confirmBtn.click();
    check('confirm click resolves prompt as true', (await primaryPromise) === true);

    // Backdrop click resolves false, and concurrent show cancels previous cleanly
    const firstConcurrent = conf.show({ message: 'first' });
    const secondConcurrent = conf.show({ message: 'second' });
    check('concurrent show resolves prior prompt cleanly as false', (await firstConcurrent) === false);
    conf.modal.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    check('backdrop click resolves prompt as false', (await secondConcurrent) === false);

    assert.equal(failures, 0, `${failures} UX & motion polish check(s) failed`);
    console.log('\nAll UX and motion polish checks passed.');
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
