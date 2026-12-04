/**
 * 文章区域 5 项体验优化综合回归测试：
 * 1) mark-popover 单条高亮/划线独立色板（主题仅作默认，单条 data-color 持久化、可撤销、跨 code 不误并、分享页同步）；
 * 2) 代码块 Ctrl+A 仅全选当前代码块、复制/剪切输出纯代码（无 ``` 围栏）、粘贴纯文本不走 Markdown 解析、折行行号与 4 位行号槽；
 * 3) 文章严格 HTTP(S) 链接识别（括号/逗号/中文邻接均识别，拒绝邮箱/无协议文件名，自愈旧 mailto 误链接）；
 * 4) /time 时间标记指针拖动换位（可撤销、禁止落入代码块、拖动后不误弹菜单）；
 * 5) 文章图片默认 140px 小图方卡 + 编辑态快捷删除 × + 双击进灯箱 + 尺寸切换 + 分享页紧凑图。
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');
const { marked } = require('marked');
const { renderSharePage } = require('../scripts/share-renderer');
const { sanitizeHtml } = require('../routes/share-routes');

const ROOT = path.resolve(__dirname, '..');

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
global.window = dom.window;
global.document = dom.window.document;
global.Node = dom.window.Node;
global.NodeFilter = dom.window.NodeFilter;
global.DocumentFragment = dom.window.DocumentFragment;
global.MutationObserver = dom.window.MutationObserver;
global.Element = dom.window.Element;
global.HTMLElement = dom.window.HTMLElement;
global.HTMLAnchorElement = dom.window.HTMLAnchorElement;
global.Range = dom.window.Range;
global.Event = dom.window.Event;
global.KeyboardEvent = dom.window.KeyboardEvent;
global.MouseEvent = dom.window.MouseEvent;
global.getSelection = dom.window.getSelection.bind(dom.window);
global.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
if (!dom.window.requestAnimationFrame) {
    dom.window.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
}
if (!dom.window.cancelAnimationFrame) {
    dom.window.cancelAnimationFrame = (id) => clearTimeout(id);
}
global.requestAnimationFrame = dom.window.requestAnimationFrame;
global.cancelAnimationFrame = dom.window.cancelAnimationFrame;
if (!dom.window.Element.prototype.scrollIntoView) {
    dom.window.Element.prototype.scrollIntoView = () => {};
}
dom.window.document.elementFromPoint = () => null;
global.document.elementFromPoint = dom.window.document.elementFromPoint;
dom.window.Element.prototype.getClientRects = () => [];
dom.window.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
dom.window.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
dom.window.Range.prototype.getClientRects = () => [];

vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'public/vendor/tiptap/tiptap.bundle.js'), 'utf8'));

let failures = 0;
function check(name, condition, detail) {
    if (condition) {
        console.log(`PASS ${name}`);
    } else {
        failures += 1;
        console.error(`FAIL ${name}`);
        if (detail !== undefined) console.error(' ', typeof detail === 'string' ? detail : JSON.stringify(detail));
    }
}

const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function makePointerEvent(type, props = {}) {
    const event = new dom.window.MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        view: dom.window,
        button: props.button ?? 0,
        clientX: props.clientX ?? 0,
        clientY: props.clientY ?? 0,
    });
    Object.defineProperty(event, 'pointerId', { value: props.pointerId ?? 1 });
    Object.defineProperty(event, 'pointerType', { value: props.pointerType ?? 'mouse' });
    return event;
}

function makeClipboardEvent(type, initial = {}) {
    const store = new Map(Object.entries(initial));
    const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
        value: {
            files: [],
            getData: (mime) => store.get(mime) || '',
            setData: (mime, val) => { store.set(mime, String(val)); },
            _store: store,
        },
        configurable: true,
    });
    return event;
}

async function main() {
    const { HybridMarkdownEditor } = await import(pathToFileURL(path.join(ROOT, 'public/tiptap-editor.js')).href);
    const { isStrictHttpUrl, findHttpUrlsInText } = await import(pathToFileURL(path.join(ROOT, 'public/managers/tiptap-extensions.js')).href);
    const { buildLineNumbers } = await import(pathToFileURL(path.join(ROOT, 'public/managers/tiptap-code-block-view.js')).href);
    const { TextSelection } = globalThis.DumbPadTiptap.PM.state;

    const container = document.createElement('div');
    container.className = 'typora-editor-shell';
    document.body.appendChild(container);
    const editor = new HybridMarkdownEditor(container, {});
    await editor.whenReady();
    const view = editor.editor.view;

    /* ========== 1. mark-popover 单条高亮/划线独立色板 ========== */
    {
        editor.setValue('前 <mark>重点词</mark> 后', false);
        const markEl = container.querySelector('mark.md-mark');
        markEl.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(30);
        const popover = document.body.querySelector('.mark-popover');
        const swatches = [...popover.querySelectorAll('.mark-popover-swatch')];
        check('1.1 highlight mark-popover renders theme default + 7 color swatches',
            popover.classList.contains('has-color-palette') && swatches.length === 8,
            swatches.map((s) => s.dataset.markColor));
        check('1.2 default swatch is initially active',
            swatches[0]?.dataset.markColor === 'default' && swatches[0].classList.contains('is-active'));

        const mintBtn = popover.querySelector('[data-mark-color="mint"]');
        mintBtn.click();
        await wait(30);
        check('1.3 clicking mint swatch writes data-color="mint" to DOM and markdown',
            container.querySelector('mark.md-mark')?.getAttribute('data-color') === 'mint'
                && editor.getValue() === '前 <mark data-color="mint">重点词</mark> 后',
            editor.getValue());
        check('1.4 mint swatch updates active state in-place', mintBtn.classList.contains('is-active'));

        // 连续切换颜色（sky）后仍可刷新幂等
        popover.querySelector('[data-mark-color="sky"]').click();
        await wait(30);
        const skyMd = editor.getValue();
        check('1.5 consecutive color change updates to sky without reopening popover',
            skyMd === '前 <mark data-color="sky">重点词</mark> 后', skyMd);
        editor.setValue(skyMd, false);
        check('1.6 colored highlight roundtrips identically', editor.getValue() === skyMd, editor.getValue());

        // 切回默认色（跟随主题）
        container.querySelector('mark.md-mark').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(30);
        popover.querySelector('[data-mark-color="default"]').click();
        await wait(30);
        check('1.7 resetting highlight to theme default removes data-color',
            editor.getValue() === '前 <mark>重点词</mark> 后', editor.getValue());

        // 划线同样支持独立选色 + 线型（实线/虚线/点线/波浪线），互相切换不丢失另一属性
        editor.setValue('前 <span data-draw style="text-decoration:underline blue;text-decoration-thickness:2px;">划线词</span> 后', false);
        container.querySelector('[data-draw]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(30);
        const drawSwatches = [...popover.querySelectorAll('.mark-popover-swatch')];
        const roseBtn = popover.querySelector('[data-mark-color="rose"]');
        const greenBtn = popover.querySelector('[data-mark-color="green"]');
        const slateBtn = popover.querySelector('[data-mark-color="slate"]');
        const lineBtns = [...popover.querySelectorAll('.mark-popover-line-btn')];
        check('1.8 draw mark-popover renders 8 swatches (default + 7 colors) and 4 line style buttons',
            drawSwatches.length === 8 && Boolean(roseBtn) && Boolean(greenBtn) && Boolean(slateBtn)
                && popover.classList.contains('has-line-styles')
                && lineBtns.map((b) => b.dataset.drawLine).join(',') === 'solid,dashed,dotted,wavy',
            { swatches: drawSwatches.map((s) => s.dataset.markColor), lines: lineBtns.map((b) => b.dataset.drawLine) });
        check('1.8b solid line style is initially active',
            popover.querySelector('[data-draw-line="solid"]')?.classList.contains('is-active') === true);
        roseBtn.click();
        await wait(30);
        const roseMd = editor.getValue();
        check('1.9 draw color serializes data-color="rose" and roundtrips',
            roseMd.includes('data-color="rose"')
                && !roseMd.includes('data-line=')
                && container.querySelector('[data-draw]')?.getAttribute('data-color') === 'rose',
            roseMd);
        popover.querySelector('[data-draw-line="wavy"]').click();
        await wait(30);
        const roseWavyMd = editor.getValue();
        check('1.9b switching draw line style to wavy preserves color="rose" and writes data-line="wavy"',
            roseWavyMd.includes('data-color="rose"')
                && roseWavyMd.includes('data-line="wavy"')
                && container.querySelector('[data-draw]')?.getAttribute('data-line') === 'wavy',
            roseWavyMd);
        popover.querySelector('[data-mark-color="teal"]').click();
        await wait(30);
        const tealWavyMd = editor.getValue();
        check('1.9c switching draw color after wavy preserves data-line="wavy"',
            tealWavyMd.includes('data-color="teal"') && tealWavyMd.includes('data-line="wavy"'),
            tealWavyMd);
        editor.setValue(tealWavyMd, false);
        check('1.10 colored wavy draw survives reload', editor.getValue() === tealWavyMd, editor.getValue());

        // 切回默认实线后移除 data-line 属性，保留颜色
        container.querySelector('[data-draw]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(30);
        popover.querySelector('[data-draw-line="solid"]').click();
        await wait(30);
        check('1.10b resetting draw line style to solid removes data-line while keeping color',
            editor.getValue().includes('data-color="teal"') && !editor.getValue().includes('data-line='),
            editor.getValue());

        // 不同颜色的高亮与不同线型的划线夹行内代码均不误合并
        const diffColors = '<mark data-color="mint">甲</mark>`code`<mark data-color="peach">乙</mark>';
        editor.setValue(diffColors, false);
        const marks = [...container.querySelectorAll('mark.md-mark')];
        check('1.11 differently-colored marks across inline code stay separate',
            marks.length === 2
                && marks[0].getAttribute('data-color') === 'mint'
                && marks[1].getAttribute('data-color') === 'peach',
            marks.map((m) => m.outerHTML));

        const diffLines = '<span data-draw data-line="dashed" style="text-decoration:underline blue;text-decoration-thickness:2px;">甲</span>`code`<span data-draw data-line="wavy" style="text-decoration:underline blue;text-decoration-thickness:2px;">乙</span>';
        editor.setValue(diffLines, false);
        const draws = [...container.querySelectorAll('[data-draw]')];
        check('1.11b differently-styled draws across inline code stay separate',
            draws.length === 2
                && draws[0].getAttribute('data-line') === 'dashed'
                && draws[1].getAttribute('data-line') === 'wavy',
            draws.map((d) => d.outerHTML));

        // 分享页同步保留单条 data-color 与 data-line 样式规则
        const shareHtml = renderSharePage({
            notepad: { id: 'n1', title: '测试' },
            content: '<mark data-color="orange">暖杏高亮</mark> <mark data-color="slate">雾云高亮</mark> <span data-draw data-color="green" data-line="wavy">森林波浪</span>',
            marked,
            sanitizeHtml,
        });
        check('1.12 share page preserves per-mark data-color and data-line attributes & CSS',
            shareHtml.includes('<mark class="md-mark" data-color="orange">暖杏高亮</mark>')
                && shareHtml.includes('<mark class="md-mark" data-color="slate">雾云高亮</mark>')
                && shareHtml.includes('data-color="green"')
                && shareHtml.includes('data-line="wavy"')
                && shareHtml.includes('.md-mark[data-color="orange"]')
                && shareHtml.includes('.md-mark[data-color="slate"]')
                && shareHtml.includes('.markdown-body [data-draw][data-color="green"]')
                && shareHtml.includes('.markdown-body [data-draw][data-color="slate"]')
                && shareHtml.includes('[data-draw][data-line="wavy"]'),
            shareHtml.slice(0, 400));
    }

    /* ========== 2. 代码块 Ctrl+A、复制/剪切/粘贴、行号 ========== */
    {
        editor.setValue('文章开头段落\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\n文章末尾段落', false);
        let codeBlockStart = -1;
        let codeBlockEnd = -1;
        view.state.doc.descendants((node, pos) => {
            if (node.type.name === 'codeBlock' && codeBlockStart < 0) {
                codeBlockStart = pos + 1;
                codeBlockEnd = pos + 1 + node.content.size;
                return false;
            }
            return true;
        });
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, codeBlockStart + 3)));

        // Ctrl+A 只选代码块内部
        const ctrlA = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true });
        view.dom.dispatchEvent(ctrlA);
        check('2.1 Ctrl+A inside codeBlock is consumed and selects only codeBlock content',
            ctrlA.defaultPrevented
                && view.state.selection.from === codeBlockStart
                && view.state.selection.to === codeBlockEnd,
            { from: view.state.selection.from, to: view.state.selection.to, codeBlockStart, codeBlockEnd });

        // 复制代码块选区输出纯代码，不包裹 ```js 围栏
        const copyEv = makeClipboardEvent('copy');
        view.dom.dispatchEvent(copyEv);
        check('2.2 copy inside codeBlock writes raw code without markdown fences',
            copyEv.defaultPrevented && copyEv.clipboardData.getData('text/plain') === 'const a = 1;\nconst b = 2;',
            copyEv.clipboardData.getData('text/plain'));

        // 粘贴含 Markdown / HTML 语法的多行代码时原样落入，不被解析
        const rawCode = '# 标题\n\n**加粗** 与 <div>raw</div>\n- item';
        const pasteEv = makeClipboardEvent('paste', {
            'text/plain': rawCode,
            'text/html': '<h1>标题</h1><p><strong>加粗</strong></p>',
        });
        view.dom.dispatchEvent(pasteEv);
        check('2.3 paste inside codeBlock inserts literal text without Markdown/HTML parsing',
            pasteEv.defaultPrevented && editor.getValue().includes(`\`\`\`js\n${rawCode}\n\`\`\``),
            editor.getValue());

        // 剪切代码块内选区输出纯文本并删除选区
        let newStart = -1;
        view.state.doc.descendants((node, pos) => {
            if (node.type.name === 'codeBlock' && newStart < 0) {
                newStart = pos + 1;
                return false;
            }
            return true;
        });
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, newStart, newStart + 4)));
        const cutEv = makeClipboardEvent('cut');
        view.dom.dispatchEvent(cutEv);
        check('2.4 cut inside codeBlock writes raw code and deletes selection',
            cutEv.defaultPrevented
                && cutEv.clipboardData.getData('text/plain') === '# 标题'
                && !editor.getValue().includes('# 标题'),
            { cut: cutEv.clipboardData.getData('text/plain'), val: editor.getValue() });

        // 1000+ 行代码块自动切换 data-line-digits="4"
        const longCode = Array.from({ length: 1005 }, (_, i) => `line_${i + 1}`).join('\n');
        editor.setValue(`\`\`\`txt\n${longCode}\n\`\`\``, false);
        const pre = container.querySelector('.vditor-wysiwyg__block pre');
        check('2.5 1000+ line codeBlock marks data-line-digits="4"',
            pre?.dataset.lineDigits === '4' && pre?.dataset.lineNumbers.endsWith('\n1005'),
            { digits: pre?.dataset.lineDigits, tail: pre?.dataset.lineNumbers.slice(-15) });

        // buildLineNumbers 在无布局环境稳定输出逻辑行号
        check('2.6 buildLineNumbers outputs exact logical rows',
            buildLineNumbers('a\nb\nc') === '1\n2\n3');
    }

    /* ========== 3. 文章严格 HTTP(S) 链接识别 & 排除邮箱误识别 ========== */
    {
        check('3.1 isStrictHttpUrl accepts http/https and rejects emails & filenames',
            isStrictHttpUrl('https://chat.deepseek.com/share/8hppz7a6ej08r8s6qe')
                && isStrictHttpUrl('http://localhost:3000/test?x=1')
                && !isStrictHttpUrl('easonding134@gmail.com')
                && !isStrictHttpUrl('easonding134@gmail.com------')
                && !isStrictHttpUrl('mailto:xxt221673@gmail.com')
                && !isStrictHttpUrl('README.md')
                && !isStrictHttpUrl('1.com'));

        const pairLine = '(https://chat.deepseek.com/share/8hppz7a6ej08r8s6qe, https://chatgpt.com/share/6b0bbe38-2678-83ee-a87d-4da6ab15b89b?ogimg=plain)';
        const found = findHttpUrlsInText(pairLine);
        check('3.2 findHttpUrlsInText extracts both URLs inside parens and comma',
            found.length === 2
                && found[0].href === 'https://chat.deepseek.com/share/8hppz7a6ej08r8s6qe'
                && found[1].href === 'https://chatgpt.com/share/6b0bbe38-2678-83ee-a87d-4da6ab15b89b?ogimg=plain',
            found);

        // 载入期：括号内双链接 + 中文邻接 + 平衡括号 URL 全部渲染为 <a>，邮箱与文件名不渲染为 <a>
        editor.setValue(
            `- [ ] ${pairLine}\n\n参考https://example.com/a，详见（https://en.wikipedia.org/wiki/Markdown_(markup)）。\n\neasonding134@gmail.com------T4\n\napple:\nxxt221673@gmail.com\n\n查看 README.md 与 app.js`,
            false
        );
        const hrefs = [...container.querySelectorAll('.tiptap a[href]')].map((a) => a.getAttribute('href'));
        check('3.3 load renders all 4 HTTP(S) URLs and 0 emails/filenames',
            hrefs.length === 4
                && hrefs[0] === 'https://chat.deepseek.com/share/8hppz7a6ej08r8s6qe'
                && hrefs[1] === 'https://chatgpt.com/share/6b0bbe38-2678-83ee-a87d-4da6ab15b89b?ogimg=plain'
                && hrefs[2] === 'https://example.com/a'
                && hrefs[3] === 'https://en.wikipedia.org/wiki/Markdown_(markup)',
            hrefs);

        // 旧数据里被错误自动链接的裸邮箱 mailto: 在载入时自愈解包，手写文案 mailto: 保留
        editor.setValue(
            '误链 [xxt221673@gmail.com](mailto:xxt221673@gmail.com) 与 <easonding134@gmail.com> 与 [联系支持](mailto:help@example.com)',
            false
        );
        const mailAnchors = [...container.querySelectorAll('.tiptap a[href]')];
        check('3.4 auto-linked bare email mailto anchors unwrap while custom-label mailto survives',
            mailAnchors.length === 1
                && mailAnchors[0].textContent === '联系支持'
                && mailAnchors[0].getAttribute('href') === 'mailto:help@example.com'
                && editor.getValue().includes('xxt221673@gmail.com')
                && !editor.getValue().includes('mailto:xxt221673@gmail.com'),
            { anchors: mailAnchors.map((a) => a.outerHTML), md: editor.getValue() });

        // 实时编辑：键入网址后接逗号/右括号自动成链，键入邮箱不成链
        editor.setValue('', false);
        editor.editor.commands.insertContent('(https://a.example.com, ');
        editor.editor.commands.insertContent('xxt221673@gmail.com ');
        const liveAnchors = [...container.querySelectorAll('.tiptap a[href]')];
        check('3.5 live editing links URL after comma and never links typed email',
            liveAnchors.length === 1 && liveAnchors[0].getAttribute('href') === 'https://a.example.com',
            liveAnchors.map((a) => a.outerHTML));
    }

    /* ========== 4. /time 时间块拖动换位 ========== */
    {
        editor.setValue('第一段 [[time:create:2026-12-05 01:00:00]] 尾巴\n\n第二段目标', false);
        await wait(600);
        const markerEl = container.querySelector('.md-time-marker');
        check('4.1 time marker renders data-time-draggable="true" and disables native draggable',
            markerEl?.getAttribute('data-time-draggable') === 'true'
                && editor.editor.schema.nodes.timeMarker.spec.draggable === false);

        // 找到第二段末尾坐标并模拟 pointerdown → pointermove → pointerup
        const secondPara = editor.editor.state.doc.child(1);
        const secondParaEnd = editor.editor.state.doc.child(0).nodeSize + 1 + secondPara.content.size;
        const origPosAtCoords = view.posAtCoords;
        view.posAtCoords = () => ({ pos: secondParaEnd, inside: secondParaEnd });
        try {
            markerEl.dispatchEvent(makePointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerId: 7 }));
            view.dom.dispatchEvent(makePointerEvent('pointermove', { clientX: 40, clientY: 80, pointerId: 7 }));
            check('4.2 active drag marks marker .is-dragging and editor drop target',
                markerEl.classList.contains('is-dragging')
                    && view.dom.classList.contains('is-time-marker-drop-target'));
            view.dom.dispatchEvent(makePointerEvent('pointerup', { clientX: 40, clientY: 80, pointerId: 7 }));
        } finally {
            view.posAtCoords = origPosAtCoords;
        }
        await wait(30);
        const afterMove = editor.getValue();
        check('4.3 dropping time marker moves it to target paragraph',
            afterMove.includes('第二段目标[[time:create:2026-12-05 01:00:00]]')
                && !afterMove.split('\n\n')[0].includes('[[time:'),
            afterMove);

        // 拖动结束后紧跟着的 click 不应弹出更新/删除菜单
        const movedMarker = container.querySelector('.md-time-marker');
        movedMarker.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(20);
        const timeMenu = document.body.querySelector('.time-marker-menu');
        check('4.4 click immediately after drag does not pop up time marker menu',
            !timeMenu || timeMenu.style.display === 'none');

        // 拖动换位可撤销
        editor.editor.commands.undo();
        check('4.5 time marker drag move is undoable',
            editor.getValue().split('\n\n')[0].includes('[[time:create:2026-12-05 01:00:00]]'),
            editor.getValue());
    }

    /* ========== 5. 文章图片小巧方卡（编辑/阅读态） ========== */
    {
        const imgA = '/api/assets/aaaa0123456789ab/preview';
        const imgB = '/api/assets/bbbb0123456789ab/preview';
        editor.setValue(`![图A](${imgA} "dumbpad-width=140")\n\n![图B](${imgB} "dumbpad-width=140")`, false);
        await wait(600);
        const cards = [...container.querySelectorAll('.dumbpad-image-card')];
        check('5.1 compact images render as .dumbpad-image-card.is-compact with quick-delete button',
            cards.length === 2
                && cards.every((c) => c.classList.contains('is-compact') && Boolean(c.querySelector('.dumbpad-image-quick-delete'))),
            cards.map((c) => c.outerHTML));

        // 编辑态点击右上角 × 直接删除该图且可撤销
        cards[0].querySelector('.dumbpad-image-quick-delete').click();
        await wait(30);
        check('5.2 clicking quick-delete removes the image in edit mode',
            container.querySelectorAll('.dumbpad-image-card').length === 1
                && !editor.getValue().includes(imgA)
                && editor.getValue().includes(imgB),
            editor.getValue());
        editor.editor.commands.undo();
        check('5.3 quick-delete is undoable',
            container.querySelectorAll('.dumbpad-image-card').length === 2 && editor.getValue().includes(imgA));

        // 编辑态双击打开灯箱
        const firstImg = container.querySelector('.dumbpad-article-image');
        firstImg.dispatchEvent(new dom.window.MouseEvent('dblclick', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(20);
        const lightbox = document.body.querySelector('.article-image-lightbox');
        check('5.4 double-clicking image in edit mode opens lightbox', lightbox && lightbox.hidden === false);
        lightbox.querySelector('.article-image-lightbox-close').click();

        // 尺寸菜单高亮当前档位，切到 720 移除 is-compact，切回 140 恢复 is-compact
        firstImg.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, view: dom.window }));
        await wait(20);
        const sizeMenu = document.body.querySelector('.article-image-size-menu');
        check('5.5 size menu highlights active compact button (140)',
            sizeMenu.querySelector('[data-image-width="140"]')?.classList.contains('is-active') === true);
        sizeMenu.querySelector('[data-image-width="720"]').click();
        await wait(20);
        check('5.6 switching to 720 removes is-compact',
            container.querySelectorAll('.dumbpad-image-card')[0]?.classList.contains('is-compact') === false);

        // 分享页：140px 小图输出紧凑缩略属性
        const shareImgHtml = renderSharePage({
            notepad: { id: 'n2', title: '图集' },
            content: `![图A](${imgA} "dumbpad-width=140")`,
            marked,
            sanitizeHtml,
        });
        check('5.7 share page marks compact images with data-dumbpad-compact="1"',
            shareImgHtml.includes('data-dumbpad-compact="1"'), shareImgHtml.slice(0, 400));
    }

    /* ========== 6. Mermaid 灯箱双指触屏缩放与双击缩放 ========== */
    {
        const { openArticleLightbox } = await import(pathToFileURL(path.join(ROOT, 'public/managers/tiptap-image-interactions.js')).href);
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 800 600');
        svg.innerHTML = '<rect width="800" height="600"></rect>';

        const viewport = document.body.querySelector('.article-image-lightbox-svg');
        const canvas = document.body.querySelector('.article-image-lightbox-canvas');
        const pctEl = document.body.querySelector('.article-image-lightbox-pct');
        Object.defineProperty(viewport, 'clientWidth', { value: 400, configurable: true });
        Object.defineProperty(viewport, 'clientHeight', { value: 600, configurable: true });
        Object.defineProperty(canvas, 'offsetWidth', { value: 832, configurable: true });
        Object.defineProperty(canvas, 'offsetHeight', { value: 632, configurable: true });
        viewport.getBoundingClientRect = () => ({ left: 0, top: 60, right: 400, bottom: 660, width: 400, height: 600 });

        openArticleLightbox({ name: '图表', svg });
        const initialPct = parseInt(pctEl.textContent, 10);
        check('6.1 mermaid lightbox opens at fit zoom', initialPct > 0 && initialPct <= 100, pctEl.textContent);

        // 双指张开（距离 100 → 200）：缩放约翻倍
        viewport.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 150, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 12, pointerType: 'touch', clientX: 250, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointermove', { pointerId: 11, pointerType: 'touch', clientX: 100, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointermove', { pointerId: 12, pointerType: 'touch', clientX: 300, clientY: 300 }));
        const zoomedInPct = parseInt(pctEl.textContent, 10);
        check('6.2 two-finger pinch out zooms mermaid canvas (~2x)',
            zoomedInPct >= Math.round(initialPct * 1.8), { initialPct, zoomedInPct });

        // 松开一根手指后剩余单指平移不报错且保持当前缩放
        viewport.dispatchEvent(makePointerEvent('pointerup', { pointerId: 12, pointerType: 'touch', clientX: 300, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointermove', { pointerId: 11, pointerType: 'touch', clientX: 140, clientY: 320 }));
        check('6.3 releasing one finger hands off cleanly to single-finger pan without zoom jump',
            parseInt(pctEl.textContent, 10) === zoomedInPct, { zoomedInPct, after: pctEl.textContent });
        viewport.dispatchEvent(makePointerEvent('pointerup', { pointerId: 11, pointerType: 'touch', clientX: 140, clientY: 320 }));

        // 触屏双击从放大态复位回适应屏幕
        viewport.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 13, pointerType: 'touch', clientX: 200, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointerup', { pointerId: 13, pointerType: 'touch', clientX: 200, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 14, pointerType: 'touch', clientX: 200, clientY: 300 }));
        viewport.dispatchEvent(makePointerEvent('pointerup', { pointerId: 14, pointerType: 'touch', clientX: 200, clientY: 300 }));
        check('6.4 double-tap resets zoomed mermaid canvas back to fit zoom',
            parseInt(pctEl.textContent, 10) === initialPct, { initialPct, after: pctEl.textContent });

        document.body.querySelector('.article-image-lightbox-close').click();
    }

    editor.editor?.destroy?.();

    if (failures > 0) {
        console.error(`\n${failures} check(s) failed`);
        process.exit(1);
    }
    console.log('\nAll article editor enhancement checks passed');
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
