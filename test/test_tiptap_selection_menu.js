/**
 * Tiptap 选区浮动菜单回归：画线/高亮/批注走框架 mark 命令，
 * 选区落点、代码块/时间标记保护、roundtrip 序列化形态与旧编辑器
 * 对齐（旧 test_hybrid_editor_selection 行为的黑盒重写）。
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;
global.Node = dom.window.Node;
global.NodeFilter = dom.window.NodeFilter;
global.DocumentFragment = dom.window.DocumentFragment;
global.MutationObserver = dom.window.MutationObserver;
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
global.getSelection = dom.window.getSelection.bind(dom.window);
global.Element = dom.window.Element;
global.HTMLElement = dom.window.HTMLElement;
global.getComputedStyle = dom.window.getComputedStyle;
if (!dom.window.requestAnimationFrame) {
    dom.window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
}
global.requestAnimationFrame = dom.window.requestAnimationFrame;
if (!dom.window.Element.prototype.scrollIntoView) {
    dom.window.Element.prototype.scrollIntoView = function scrollIntoView() {};
}
// jsdom 无布局环境：Element.getClientRects 自带但行为不可靠，Range 没有
// getClientRects；Tiptap 内核的 scrollToSelection / posAtCoords 两者都会调。
// 无条件补齐，避免 undo 等命令在测试环境 throw。
dom.window.document.elementFromPoint = function elementFromPoint() { return null; };
global.document.elementFromPoint = dom.window.document.elementFromPoint;
dom.window.Element.prototype.getClientRects = function getClientRects() { return []; };
dom.window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; };
dom.window.Range.prototype.getBoundingClientRect = function getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; };
dom.window.Range.prototype.getClientRects = function getClientRects() { return []; };
global.HTMLAnchorElement = dom.window.HTMLAnchorElement;

const bundlePath = path.join(ROOT, 'public', 'vendor', 'tiptap', 'tiptap.bundle.js');
vm.runInThisContext(fs.readFileSync(bundlePath, 'utf8'), { filename: 'tiptap.bundle.js' });
if (!global.DumbPadTiptap) {
    console.error('FAIL: tiptap bundle did not expose global DumbPadTiptap');
    process.exit(1);
}

let failures = 0;
function check(name, condition, detail) {
    if (condition) {
        console.log(`PASS ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL ${name}`);
        if (detail) console.error(`  ${detail}`);
    }
}

async function main() {
    const { HybridMarkdownEditor } = await import('../public/tiptap-editor.js');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const editor = new HybridMarkdownEditor(container, {});
    await editor.whenReady();

    const menuRoot = () => document.body.querySelector('.tiptap-selection-menu');
    const setValueAndSelect = async (value, from, to) => {
        editor.setValue(value, false);
        const { TextSelection } = global.DumbPadTiptap.PM.state;
        const tr = editor.editor.state.tr.setSelection(
            TextSelection.create(editor.editor.state.doc, from, to)
        );
        editor.editor.view.dispatch(tr);
        await new Promise((resolve) => setTimeout(resolve, 30));
    };

    // 1. 菜单 DOM 随编辑器创建（插件 view 挂载）
    check('menu mounted on editor create', Boolean(menuRoot()), 'menu root missing from document.body');

    // 2. 空选区不显示
    await setValueAndSelect('正文段落', 1, 1);
    check('empty selection hides menu', menuRoot().style.display === 'none');

    // 3. 文本选区显示菜单
    await setValueAndSelect('正文段落', 1, 5);
    check('text selection shows menu', menuRoot().style.display === 'flex');

    // 动作反馈（轻提示）：菜单按钮点完菜单就收起，用户需要一条确认。
    // 这里接管 window.toaster，断言每个动作都真的发出了对应文案与类型。
    const toastCalls = [];
    global.window.toaster = { show: (message, type) => toastCalls.push({ message, type }) };

    // 4. 画线 → draw mark → 序列化为 <span data-draw>
    await setValueAndSelect('正文段落', 1, 5);
    const drawBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '画线');
    drawBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const drawValue = editor.getValue();
    check('draw mark applied via framework command', drawValue.includes('<span data-draw'), drawValue);
    check('draw action surfaces a toast', toastCalls.at(-1)?.message === '已画线', toastCalls);

    // 5. 高亮 → mdHighlight mark → <mark>
    await setValueAndSelect('第二段落', 1, 5);
    const markBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '高亮');
    markBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const markValue = editor.getValue();
    check('highlight mark serializes to <mark>', markValue.includes('<mark>'), markValue);
    check('highlight action surfaces a toast', toastCalls.at(-1)?.message === '已高亮', toastCalls);

    // 6. 批注 → annotation mark → span[data-note] + sub 标签
    await setValueAndSelect('第三段落', 1, 5);
    const annoBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '批注');
    annoBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const inputGroup = menuRoot().querySelector('.menu-input-group');
    check('annotate opens input group', inputGroup.style.display === 'flex');
    const annoInput = inputGroup.querySelector('textarea');
    annoInput.value = '测试批注';
    const saveBtn = inputGroup.querySelector('.save-anno-btn');
    saveBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const annoValue = editor.getValue();
    check('annotation mark serializes to span[data-note]', annoValue.includes('data-note="测试批注"'), annoValue);
    check('annotation action surfaces a toast', toastCalls.at(-1)?.message === '已添加批注', toastCalls);

    // 6.1 加粗 → bold mark → `**…**`，再点一次取消。
    // 这里必须真的点到按钮：插件 view 的 this.view 是 EditorView（没有 Tiptap 的
    // .commands 链式 API），用错入口会静默抛错、菜单也不收起——上一版就是这么坏的。
    // 文案必须跟着动作方向变（加粗/取消加粗），否则取消动作上也显示「已加粗」。
    await setValueAndSelect('甲加粗文字乙', 2, 6);
    const boldBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '加粗');
    check('bold button exists', Boolean(boldBtn));
    boldBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const boldValue = editor.getValue();
    check('bold mark applied via framework command', boldValue.includes('**加粗文字**'), boldValue);
    check('bold action hides the menu', menuRoot().style.display === 'none', menuRoot().style.display);
    check('bold action collapses the selection', editor.editor.state.selection.empty,
        JSON.stringify({ from: editor.editor.state.selection.from, to: editor.editor.state.selection.to }));
    check('bold action surfaces a success toast', toastCalls.at(-1)?.message === '已加粗' && toastCalls.at(-1)?.type === 'success', toastCalls);

    // 再选同一段点一次 = 取消加粗（toggle 语义，与 Mod+b 一致）
    await setValueAndSelect(boldValue, 2, 6);
    [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '加粗').click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    check('bold button toggles off', editor.getValue() === '甲加粗文字乙', editor.getValue());
    check('toggling bold off reports the cancel direction', toastCalls.at(-1)?.message === '已取消加粗' && toastCalls.at(-1)?.type === 'info', toastCalls);

    // 加粗跨链接：序列化仍是一整段（渲染层拆 <strong> 不影响存储）
    await setValueAndSelect('前 [链接文字](https://example.com) 后', 1, 9);
    [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '加粗').click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const boldLinkValue = editor.getValue();
    check('bold across a link serializes as one span',
        boldLinkValue === '**前 [链接文字](https://example.com) 后**', boldLinkValue);
    editor.setValue(boldLinkValue, false);
    check('bold across a link roundtrips', editor.getValue() === boldLinkValue, editor.getValue());

    // 图标条结构：每个按钮都有图标 + 可访问名称，标签视觉隐藏但仍在可访问树里
    await setValueAndSelect('图标检查', 1, 3);
    const iconButtons = [...menuRoot().querySelectorAll('.menu-btn-group button')];
    check('every menu button carries an icon',
        iconButtons.every(b => b.querySelector('svg use')), iconButtons.map(b => b.textContent).join(','));
    check('every menu button has an accessible name',
        iconButtons.every(b => (b.getAttribute('aria-label') || '') === b.textContent),
        iconButtons.map(b => `${b.textContent}|${b.getAttribute('aria-label')}`).join(','));
    check('menu labels stay in the accessibility tree (visually hidden only)',
        iconButtons.every(b => b.querySelector('.sm-label')?.textContent === b.textContent));
    check('the sprite is mounted once',
        document.body.querySelectorAll('.sm-sprite').length === 1,
        document.body.querySelectorAll('.sm-sprite').length);
    check('group dividers exist', menuRoot().querySelectorAll('.sm-split').length === 2,
        menuRoot().querySelectorAll('.sm-split').length);

    // 7. 菜单动作后撤销历史可用（框架 mark 命令进历史；必须在任何
    // setValue 之前断言——setContent 重置文档会清空撤销历史）
    editor.editor.commands.undo();
    const afterUndo = editor.getValue();
    check('mark actions are undoable', !afterUndo.includes('data-note="测试批注"'), afterUndo);

    // 8. 批注 roundtrip：setValue 后序列化稳定（首轮归一化出 <u> 包装，
    // 第二轮必须幂等，与 test_tiptap_roundtrip 的批注断言同语义）
    editor.setValue(annoValue, false);
    const annoOnce = editor.getValue();
    editor.setValue(annoOnce, false);
    const annoRoundtrip = editor.getValue();
    check('annotation roundtrip idempotent', annoRoundtrip === annoOnce, annoRoundtrip);

    // 8. 代码块内选区不显示菜单（mark 禁区）
    await setValueAndSelect('```js\nconst a = 1;\n```\n\n正文', 10, 15);
    check('code block selection hides menu', menuRoot().style.display === 'none');

    // 9. 时间标记选区不显示菜单（原子节点禁叠加 mark）
    const timeValue = '[[time:create:2026-01-01 00:00:00]] 正文';
    editor.setValue(timeValue, false);
    const timeNode = editor.editor.state.doc.descendants((node) => node.type.name === 'timeMarker');
    // timeMarker 是 inline 原子节点：from=pos, to=pos+1
    let timePos = null;
    editor.editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'timeMarker' && timePos === null) { timePos = pos; return false; }
        return true;
    });
    if (timePos !== null) {
        await setValueAndSelect(timeValue, timePos, timePos + 1);
        check('time marker selection hides menu', menuRoot().style.display === 'none');
    } else {
        check('time marker selection hides menu', false, 'timeMarker node not found in doc');
    }

    // 11. 源码模式不显示菜单
    editor.setSourceMode(true);
    await setValueAndSelect('源码段落', 1, 5);
    check('source mode hides menu', menuRoot().style.display === 'none');
    editor.setSourceMode(false);

    // 11.5 浮层跟随滚动 / 窗口尺寸重算位置（旧实现注册了从未定义的
    // handleResize，且编辑器内滚动（.vditor-wysiwyg）后菜单停在旧坐标）。
    await setValueAndSelect('跟随滚动段落内容', 1, 6);
    check('menu visible before scroll', menuRoot().style.display === 'flex');
    let repositionError = null;
    try {
        window.dispatchEvent(new dom.window.Event('scroll'));
        window.dispatchEvent(new dom.window.Event('resize'));
    } catch (error) {
        repositionError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    check('resize/scroll reposition does not throw', repositionError === null, repositionError && repositionError.message);
    check('menu stays visible after scroll/resize', menuRoot().style.display === 'flex');
    // 标记 popover 打开后同样要跟随（锚点元素失效时不得抛错）
    editor.editor.view.dispatch(editor.editor.state.tr.addMark(
        1, 6, editor.editor.state.schema.marks.mdHighlight.create(),
    ));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const repositionMarkEl = container.querySelector('mark.md-mark');
    repositionMarkEl?.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const markPopover = document.body.querySelector('.mark-popover');
    check('mark popover opened', Boolean(markPopover) && markPopover.style.display !== 'none');
    repositionError = null;
    try {
        window.dispatchEvent(new dom.window.Event('scroll'));
        window.dispatchEvent(new dom.window.Event('resize'));
    } catch (error) {
        repositionError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    check('popover reposition does not throw', repositionError === null, repositionError && repositionError.message);
    check('popover stays visible after scroll/resize', markPopover.style.display !== 'none');

    // 12. 打字后选区折叠，菜单收起
    await setValueAndSelect('普通段落', 1, 5);
    check('selection before typing shows menu', menuRoot().style.display === 'flex');
    editor.editor.commands.insertContent('字');
    await new Promise((resolve) => setTimeout(resolve, 30));
    check('collapsed selection after typing hides menu', menuRoot().style.display === 'none');

    // 12.5 拖拽选字流程：mousedown 进入拖拽态时选区事务不显示菜单，
    // mouseup（宏任务后）才显示（与旧编辑器「释放鼠标才出现」一致）。
    editor.setValue('拖拽选字段落', false);
    editor.editor.view.dom.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    {
        const { TextSelection } = global.DumbPadTiptap.PM.state;
        editor.editor.view.dispatch(editor.editor.state.tr.setSelection(
            TextSelection.create(editor.editor.state.doc, 1, 5)));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('dragging selection does not show menu yet', menuRoot().style.display === 'none');
        editor.editor.view.dom.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('menu shows after mouseup', menuRoot().style.display === 'flex');
    }
    // 13. 落标记后选区退出（光标折叠到标记起点）
    await setValueAndSelect('第四段落', 1, 5);
    const drawBtn2 = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '画线');
    drawBtn2.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    check('selection collapsed after applying mark', editor.editor.state.selection.empty === true);

    // 14. 点击已标记文字弹「取消」popover
    editor.setValue('plain <mark>标记文字</mark> after', false);
    const markedEl = container.querySelector('mark.md-mark');
    check('marked element rendered', Boolean(markedEl));
    if (markedEl) {
        // PM handleClick 走完整鼠标流程（mousedown → mouseup → click）。
        const mouseOpts = { bubbles: true, cancelable: true, view: dom.window };
        markedEl.dispatchEvent(new dom.window.MouseEvent('mousedown', mouseOpts));
        markedEl.dispatchEvent(new dom.window.MouseEvent('mouseup', mouseOpts));
        markedEl.dispatchEvent(new dom.window.MouseEvent('click', mouseOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const popover = document.body.querySelector('.mark-popover');
        const cancelBtn = [...(popover?.querySelectorAll('button') || [])].find(b => b.textContent === '取消高亮');
        check('cancel popover shows on marked click', Boolean(cancelBtn));
        if (cancelBtn) {
            cancelBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('cancel highlight removes mark', !editor.getValue().includes('<mark>'), editor.getValue());
            // 取消动作可撤销
            editor.editor.commands.undo();
            check('cancel action is undoable', editor.getValue().includes('<mark>'), editor.getValue());
        }
    }

    // 15. 画线的取消 popover
    editor.setValue('plain <span data-draw="true" style="text-decoration:underline blue;text-decoration-thickness:2px;">画线文字</span> after', false);
    const drawEl = container.querySelector('[data-draw]');
    if (drawEl) {
        const mouseOpts = { bubbles: true, cancelable: true, view: dom.window };
        drawEl.dispatchEvent(new dom.window.MouseEvent('mousedown', mouseOpts));
        drawEl.dispatchEvent(new dom.window.MouseEvent('mouseup', mouseOpts));
        drawEl.dispatchEvent(new dom.window.MouseEvent('click', mouseOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const popover = document.body.querySelector('.mark-popover');
        const cancelBtn = [...(popover?.querySelectorAll('button') || [])].find(b => b.textContent === '取消画线');
        check('cancel draw popover shows', Boolean(cancelBtn));
        if (cancelBtn) {
            cancelBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('cancel draw removes mark', !editor.getValue().includes('data-draw'), editor.getValue());
        }
    }

    // 16. 时间标记菜单：点击标记出现「更新/删除」，更新换成当前时间
    editor.setValue('开始 [[time:create:2026-01-01 00:00:00]] 完成', false);
    // prosemirror-history 500ms 内的连续事务会合并成一个撤销步；
    // 等待断开分组，保证 undo 只撤销菜单动作本身。
    await new Promise((resolve) => setTimeout(resolve, 600));
    const markerEl = container.querySelector('.md-time-marker');
    check('time marker rendered', Boolean(markerEl));
    if (markerEl) {
        markerEl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const timeMenu = document.body.querySelector('.time-marker-menu');
        const updateBtn = [...(timeMenu?.querySelectorAll('button') || [])].find(b => b.textContent.includes('更新'));
        const deleteBtn = [...(timeMenu?.querySelectorAll('button') || [])].find(b => b.textContent.includes('删除'));
        check('time marker menu shows update/delete', Boolean(updateBtn) && Boolean(deleteBtn));
        if (updateBtn) {
            updateBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 30));
            const updated = editor.getValue();
            check('time marker updated to now', /\[\[time:update(@\d+)?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\] 完成/.test(updated), updated);
            editor.editor.commands.undo();
            check('time update undoable', editor.getValue().includes('[[time:create:2026-01-01 00:00:00]]'), editor.getValue());
        }
        // 删除（先重新点击弹出菜单；等待断开 history 分组）
        await new Promise((resolve) => setTimeout(resolve, 600));
        // 更新动作后 PM 重绘节点，必须重新查询当前渲染的标记元素
        // （真实用户点击的始终是最新 DOM）。
        const markerEl2 = container.querySelector('.md-time-marker');
        markerEl2.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const timeMenu2 = document.body.querySelector('.time-marker-menu');
        const deleteBtn2 = [...(timeMenu2?.querySelectorAll('button') || [])].find(b => b.textContent.includes('删除'));
        if (deleteBtn2) {
            deleteBtn2.click();
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('time marker deleted', !editor.getValue().includes('[[time:'), editor.getValue());
            editor.editor.commands.undo();
            check('time delete undoable', editor.getValue().includes('[[time:create:2026-01-01 00:00:00]]'), editor.getValue());
        }
    }
    // 17. 批注徽标（显示层）+ 点徽标看批注内容（旧 Vditor 行为）
    const annoSource = '前 <span data-note="测试批注" style="text-decoration:underline wavy #e74c3c;text-decoration-thickness:2.5px;">批注文字</span>后';
    editor.setValue(annoSource, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const annoEl = container.querySelector('.has-annotation');
    const badgeEls = container.querySelectorAll('.has-annotation > .annotation-badge');
    check('annotation renders one bubble badge', badgeEls.length === 1, `found ${badgeEls.length}`);
    // 直接读属性而不是用 [viewBox=…] 选择器：jsdom 的属性名大小写处理与浏览器不同，
    // 选择器会假失败；断言的真实对象是徽标里的 svg 本身。
    const badgeSvg = badgeEls[0]?.querySelector('svg');
    check('badge carries the bubble svg', badgeSvg?.getAttribute('viewBox') === '0 0 24 24'
        && Boolean(badgeSvg?.querySelector('path')), badgeSvg?.outerHTML);
    check('badge is display-only markup (aria-hidden)', badgeEls[0]?.getAttribute('aria-hidden') === 'true');
    check('wavy underline lives on the inner span', /wavy/.test(annoEl?.querySelector(':scope > span')?.getAttribute('style') || ''), annoEl?.outerHTML);
    const annoSerialized = editor.getValue();
    check('badge never leaks into markdown', !/annotation-badge|<svg/.test(annoSerialized), annoSerialized);

    if (badgeEls[0]) {
        const badgeOpts = { bubbles: true, cancelable: true, view: dom.window };
        badgeEls[0].dispatchEvent(new dom.window.MouseEvent('click', badgeOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const annoPopover = document.body.querySelector('.mark-popover');
        check('badge click opens the comment card', annoPopover.style.display === 'block'
            && annoPopover.classList.contains('comment-only-popover'), annoPopover.className);
        check('comment card shows the note text',
            annoPopover.querySelector('.mark-popover-text')?.textContent === '测试批注',
            annoPopover.querySelector('.mark-popover-text')?.textContent);
        check('comment card shows the bubble icon', Boolean(annoPopover.querySelector('.mark-popover-icon-box svg')));
        check('comment card has no action buttons', !annoPopover.querySelector('.mark-popover-actions'), annoPopover.innerHTML);
        // 徽标在 contenteditable 内部，点它必然伴随编辑器 blur：只读卡不能被 blur 收掉。
        editor.editor.view.dom.dispatchEvent(new dom.window.FocusEvent('blur', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('comment card survives editor blur', annoPopover.style.display === 'block', annoPopover.style.display);
        document.body.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, view: dom.window }));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('comment card closes on outside mousedown', annoPopover.style.display === 'none', annoPopover.style.display);

        // 点正文仍是「编辑 / 取消」（原有行为不被徽标抢走）
        annoEl.querySelector('span').dispatchEvent(new dom.window.MouseEvent('click', badgeOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const actionLabels = [...annoPopover.querySelectorAll('button')].map(b => b.textContent).join(',');
        check('body click still shows edit/cancel actions', actionLabels === '编辑,取消', actionLabels);
        check('body click popover is not the read-only card', !annoPopover.classList.contains('comment-only-popover'));

        // 点击「编辑」展开原地编辑卡片，而不是调原生 window.prompt
        const editBtn = [...annoPopover.querySelectorAll('button')].find(b => b.textContent === '编辑');
        editBtn.dispatchEvent(new dom.window.MouseEvent('click', badgeOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('edit opens in-place editing popover', annoPopover.classList.contains('mark-popover-editing'), annoPopover.className);
        const editInput = annoPopover.querySelector('.mark-popover-edit-input');
        check('edit input has existing comment', editInput?.value === '测试批注', editInput?.value);
        const saveBtn = annoPopover.querySelector('.save-btn');
        check('edit popover has save button', Boolean(saveBtn));
        // 保存修改
        editInput.value = '更新后的批注';
        saveBtn.dispatchEvent(new dom.window.MouseEvent('click', badgeOpts));
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('edit saves updated note', editor.getValue().includes('data-note="更新后的批注"'), editor.getValue());
        check('edit popover closes after save', annoPopover.style.display === 'none', annoPopover.style.display);
    }

    // 18. 多条批注各自一个徽标
    editor.setValue('<span data-note="甲" style="text-decoration:underline wavy #e74c3c;">一</span>中<span data-note="乙" style="text-decoration:underline wavy #e74c3c;">二</span>', false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    check('each annotation gets its own badge', container.querySelectorAll('.annotation-badge').length === 2,
        `found ${container.querySelectorAll('.annotation-badge').length}`);

    // 19. 一次画线 / 高亮 == 一个整体。PM 渲染行内 mark 时按 **schema rank 排序取共同
    //     前缀** 决定开闭元素：draw / mdHighlight 用默认 priority 100 时排在 link / bold
    //     之后，一次标记跨链接就被 `<a>` 前后各断一次，序列化再叠加 expelEnclosingWhitespace
    //     把段间空格留在 span 外——刷新后 getMarkRange 只能沿连续段展开，取消一次只去掉
    //     一段。抬到 Link 之上（draw 1090 / mdHighlight 1080，仍低于 annotation 1100）后：
    //     单 span、打字时的取消范围 == 刷新后的取消范围、走真实点击管线取消一次清干净。
    {
        const { getMarkRange } = await import('../public/managers/tiptap-runtime.js');
        const { TextSelection } = global.DumbPadTiptap.PM.state;
        const tip = editor.editor;
        const ranks = Object.keys(tip.state.schema.marks);
        check('mark rank puts annotation outermost, then draw, highlight, above link',
            ranks.indexOf('annotation') < ranks.indexOf('draw')
            && ranks.indexOf('draw') < ranks.indexOf('mdHighlight')
            && ranks.indexOf('mdHighlight') < ranks.indexOf('link'), ranks.join(', '));

        const markWholeParagraph = (name) => {
            const size = tip.state.doc.content.size;
            tip.view.dispatch(tip.state.tr.setSelection(
                TextSelection.create(tip.state.doc, 1, size - 1)));
            tip.chain().setMark(name).run();
        };
        // 与 posRangeForElement 同一算法：每个渲染出的 span → 它的取消范围。
        const cancelRanges = (name, selector) => [...container.querySelectorAll(selector)].map(el => {
            const pos = tip.view.posAtDOM(el, 0);
            const $pos = tip.state.doc.resolve(Math.min(pos + 1, tip.state.doc.content.size));
            const range = getMarkRange($pos, tip.state.schema.marks[name]);
            return range ? `${range.from}-${range.to}` : 'null';
        });

        const onePiece = async ({ title, source, name, selector, expectSegments }) => {
            editor.setValue(source, false);
            markWholeParagraph(name);
            await new Promise((resolve) => setTimeout(resolve, 30));
            const typed = { spans: container.querySelectorAll(selector).length, ranges: cancelRanges(name, selector) };
            const typedValue = editor.getValue();
            editor.setValue(typedValue, false);
            await new Promise((resolve) => setTimeout(resolve, 30));
            const reloaded = { spans: container.querySelectorAll(selector).length, ranges: cancelRanges(name, selector) };
            check(`${title} / ${name}: one whole object while typing`,
                typed.spans === expectSegments, JSON.stringify(typed));
            check(`${title} / ${name}: segments survive reload`,
                reloaded.spans === expectSegments, JSON.stringify(reloaded));
            check(`${title} / ${name}: cancel range typing == reload`,
                JSON.stringify(typed.ranges) === JSON.stringify(reloaded.ranges),
                `typed ${JSON.stringify(typed.ranges)} vs reloaded ${JSON.stringify(reloaded.ranges)}`);
            check(`${title} / ${name}: reload is idempotent`, editor.getValue() === typedValue, editor.getValue());
            return { typedValue, reloaded };
        };

        await onePiece({ title: 'crossing link', source: '甲 [链接](https://example.com) 丁', name: 'draw', selector: '[data-draw]', expectSegments: 1 });
        await onePiece({ title: 'crossing link', source: '甲 [链接](https://example.com) 丁', name: 'mdHighlight', selector: 'mark.md-mark', expectSegments: 1 });
        await onePiece({ title: 'crossing bold', source: '甲 **粗体** 丁', name: 'draw', selector: '[data-draw]', expectSegments: 1 });
        await onePiece({ title: 'crossing bold', source: '甲 **粗体** 丁', name: 'mdHighlight', selector: 'mark.md-mark', expectSegments: 1 });
        // 行内代码也不再切开一次操作：code.excluded 的豁免从「只给 annotation」扩到
        // 画线 / 高亮之后，跨代码片段是单 span、取消一次清干净，且打字与刷新同范围
        // （旧的第二条「reload 范围短一个空格」偏差随拆段一起消失——那本来就是不连续
        // 造成的，见下面 §20 的 DOM 与自愈断言）。
        await onePiece({ title: 'crossing code', source: '甲 `code` 丁', name: 'draw', selector: '[data-draw]', expectSegments: 1 });
        await onePiece({ title: 'crossing code', source: '甲 `code` 丁', name: 'mdHighlight', selector: 'mark.md-mark', expectSegments: 1 });
        await onePiece({ title: 'crossing code', source: '甲 `code` 丁', name: 'annotation', selector: '.has-annotation', expectSegments: 1 });

        // 20. 与行内代码共存的四条边界（本次改动的全部代价都在这几行上，逐条钉住）：
        //     ① 代码 chip 自身样式没被吞；② 反向叠加不切断已有标记；③ 旧数据载入自愈；
        //     ④ gap 不是代码时绝不合并（收紧后的谓词）。
        {
            editor.setValue('甲 `code` 丁', false);
            markWholeParagraph('draw');
            await new Promise((resolve) => setTimeout(resolve, 30));
            const drawSpan = container.querySelector('[data-draw]');
            check('draw over inline code keeps the inner <code> element',
                container.querySelectorAll('[data-draw]').length === 1
                && drawSpan?.querySelectorAll('code').length === 1
                && drawSpan.textContent === '甲 code 丁',
                drawSpan?.outerHTML);

            // ② 反向：先有整段画线，再给中间文字打行内代码（Mod+E / 反引号规则都走 addMark）。
            {
                const tip = editor.editor;
                editor.setValue('甲乙丙丁', false);
                tip.view.dispatch(tip.state.tr.addMark(1, 5, tip.state.schema.marks.draw.create()));
                tip.view.dispatch(tip.state.tr.addMark(2, 4, tip.state.schema.marks.code.create()));
                await new Promise((resolve) => setTimeout(resolve, 30));
                check('applying inline code over an existing draw does not cut it',
                    container.querySelectorAll('[data-draw]').length === 1
                    && cancelRanges('draw', '[data-draw]').length === 1,
                    { html: tip.view.dom.querySelector('p')?.innerHTML, ranges: cancelRanges('draw', '[data-draw]') });
                check('inline code over a draw keeps both marks on the code text',
                    editor.getValue() === '<span data-draw style="text-decoration:underline blue;text-decoration-thickness:2px;">甲`乙丙`丁</span>',
                    editor.getValue());
            }

            // ③ 旧数据自愈：豁免之前落盘的「标记-代码-标记」两段形态，载入即连成一条。
            const DRAW_STYLE = 'text-decoration:underline blue;text-decoration-thickness:2px;';
            const healCases = [
                { name: 'draw', mark: 'draw', selector: '[data-draw]',
                    source: `<span data-draw style="${DRAW_STYLE}">甲</span><code>beta()</code><span data-draw style="${DRAW_STYLE}">丁</span>`,
                    healed: '<span data-draw style="text-decoration:underline blue;text-decoration-thickness:2px;">甲`beta()`丁</span>' },
                { name: 'highlight', mark: 'mdHighlight', selector: 'mark.md-mark',
                    source: '<mark>甲</mark><code>beta()</code><mark>丁</mark>',
                    healed: '<mark>甲`beta()`丁</mark>' },
            ];
            for (const heal of healCases) {
                editor.setValue(heal.source, false);
                await new Promise((resolve) => setTimeout(resolve, 30));
                const spans = container.querySelectorAll(heal.selector).length;
                const value = editor.getValue();
                editor.setValue(value, false);
                await new Promise((resolve) => setTimeout(resolve, 30));
                check(`legacy split ${heal.name} around inline code heals to one span`,
                    spans === 1 && value === heal.healed, { spans, value });
                check(`healed ${heal.name} keeps the code text and is idempotent`,
                    container.querySelectorAll(heal.selector).length === 1
                    && editor.getValue() === heal.healed, editor.getValue());
            }

            // ④ 谓词收紧：gap 里是不带 code 的文字（用户刻意跳过的加粗）就不是拆段产物，
            //    两条独立画线必须留在两条。豁免之前这种形态只可能是两次操作，合并等于误删。
            editor.setValue(
                `<span data-draw style="${DRAW_STYLE}">甲</span><strong>乙</strong><span data-draw style="${DRAW_STYLE}">丙</span>`,
                false);
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('draw segments around bold (no inline code) are not merged',
                container.querySelectorAll('[data-draw]').length === 2
                && cancelRanges('draw', '[data-draw]').length === 2,
                { html: editor.editor.view.dom.querySelector('p')?.innerHTML });
        }

        // 端到端：刷新后点那个整体 → 取消画线 → 全文再无 data-draw（一次点干净）
        editor.setValue('甲 [链接](https://example.com) 丁', false);
        markWholeParagraph('draw');
        editor.setValue(editor.getValue(), false);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const wholeDrawEl = container.querySelector('[data-draw]');
        check('crossing-link draw renders one span after reload',
            container.querySelectorAll('[data-draw]').length === 1 && Boolean(wholeDrawEl),
            `found ${container.querySelectorAll('[data-draw]').length}`);
        if (wholeDrawEl) {
            const mouseOpts = { bubbles: true, cancelable: true, view: dom.window };
            wholeDrawEl.dispatchEvent(new dom.window.MouseEvent('mousedown', mouseOpts));
            wholeDrawEl.dispatchEvent(new dom.window.MouseEvent('mouseup', mouseOpts));
            wholeDrawEl.dispatchEvent(new dom.window.MouseEvent('click', mouseOpts));
            await new Promise((resolve) => setTimeout(resolve, 30));
            const popover = document.body.querySelector('.mark-popover');
            const cancelBtn = [...(popover?.querySelectorAll('button') || [])].find(b => b.textContent === '取消画线');
            check('one cancel popover for the whole crossing-link draw', Boolean(cancelBtn));
            if (cancelBtn) {
                cancelBtn.click();
                await new Promise((resolve) => setTimeout(resolve, 30));
                check('cancel removes the whole draw in one action',
                    !editor.getValue().includes('data-draw'), editor.getValue());
            }
        }

        // 层次：批注永远在最外层（1100 > 1090），画线跨链接时徽标仍只有一个
        editor.setValue('甲 [链接](https://example.com) 丁', false);
        markWholeParagraph('draw');
        editor.setValue(editor.getValue(), false);
        markWholeParagraph('annotation');
        await new Promise((resolve) => setTimeout(resolve, 30));
        check('annotation stays the outermost mark over draw + link',
            container.querySelectorAll('.has-annotation').length === 1
            && container.querySelectorAll('.annotation-badge').length === 1
            && Boolean(container.querySelector('.has-annotation > span > [data-draw]')),
            container.querySelector('.tiptap')?.innerHTML);

        // 与其他特殊样式共存：mark 组合变化处 DOM 一定分段（`前` / 批注里的 `批注` / `后`
        // 三个 span——这是 PM 的渲染规则，与 rank 无关），但取消范围沿「带该 mark 的相邻
        // 文字」展开会跨过分段，所以三条仍是同一个整体：点任意一段取消，三条一起掉，
        // 批注自身不受影响。
        editor.setValue('前<span data-note="备注" style="text-decoration:underline wavy #e74c3c;">批注</span>后', false);
        markWholeParagraph('draw');
        editor.setValue(editor.getValue(), false);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const drawSegments = [...container.querySelectorAll('[data-draw]')];
        const drawSegmentRanges = new Set(drawSegments.map(el => {
            const pos = tip.view.posAtDOM(el, 0);
            const $pos = tip.state.doc.resolve(Math.min(pos + 1, tip.state.doc.content.size));
            const range = getMarkRange($pos, tip.state.schema.marks.draw);
            return range ? `${range.from}-${range.to}` : 'null';
        }));
        check('draw over an annotation renders as segments but keeps one cancel range',
            drawSegments.length >= 2 && drawSegmentRanges.size === 1,
            `${drawSegments.length} segments, ranges ${JSON.stringify([...drawSegmentRanges])}`);
        const firstSegment = drawSegments[0];
        if (firstSegment) {
            const mouseOpts = { bubbles: true, cancelable: true, view: dom.window };
            firstSegment.dispatchEvent(new dom.window.MouseEvent('mousedown', mouseOpts));
            firstSegment.dispatchEvent(new dom.window.MouseEvent('mouseup', mouseOpts));
            firstSegment.dispatchEvent(new dom.window.MouseEvent('click', mouseOpts));
            await new Promise((resolve) => setTimeout(resolve, 30));
            const mixedPopover = document.body.querySelector('.mark-popover');
            const mixedCancel = [...(mixedPopover?.querySelectorAll('button') || [])].find(b => b.textContent === '取消画线');
            check('a marked segment still offers the draw cancel', Boolean(mixedCancel));
            if (mixedCancel) {
                mixedCancel.click();
                await new Promise((resolve) => setTimeout(resolve, 30));
                const afterMixedCancel = editor.getValue();
                check('cancelling one segment drops the whole draw',
                    !afterMixedCancel.includes('data-draw'), afterMixedCancel);
                check('the underlying annotation survives',
                    afterMixedCancel.includes('data-note="备注"'), afterMixedCancel);
            }
        }
    }

    // 21. 首屏同步载入断言：app.js 在 new HybridMarkdownEditor 之后立刻同步调用 setValue()
    //     （此时 create 宏任务尚未触发），断言 codeType.excluded 已在构造期同步豁免，
    //     首屏文章跨行内代码的批注 / 画线 / 高亮不会被切开成多段。
    {
        const syncContainer = document.createElement('div');
        document.body.appendChild(syncContainer);
        const syncEditor = new HybridMarkdownEditor(syncContainer, {});
        // 关键断言：尚未 await whenReady() 时，excluded 已排除装饰 marks
        const codeType = syncEditor.editor.state.schema.marks.code;
        check('decoration marks are exempted from code.excluded synchronously on construction',
            !codeType.excluded.some(m => ['annotation', 'draw', 'mdHighlight'].includes(m.name)));

        // 关键断言：立即同步 setValue，单条跨代码批注即刻解析为单个 span 与单个 badge
        const syncSource = '<span data-note="同步测试" style="text-decoration:underline wavy #e74c3c;">前 `beta()` 后</span>';
        syncEditor.setValue(syncSource, false);
        const renderedSpans = syncContainer.querySelectorAll('.has-annotation');
        const renderedBadges = syncContainer.querySelectorAll('.annotation-badge');
        check('synchronous setValue before create event renders single annotation span and badge',
            renderedSpans.length === 1 && renderedBadges.length === 1,
            { spans: renderedSpans.length, badges: renderedBadges.length, html: syncContainer.querySelector('.tiptap')?.innerHTML });
        syncContainer.remove();
    }

    // 22. 「剪切」按钮与移动端点击功能/标记不夺焦、二次轻点编辑标记正文
    {
        const { _resetPointerFocusStateForTests } = await import('../public/managers/tiptap-pointer-focus.js');
        const cutBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '剪切');
        check('cut button exists with sm-cut icon',
            Boolean(cutBtn) && cutBtn.getAttribute('aria-label') === '剪切'
            && cutBtn.querySelector('svg use')?.getAttribute('href') === '#sm-cut');

        // 22a) 剪贴板可用时：剪切复制全文、删除选区、折叠/失焦、发成功提示且可撤销
        const clipDescriptor = Object.getOwnPropertyDescriptor(dom.window.navigator, 'clipboard');
        let clipboardText = '';
        let clipShouldFail = false;
        Object.defineProperty(dom.window.navigator, 'clipboard', {
            value: {
                writeText: async (text) => {
                    if (clipShouldFail) throw new Error('clipboard denied');
                    clipboardText = text;
                },
            },
            configurable: true,
        });
        const origExecCommand = document.execCommand;
        document.execCommand = () => false;

        try {
            await setValueAndSelect('甲剪切正文乙', 2, 6);
            await new Promise((resolve) => setTimeout(resolve, 600));
            cutBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 40));
            check('cut writes selected text to clipboard', clipboardText === '剪切正文', clipboardText);
            check('cut deletes selected range from document', editor.getValue() === '甲乙', editor.getValue());
            check('cut hides menu and notifies success',
                menuRoot().style.display === 'none' && toastCalls.at(-1)?.message === '已剪切');
            editor.editor.commands.undo();
            check('cut action is undoable', editor.getValue() === '甲剪切正文乙', editor.getValue());

            // 22b) 剪贴板不可用时：绝不删除正文，并明确提示错误
            clipShouldFail = true;
            await setValueAndSelect('保留全文不被误删', 1, 5);
            cutBtn.click();
            await new Promise((resolve) => setTimeout(resolve, 40));
            check('failed cut preserves selected text', editor.getValue() === '保留全文不被误删', editor.getValue());
            check('failed cut surfaces error toast',
                toastCalls.at(-1)?.type === 'error' && toastCalls.at(-1)?.message.includes('未删除'),
                toastCalls.at(-1));
        } finally {
            document.execCommand = origExecCommand;
            if (clipDescriptor) Object.defineProperty(dom.window.navigator, 'clipboard', clipDescriptor);
            else delete dom.window.navigator.clipboard;
            clipShouldFail = false;
        }

        // 22c) 移动端触屏：划词菜单按钮、时间标记、批注徽标、取消高亮完成后必须释放焦点并锁定 inputmode="none"；
        //      已高亮正文气泡开启时二次轻点标记 data-allow-edit-tap 并收起气泡允许编辑
        const pointerEvent = (type, props = {}) => {
            const event = new dom.window.MouseEvent(type, {
                bubbles: true, cancelable: true, view: dom.window, ...props,
            });
            Object.defineProperty(event, 'pointerId', { value: props.pointerId ?? 1 });
            Object.defineProperty(event, 'pointerType', { value: props.pointerType ?? 'touch' });
            return event;
        };
        const origMatchMedia = dom.window.matchMedia;
        try {
            _resetPointerFocusStateForTests();
            dom.window.matchMedia = (q) => ({
                matches: q === '(pointer: coarse)' || q === '(hover: none)',
                media: q,
                addListener() {},
                removeListener() {},
            });

            // 高亮按钮在移动端执行完必须 blur + inputmode="none"
            const rootEl = container.querySelector('.tiptap');
            await setValueAndSelect('触屏高亮测试段', 1, 5);
            rootEl.focus();
            check('focused before touch mark action', document.activeElement === rootEl);
            const hlBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '高亮');
            hlBtn.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
            hlBtn.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 40));
            check('touch mark action releases focus and sets inputmode=none',
                document.activeElement !== rootEl && rootEl.getAttribute('inputmode') === 'none',
                { activeTag: document.activeElement?.tagName, inputmode: rootEl.getAttribute('inputmode') });

            // 时间标记触屏点按 + 更新：不夺焦、不留焦点
            editor.setValue('前 [[time:create:2026-01-01 00:00:00]] 后', false);
            await new Promise((resolve) => setTimeout(resolve, 30));
            rootEl.focus();
            const tm = container.querySelector('.md-time-marker');
            tm.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            tm.dispatchEvent(pointerEvent('pointerup', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            const tmMenu = document.body.querySelector('.time-marker-menu');
            check('touch tap opens time marker menu without focusing editor',
                tmMenu && tmMenu.style.display === 'flex' && document.activeElement !== rootEl);
            const tmUpdateBtn = tmMenu.querySelector('[data-time-action="update"]');
            tmUpdateBtn.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('time update on mobile stays unfocused with inputmode=none',
                document.activeElement !== rootEl && rootEl.getAttribute('inputmode') === 'none');

            // 批注徽标触屏点按只读卡：不夺焦
            editor.setValue('<span data-note="只读卡片" style="text-decoration:underline wavy #e74c3c;">批注块</span>', false);
            await new Promise((resolve) => setTimeout(resolve, 30));
            rootEl.focus();
            const badgeEl = container.querySelector('.annotation-badge');
            badgeEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 5, clientY: 5, pointerType: 'touch' }));
            badgeEl.dispatchEvent(pointerEvent('pointerup', { clientX: 5, clientY: 5, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            const cardPop = document.body.querySelector('.mark-popover');
            check('touch badge tap opens readonly card and releases focus',
                cardPop.classList.contains('comment-only-popover')
                && cardPop.style.display === 'block'
                && document.activeElement !== rootEl);
            document.body.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 20));
            check('touch outside pointerdown closes mark popover', cardPop.style.display === 'none');

            // 已高亮正文：首次轻点弹取消气泡且释放焦点；气泡在场时二次轻点授权进入编辑（不重弹）
            editor.setValue('前 <mark>重点段落</mark> 后', false);
            await new Promise((resolve) => setTimeout(resolve, 30));
            const markNode = container.querySelector('mark.md-mark');
            rootEl.focus();
            markNode.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            markNode.dispatchEvent(pointerEvent('pointerup', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            markNode.dispatchEvent(pointerEvent('click', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('first touch tap on highlighted text opens cancel popover and blurs',
                cardPop.style.display === 'flex' && document.activeElement !== rootEl);

            markNode.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            check('second touch tap on active popover mark authorizes edit and closes popover',
                markNode.getAttribute('data-allow-edit-tap') === 'true' && cardPop.style.display === 'none');
            markNode.dispatchEvent(pointerEvent('pointerup', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            markNode.dispatchEvent(pointerEvent('click', { clientX: 10, clientY: 10, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('second touch tap does not reopen popover and cleans attribute',
                cardPop.style.display === 'none' && !markNode.hasAttribute('data-allow-edit-tap'));

            // 触屏划词后点按编辑器外空白：菜单关闭、PM 选区折叠并释放焦点（拖拽/滑动外区保持选区）
            await setValueAndSelect('触屏空白取消选区测试', 1, 5);
            rootEl.focus();
            document.body.dispatchEvent(pointerEvent('pointerdown', { clientX: 4, clientY: 4, pointerType: 'touch' }));
            document.body.dispatchEvent(pointerEvent('pointermove', { clientX: 4, clientY: 36, pointerType: 'touch' }));
            document.body.dispatchEvent(pointerEvent('pointerup', { clientX: 4, clientY: 36, pointerType: 'touch' }));
            check('dragging outside editor does not dismiss selection menu',
                menuRoot().style.display === 'flex' && editor.editor.state.selection.empty === false);

            document.body.dispatchEvent(pointerEvent('pointerdown', { clientX: 4, clientY: 4, pointerType: 'touch' }));
            document.body.dispatchEvent(pointerEvent('pointerup', { clientX: 4, clientY: 4, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 30));
            check('tapping outside blank hides menu, collapses PM selection, and blurs editor',
                menuRoot().style.display === 'none'
                && editor.editor.state.selection.empty === true
                && document.activeElement !== rootEl
                && rootEl.getAttribute('inputmode') === 'none');

            // 触屏在编辑器内点按取消选区：伴随补发 mouseup/click 也不会通过 mouseup 定时器把菜单复活
            await setValueAndSelect('触屏段内空白取消选区', 1, 5);
            const dismissP = rootEl.querySelector('p');
            const sel = dom.window.getSelection();
            const rKeep = document.createRange();
            rKeep.setStart(dismissP.firstChild, 0);
            rKeep.setEnd(dismissP.firstChild, 4);
            sel.removeAllRanges();
            sel.addRange(rKeep);
            rootEl.focus();
            dismissP.dispatchEvent(pointerEvent('pointerdown', { clientX: 120, clientY: 10, pointerType: 'touch' }));
            sel.removeAllRanges();
            dismissP.dispatchEvent(pointerEvent('pointerup', { clientX: 120, clientY: 10, pointerType: 'touch' }));
            rootEl.dispatchEvent(new dom.window.MouseEvent('mouseup', { bubbles: true, cancelable: true, view: dom.window }));
            dismissP.dispatchEvent(pointerEvent('click', { clientX: 120, clientY: 10, pointerType: 'touch' }));
            await new Promise((resolve) => setTimeout(resolve, 35));
            check('inside touch dismiss collapses PM selection and does not resurrect menu on mouseup',
                menuRoot().style.display === 'none'
                && editor.editor.state.selection.empty === true
                && document.activeElement !== rootEl);

            // 触屏 selectionchange 收起 DOM 选区时，下一帧同步收起菜单并折叠 PM 选区
            await setValueAndSelect('系统折叠选区同步', 1, 5);
            const syncP = rootEl.querySelector('p');
            const rSync = document.createRange();
            rSync.setStart(syncP.firstChild, 0);
            rSync.setEnd(syncP.firstChild, 4);
            sel.removeAllRanges();
            sel.addRange(rSync);
            document.dispatchEvent(new dom.window.Event('selectionchange'));
            await new Promise((resolve) => setTimeout(resolve, 35));
            check('selectionchange with active DOM range keeps menu visible',
                menuRoot().style.display === 'flex');
            sel.removeAllRanges();
            document.dispatchEvent(new dom.window.Event('selectionchange'));
            await new Promise((resolve) => setTimeout(resolve, 35));
            check('touch selectionchange collapsing DOM selection hides menu and collapses PM selection',
                menuRoot().style.display === 'none' && editor.editor.state.selection.empty === true);

            // 键盘已唤出状态下（visualViewport 收缩且编辑器持有焦点）：划词菜单动作保留焦点与键盘，不主动关闭键盘
            const origVvDesc = Object.getOwnPropertyDescriptor(dom.window, 'visualViewport');
            const origClipDesc = Object.getOwnPropertyDescriptor(dom.window.navigator, 'clipboard');
            const openVv = { width: 390, height: 500, offsetTop: 0, offsetLeft: 0 };
            Object.defineProperty(dom.window, 'visualViewport', { value: openVv, configurable: true });
            Object.defineProperty(dom.window.navigator, 'clipboard', {
                value: { writeText: async () => {} },
                configurable: true,
            });
            try {
                await setValueAndSelect('键盘已开划词加粗与剪切', 1, 5);
                rootEl.removeAttribute('inputmode');
                rootEl.removeAttribute('virtualkeyboardpolicy');
                rootEl.focus();
                const boldBtn = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '加粗');
                boldBtn.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
                boldBtn.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                await new Promise((resolve) => setTimeout(resolve, 35));
                check('touch bold while keyboard is open preserves focus and does not lock inputmode',
                    document.activeElement === rootEl
                    && rootEl.getAttribute('inputmode') === null
                    && rootEl.getAttribute('virtualkeyboardpolicy') === null);

                await setValueAndSelect('键盘已开划词剪切测试', 1, 5);
                rootEl.removeAttribute('inputmode');
                rootEl.removeAttribute('virtualkeyboardpolicy');
                rootEl.focus();
                const cutBtnOpen = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '剪切');
                cutBtnOpen.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
                cutBtnOpen.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                await new Promise((resolve) => setTimeout(resolve, 40));
                check('touch cut while keyboard is open preserves focus and keeps keyboard open',
                    document.activeElement === rootEl
                    && rootEl.getAttribute('inputmode') === null);

                // 键盘本已开启时点「批注」并保存，完成后应回到编辑器保持键盘；键盘本未开时则释放焦点
                await setValueAndSelect('键盘已开批注保留测试', 1, 5);
                rootEl.removeAttribute('inputmode');
                rootEl.removeAttribute('virtualkeyboardpolicy');
                rootEl.focus();
                const annoBtnOpen = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '批注');
                annoBtnOpen.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
                annoBtnOpen.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                const annoTextarea = menuRoot().querySelector('.menu-input-group textarea');
                annoTextarea.value = '保留键盘批注';
                menuRoot().querySelector('.save-anno-btn').dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                await new Promise((resolve) => setTimeout(resolve, 35));
                check('annotation saved when keyboard was already open keeps editor focused and unlocked',
                    document.activeElement === rootEl && rootEl.getAttribute('inputmode') === null);

                openVv.height = 844;
                await setValueAndSelect('键盘未开批注收起测试', 1, 5);
                rootEl.focus();
                const annoBtnClosed = [...menuRoot().querySelectorAll('button')].find(b => b.textContent === '批注');
                annoBtnClosed.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
                annoBtnClosed.dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                annoTextarea.value = '收起键盘批注';
                menuRoot().querySelector('.save-anno-btn').dispatchEvent(pointerEvent('click', { pointerType: 'touch' }));
                await new Promise((resolve) => setTimeout(resolve, 35));
                check('annotation saved when keyboard was closed blurs editor and locks inputmode',
                    document.activeElement !== rootEl && rootEl.getAttribute('inputmode') === 'none');
            } finally {
                if (origVvDesc) Object.defineProperty(dom.window, 'visualViewport', origVvDesc);
                else delete dom.window.visualViewport;
                if (origClipDesc) Object.defineProperty(dom.window.navigator, 'clipboard', origClipDesc);
                else delete dom.window.navigator.clipboard;
            }
        } finally {
            _resetPointerFocusStateForTests();
            dom.window.matchMedia = origMatchMedia;
        }
    }

    // --- 首帧同步定位校验：show() 在取消 sm-measuring 前已写入目标坐标与 sm-below ---
    {
        const origCoordsAtPos = editor.editor.view.coordsAtPos.bind(editor.editor.view);
        const origGetBoundingClientRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
        editor.setValue('菜单首帧无抖动定位校验文本', false);
        const menuEl = menuRoot();
        menuEl.style.left = '900px';
        menuEl.style.top = '900px';
        editor.editor.view.coordsAtPos = (pos) => (
            pos <= 2
                ? { left: 200, right: 208, top: 18, bottom: 38 }
                : { left: 260, right: 268, top: 18, bottom: 38 }
        );
        menuEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 220, bottom: 50, width: 220, height: 50 });
        try {
            const { TextSelection } = global.DumbPadTiptap.PM.state;
            editor.editor.view.dispatch(
                editor.editor.state.tr.setSelection(TextSelection.create(editor.editor.state.doc, 1, 8))
            );
            // 同帧即可拿到已定位坐标（不再等下一帧才脱离旧坐标 900px）
            const placedLeft = parseFloat(menuEl.style.left);
            const placedTop = parseFloat(menuEl.style.top);
            check('selection menu places synchronously inside show() instead of flashing at stale coords',
                Number.isFinite(placedLeft) && placedLeft !== 900 && Number.isFinite(placedTop) && placedTop !== 900,
                { left: menuEl.style.left, top: menuEl.style.top });
            check('selection menu flips sm-below synchronously before first paint when near viewport top',
                menuEl.classList.contains('sm-below') && !menuEl.classList.contains('sm-measuring'),
                menuEl.className);
            const tailProp = menuEl.style.getPropertyValue('--sm-tail-x');
            check('selection menu snaps pixel coordinates and computes --sm-tail-x synchronously',
                Number.isInteger(placedLeft) && Number.isInteger(placedTop) && tailProp.endsWith('px'),
                { left: menuEl.style.left, top: menuEl.style.top, tailProp });
        } finally {
            editor.editor.view.coordsAtPos = origCoordsAtPos;
            delete menuEl.getBoundingClientRect;
            dom.window.HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
        }
    }

    console.log('');
    if (failures > 0) {
        console.error(`${failures} selection menu checks failed`);
        process.exit(1);
    }
    console.log('tiptap selection menu checks passed');
}

main().catch((error) => {
    console.error('FAIL: unhandled error', error);
    process.exit(1);
});
