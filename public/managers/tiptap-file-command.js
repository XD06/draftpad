/**
 * Tiptap 文章编辑器的 /file 命令：光标前输入 /file 后按 Enter，打开文件
 * 选择器，上传后把 /file 替换为资产引用 Markdown（图片带 dumbpad-width
 * 默认宽、文件用旧 buildArticleFileMarkdown 形态）。WYSIWYG 路径经
 * editorProps.handleKeyDown 拦截（directProps 优先于 SoftEnterShortcut
 * 等插件键位），位置经 transaction 监听随文档编辑重映射；源码模式走
 * textarea 的 findFileCommandBeforeCursor / replaceFileCommand。上传期间
 * 用户继续编辑是常态：插入用的是映射后的最新位置，失败时响亮提示。
 */
import { Extension, PM } from './tiptap-runtime.js';
import { getFileCategory, getFileIconSvg } from './file-type-icons.js';
import {
    AssetApiClient,
    ARTICLE_FILE_ACCEPT,
    isAudioFile,
    isImageFile,
    isVideoFile,
} from './asset-api-client.js';
import {
    FILE_COMMAND,
    buildArticleImageMarkdown,
    findFileCommandBeforeCursor,
    buildArticleFileMarkdown,
    buildArticleMediaMarkdown,
    formatFileSize,
    replaceFileCommand,
} from './article-file-command.js';

const { Plugin, PluginKey } = PM.state;
const { Decoration, DecorationSet } = PM.view;

export const articleUploadProgressPluginKey = new PluginKey('dumbpadArticleUploadProgress');

function renderUploadCardWidgetDom(item, view) {
    if (item.dom) return item.dom;

    const card = document.createElement('span');
    card.className = 'article-upload-card';
    card.dataset.uploadId = item.id;
    card.setAttribute('contenteditable', 'false');
    card.setAttribute('role', 'status');

    const cat = item.isImage
        ? { id: 'image', name: '图片', color: 'var(--primary-color)' }
        : getFileCategory(item.file?.name, item.file?.type);
    const themeColor = cat.color || 'var(--primary-color)';
    card.style.setProperty('--upload-theme', themeColor);

    const icon = document.createElement('span');
    icon.className = 'article-upload-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.style.color = themeColor;
    icon.style.background = `color-mix(in srgb, ${themeColor} 15%, transparent)`;
    icon.innerHTML = item.isImage
        ? getFileIconSvg('image', item.file?.type || '', { size: 20 })
        : getFileIconSvg(cat, item.file?.type || '', { size: 20 });

    const content = document.createElement('span');
    content.className = 'article-upload-content';

    const heading = document.createElement('span');
    heading.className = 'article-upload-heading';

    const nameEl = document.createElement('span');
    nameEl.className = 'article-upload-name';
    nameEl.textContent = item.file?.name || (item.isImage ? '图片' : '文件');

    const sizeEl = document.createElement('span');
    sizeEl.className = 'article-upload-size';
    sizeEl.textContent = formatFileSize(item.file?.size || item.total || 0);

    heading.append(nameEl, sizeEl);

    const statusEl = document.createElement('span');
    statusEl.className = 'article-upload-status';
    const percent = Math.round(item.percent || 0);
    statusEl.textContent = item.phase === 'processing'
        ? '服务器处理中…'
        : (item.phase === 'error' ? (item.error || '上传失败') : `上传中 ${percent}%`);

    const progress = document.createElement('span');
    progress.className = 'article-upload-progress';

    const progressFill = document.createElement('span');
    progressFill.className = 'article-upload-progress-fill';
    const initialScale = (item.phase === 'error' ? 100 : percent) / 100;
    progressFill.style.width = `${item.phase === 'error' ? 100 : percent}%`;
    progressFill.style.setProperty('--upload-scale', String(initialScale));
    progress.append(progressFill);

    content.append(heading, statusEl, progress);
    card.append(icon, content);

    const actions = document.createElement('span');
    actions.className = 'article-upload-actions';
    actions.hidden = item.phase !== 'error';

    // 保留 removeBtn 作为第一个 button，确保既有点选清理契约一致；CSS row-reverse 让重试在左侧显示
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'article-upload-remove';
    removeBtn.textContent = '移除';
    removeBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        view?.dispatch?.(view.state.tr.setMeta(articleUploadProgressPluginKey, {
            type: 'REMOVE_UPLOADS',
            ids: [item.id],
        }));
    });
    actions.append(removeBtn);

    let retryBtn = null;
    if (typeof item.onRetry === 'function' && item.file) {
        retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'article-upload-retry';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (item.phase === 'uploading' || item.phase === 'processing') return;
            void item.onRetry(item);
        });
        actions.append(retryBtn);
    }

    card.append(actions);

    item.dom = card;
    item.statusEl = statusEl;
    item.progressFill = progressFill;
    item.actions = actions;
    item.retryBtn = retryBtn;

    return card;
}

// 也被 tiptap-image-paste.js 复用：粘贴上传共用同一套卡片与状态更新。
export function updateUploadProgress(item, progress = {}) {
    if (progress.phase) item.phase = progress.phase;
    if (typeof progress.percent === 'number') item.percent = progress.percent;
    if (typeof progress.total === 'number') item.total = progress.total;
    if (typeof progress.loaded === 'number') item.loaded = progress.loaded;
    if ('error' in progress) item.error = progress.error;

    if (!item.dom) return;

    const roundPercent = Math.min(100, Math.max(0, Math.round(item.percent || 0)));
    if (item.phase === 'error') {
        item.dom.classList.add('is-error');
        if (item.statusEl) item.statusEl.textContent = item.error || '上传失败';
        if (item.progressFill) {
            item.progressFill.style.width = '100%';
            item.progressFill.style.setProperty('--upload-scale', '1');
        }
        if (item.actions) item.actions.hidden = false;
        if (item.retryBtn) item.retryBtn.disabled = false;
        item.dom.setAttribute('aria-label', `${item.file?.name || '文件'}，上传失败`);
    } else if (item.phase === 'processing') {
        item.dom.classList.remove('is-error');
        if (item.statusEl) item.statusEl.textContent = '服务器处理中…';
        if (item.progressFill) {
            item.progressFill.style.width = '100%';
            item.progressFill.style.setProperty('--upload-scale', '1');
        }
        if (item.actions) item.actions.hidden = true;
        item.dom.setAttribute('aria-label', `${item.file?.name || '文件'}，服务器处理中…`);
    } else {
        item.dom.classList.remove('is-error');
        if (item.statusEl) item.statusEl.textContent = `上传中 ${roundPercent}%`;
        if (item.progressFill) {
            item.progressFill.style.width = `${roundPercent}%`;
            item.progressFill.style.setProperty('--upload-scale', String(roundPercent / 100));
        }
        if (item.actions) item.actions.hidden = true;
        item.dom.setAttribute('aria-label', `${item.file?.name || '文件'}，上传中 ${roundPercent}%`);
    }
}

export async function retryUploadCardItem(adapter, item, buildMarkdown) {
    if (!adapter || !item?.file) return false;
    const view = adapter.editor?.view;
    const assetApi = adapter.assetApi || new AssetApiClient({ maxFileBytes: adapter.assetMaxFileBytes ?? undefined });
    adapter.assetApi = assetApi;
    if (item.retryBtn) item.retryBtn.disabled = true;
    updateUploadProgress(item, { phase: 'uploading', percent: 0, error: null });
    try {
        const onProgress = (p) => updateUploadProgress(item, p);
        const asset = item.isImage
            ? await assetApi.uploadImage(item.file, { onProgress })
            : await assetApi.uploadFile(item.file, { onProgress });
        const markdown = typeof buildMarkdown === 'function'
            ? buildMarkdown(item.file, asset)
            : (item.isImage ? buildArticleImageMarkdown(asset) : buildArticleFileMarkdown(asset));
        const activeView = adapter.editor?.view || view;
        const pluginState = activeView ? articleUploadProgressPluginKey.getState(activeView.state) : null;
        const trackedItem = pluginState?.items?.find?.((entry) => entry.id === item.id);
        const targetPos = trackedItem?.pos ?? item.pos ?? adapter.editor?.state?.selection?.from ?? 0;
        if (activeView) {
            activeView.dispatch(activeView.state.tr.setMeta(articleUploadProgressPluginKey, {
                type: 'REMOVE_UPLOADS',
                ids: [item.id],
            }));
        }
        if (markdown && adapter.editor?.commands?.insertContentAt) {
            const docSize = adapter.editor.state.doc.content.size;
            const anchor = Math.max(0, Math.min(targetPos, docSize));
            adapter.editor.commands.insertContentAt(anchor, markdown);
            adapter.notifyEditorValueChanged?.(adapter.getValue());
        }
        return true;
    } catch (error) {
        console.error(`Failed to retry article ${item.isImage ? 'image' : 'file'} upload:`, error);
        updateUploadProgress(item, { phase: 'error', error: error?.message || '上传失败' });
        window.toaster?.show?.(`${item.isImage ? '图片' : '文件'}重试上传失败，请检查网络`, 'error', false, 3200);
        return false;
    }
}

export const TiptapArticleUploadProgress = Extension.create({
    name: 'tiptapArticleUploadProgress',

    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: articleUploadProgressPluginKey,
                state: {
                    init() {
                        return { items: [] };
                    },
                    apply(tr, pluginState) {
                        const meta = tr.getMeta(articleUploadProgressPluginKey);
                        let items = pluginState.items;
                        if (meta) {
                            if (meta.type === 'ADD_UPLOADS') {
                                items = [...items, ...(meta.uploads || [])];
                            } else if (meta.type === 'REMOVE_UPLOADS') {
                                const removeIds = new Set(meta.ids || []);
                                items = items.filter(item => !removeIds.has(item.id));
                            } else if (meta.type === 'CLEAR') {
                                items = [];
                            }
                        }
                        if (tr.docChanged && items.length > 0) {
                            items = items.map(item => ({
                                ...item,
                                pos: tr.mapping.map(item.pos, 0),
                            }));
                        }
                        return { items };
                    },
                },
                props: {
                    decorations(state) {
                        const pluginState = articleUploadProgressPluginKey.getState(state);
                        if (!pluginState || !pluginState.items.length) {
                            return DecorationSet.empty;
                        }
                        const docSize = state.doc.content.size;
                        const decorations = [];
                        pluginState.items.forEach((item, index) => {
                            const pos = Math.max(0, Math.min(item.pos, docSize));
                            decorations.push(
                                Decoration.widget(pos, (view) => renderUploadCardWidgetDom(item, view), {
                                    key: item.id,
                                    side: index,
                                    stopEvent: () => true,
                                })
                            );
                        });
                        return DecorationSet.create(state.doc, decorations);
                    },
                },
            }),
        ];
    },
});

const FILE_COMMAND_LENGTH = FILE_COMMAND.length;

export function createFileCommandController(adapter) {
    // adapter：HybridMarkdownEditor 实例（提供 editor / container /
    // sourceMode / getSourceTextarea / assetMaxFileBytes / assetApi 等）。
    let pendingPos = null;         // WYSIWYG：/file 起始位置（随事务映射）
    let pendingSourceRange = null; // 源码模式：/file 在 textarea 值中的区间
    let fileInput = null;

    /** 落文分类：图片 → 图片 markdown；可播放音视频 → 媒体节点 markdown；其余 → 附件链接。 */
    function buildArticleUploadMarkdown(file, asset) {
        if (isImageFile(file)) return buildArticleImageMarkdown(asset);
        if (isVideoFile(file)) return buildArticleMediaMarkdown(asset, 'video');
        if (isAudioFile(file)) return buildArticleMediaMarkdown(asset, 'audio');
        return buildArticleFileMarkdown(asset);
    }

    const getAssetApi = () => {
        if (!adapter.assetApi) {
            adapter.assetApi = new AssetApiClient({ maxFileBytes: adapter.assetMaxFileBytes ?? undefined });
        }
        return adapter.assetApi;
    };

    const isFileCommandKeydown = (event) => Boolean(
        event && event.key === 'Enter' && !event.ctrlKey && !event.metaKey
        && !event.altKey && !event.shiftKey && !event.isComposing && !adapter.isComposing
    );

    /* ---------------- WYSIWYG：Enter 拦截 ---------------- */

    function handleKeyDown(view, event) {
        if (!isFileCommandKeydown(event)) return false;
        const { state } = view;
        const { selection } = state;
        if (!selection.empty) return false;
        const $from = selection.$from;
        // 代码块 / 内联代码是命令禁区（与旧 handleWysiwygFileCommand 对齐）。
        if ($from.parent.type.spec.code) return false;
        if ($from.marks().some(mark => mark.type.name === 'code')) return false;
        const textBefore = $from.parent.textBetween(
            Math.max(0, $from.parentOffset - FILE_COMMAND_LENGTH),
            $from.parentOffset
        );
        if (textBefore !== FILE_COMMAND) return false;
        // /files、/filexyz 不触发（与旧 findFileCommandBeforeCursor 一致）。
        const after = $from.nodeAfter;
        if (after?.isText && /^[A-Za-z0-9_-]/.test(after.text || '')) return false;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        pendingPos = selection.from - FILE_COMMAND_LENGTH;
        openPicker();
        return true;
    }

    /** 每个文档事务后重映射挂起的插入位置（用户在上传期间继续编辑）。 */
    function handleTransaction(transaction) {
        if (!transaction || !transaction.docChanged || pendingPos === null) return;
        pendingPos = transaction.mapping.map(pendingPos, 1);
    }

    /* ---------------- 文件选择与上传 ---------------- */

    function openPicker({ sourceRange = null } = {}) {
        pendingSourceRange = sourceRange;
        if (!fileInput) {
            fileInput = document.createElement('input');
            fileInput.type = 'file';
            fileInput.multiple = true;
            fileInput.accept = ARTICLE_FILE_ACCEPT;
            fileInput.className = 'article-file-command-input';
            fileInput.tabIndex = -1;
            fileInput.setAttribute('aria-hidden', 'true');
            fileInput.addEventListener('change', () => {
                const files = Array.from(fileInput.files || []);
                fileInput.value = '';
                handleFiles(files);
            });
            fileInput.addEventListener('cancel', () => {
                pendingPos = null;
                pendingSourceRange = null;
                // 原生文件对话框拿走焦点后要还给编辑器，否则用户取消后看不到光标、
                // 也直接打不了字（必须手动点一下编辑区）。
                restoreEditorFocus();
            });
            adapter.container.appendChild(fileInput);
        }
        fileInput.click();
    }

    /** 上传/取消之后把焦点与光标交还编辑器（对话框期间焦点在隐藏 input 上）。 */
    function restoreEditorFocus() {
        if (adapter.sourceMode) {
            adapter.getSourceTextarea()?.focus();
            return;
        }
        adapter.focus?.();
    }

    function deletePendingCommand() {
        if (pendingSourceRange && adapter.getSourceTextarea()) {
            // 源码模式：textarea 值内先删掉 /file（失败由 toast 提示重试）。
            const textarea = adapter.getSourceTextarea();
            const replaced = replaceFileCommand(textarea.value, pendingSourceRange, '');
            if (replaced) {
                textarea.value = replaced.value;
                textarea.setSelectionRange(replaced.selectionStart, replaced.selectionEnd);
                adapter.notifyEditorValueChanged(textarea.value);
            }
            pendingSourceRange = null;
            return;
        }
        if (pendingPos === null) return;
        const view = adapter.editor.view;
        const doc = view.state.doc;
        // 斜杠菜单路径在打开选择器前已删掉命令文本，此时 pendingPos 之后没有
        // 内容；用户也可能在上传期间继续编辑。位置必须先夹紧到文档范围再取
        // 文本——textBetween 越界会抛 TypeError 并中断整个上传链（表现为
        // 「选择器弹了、文件选了、却什么都没发生」）。
        const pos = Math.max(0, Math.min(pendingPos, doc.content.size));
        const to = Math.min(pos + FILE_COMMAND_LENGTH, doc.content.size);
        if (to > pos && doc.textBetween(pos, to) === FILE_COMMAND) {
            view.dispatch(view.state.tr.delete(pos, to));
        }
        // pendingPos 保留：handleTransaction 会在删除事务里把它映射到位。
    }

    async function handleFiles(files) {
        if (!files.length) return;
        const isWysiwyg = pendingPos !== null && !adapter.sourceMode;
        if (!isWysiwyg && !pendingSourceRange) return;

        const assetApi = getAssetApi();

        if (isWysiwyg) {
            deletePendingCommand();
            const view = adapter.editor?.view;
            const startPos = pendingPos;
            const uploadItems = files.map((file, idx) => {
                const isImage = isImageFile(file);
                return {
                    id: `upload-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
                    file,
                    isImage,
                    pos: startPos,
                    percent: 0,
                    phase: 'uploading',
                    error: null,
                    dom: null,
                    statusEl: null,
                    progressFill: null,
                    actions: null,
                    retryBtn: null,
                    onRetry: (failedItem) => retryUploadCardItem(adapter, failedItem, buildArticleUploadMarkdown),
                };
            });

            if (view) {
                view.dispatch(view.state.tr.setMeta(articleUploadProgressPluginKey, {
                    type: 'ADD_UPLOADS',
                    uploads: uploadItems,
                }));
            }

            if (files.length > 1) {
                window.toaster?.show?.(`正在上传 ${files.length} 个文件…`, 'info', false, 2400);
            }

            const uploads = uploadItems.map((item) => {
                const onProgress = (p) => updateUploadProgress(item, p);
                const upload = item.isImage
                    ? assetApi.uploadImage(item.file, { onProgress })
                    : assetApi.uploadFile(item.file, { onProgress });
                return { item, upload };
            });

            const markdowns = [];
            const failures = [];
            await Promise.all(uploads.map(async ({ item, upload }, index) => {
                try {
                    const asset = await upload;
                    markdowns[index] = buildArticleUploadMarkdown(item.file, asset);
                } catch (error) {
                    console.error(`Failed to upload article ${item.isImage ? 'image' : 'file'}:`, error);
                    updateUploadProgress(item, { phase: 'error', error: error?.message || '上传失败' });
                    failures.push(item.file);
                }
            }));

            const successfulIds = uploads
                .map((u, i) => (markdowns[i] ? u.item.id : null))
                .filter(Boolean);
            if (view && successfulIds.length > 0) {
                view.dispatch(view.state.tr.setMeta(articleUploadProgressPluginKey, {
                    type: 'REMOVE_UPLOADS',
                    ids: successfulIds,
                }));
            }

            const ready = markdowns.filter(Boolean);
            if (ready.length) {
                insertIntoWysiwyg(ready);
            }
            if (failures.length) {
                const label = failures.some(file => isImageFile(file)) ? '图片' : '文件';
                window.toaster?.show?.(`${label}上传失败，点击卡片上的「重试」即可继续`, 'error', false, 3600);
            }
            pendingPos = null;
            pendingSourceRange = null;
            return;
        }

        // 源码模式：先记录并删去 /file 锚点（若在上传期间继续编辑，按文本前后缀映射新落点）
        const capturedRange = pendingSourceRange;
        let sourceTextarea = adapter.getSourceTextarea();
        let sourceInsertPos = capturedRange ? Math.max(0, Number(capturedRange.start) || 0) : 0;
        let lastTrackedValue = sourceTextarea ? sourceTextarea.value : '';
        deletePendingCommand();
        if (sourceTextarea) {
            sourceInsertPos = Math.max(0, Math.min(sourceTextarea.selectionStart ?? sourceInsertPos, sourceTextarea.value.length));
            lastTrackedValue = sourceTextarea.value;
        }
        const trackSourceEdits = () => {
            if (!sourceTextarea) return;
            const nextVal = sourceTextarea.value;
            const prevLen = lastTrackedValue.length;
            const nextLen = nextVal.length;
            if (nextLen !== prevLen) {
                let commonPrefix = 0;
                const minLen = Math.min(prevLen, nextLen);
                while (commonPrefix < minLen && lastTrackedValue[commonPrefix] === nextVal[commonPrefix]) {
                    commonPrefix += 1;
                }
                if (commonPrefix <= sourceInsertPos) {
                    sourceInsertPos = Math.max(0, Math.min(nextLen, sourceInsertPos + (nextLen - prevLen)));
                }
            }
            lastTrackedValue = nextVal;
        };
        sourceTextarea?.addEventListener('input', trackSourceEdits);

        if (files.length === 1) {
            window.toaster?.show?.(`正在上传 ${files[0].name}…`, 'info', false, 2400);
        } else {
            window.toaster?.show?.(`正在上传 ${files.length} 个文件…`, 'info', false, 2400);
        }

        let processingNotified = false;
        const uploads = files.map((file) => {
            const isImage = isImageFile(file);
            const onProgress = ({ phase }) => {
                if (phase === 'processing' && !processingNotified) {
                    processingNotified = true;
                    window.toaster?.show?.(`正在处理上传内容…`, 'info', false, 1800);
                }
            };
            const upload = isImage
                ? assetApi.uploadImage(file, { onProgress })
                : assetApi.uploadFile(file, { onProgress });
            return { isImage, upload };
        });

        const markdowns = [];
        const failures = [];
        try {
            await Promise.all(uploads.map(async (item, index) => {
                try {
                    const asset = await item.upload;
                    markdowns[index] = buildArticleUploadMarkdown(files[index], asset);
                } catch (error) {
                    console.error(`Failed to upload article ${item.isImage ? 'image' : 'file'}:`, error);
                    failures.push(files[index]);
                }
            }));

            const ready = markdowns.filter(Boolean);
            if (ready.length) {
                insertIntoSourceMode(ready, sourceInsertPos);
            }
            if (failures.length) {
                const label = failures.some(file => isImageFile(file)) ? '图片' : '文件';
                window.toaster?.show?.(`${label}上传失败，请重试`, 'error', false, 3200);
            }
        } finally {
            sourceTextarea?.removeEventListener('input', trackSourceEdits);
            pendingPos = null;
            pendingSourceRange = null;
        }
    }

    function insertIntoWysiwyg(markdowns) {
        // 顺序插入：多文件按选择顺序排布，段间以空行分隔（与旧
        // tokens.join('\n\n') 的落文形态一致）。insertContentAt 会把
        // markdown 字符串解析成文档节点（不能 insertText——那是字面文本），
        // 光标停在插入内容之后，正好作为下一段的锚点。
        let anchor = Math.max(0, Math.min(pendingPos ?? 0, adapter.editor.state.doc.content.size));
        markdowns.forEach((markdown, index) => {
            const payload = index === 0 ? markdown : `\n\n${markdown}`;
            adapter.editor.commands.insertContentAt(anchor, payload);
            anchor = adapter.editor.state.selection.from;
        });
        adapter.notifyEditorValueChanged(adapter.getValue());
        restoreEditorFocus();
    }

    function insertIntoSourceMode(markdowns, trackedOffset = null) {
        const payload = markdowns.join('\n\n');
        // 若用户上传期间切回了所见即所得模式，无缝插入当前编辑器选区，不丢已传文件。
        if (!adapter.sourceMode) {
            if (adapter.editor?.commands?.insertContentAt) {
                const pos = adapter.editor.state.selection?.from ?? 0;
                adapter.editor.commands.insertContentAt(pos, payload);
                adapter.notifyEditorValueChanged(adapter.getValue());
                restoreEditorFocus();
                return;
            }
        }
        const textarea = adapter.getSourceTextarea();
        if (!textarea) return;
        if (pendingSourceRange) {
            const replaced = replaceFileCommand(textarea.value, pendingSourceRange, payload);
            if (replaced) {
                textarea.value = replaced.value;
                textarea.setSelectionRange(replaced.selectionStart, replaced.selectionEnd);
                adapter.notifyEditorValueChanged(textarea.value);
                textarea.focus();
                return;
            }
        }
        const text = textarea.value;
        const pos = Math.max(0, Math.min(
            trackedOffset !== null ? trackedOffset : (textarea.selectionStart ?? text.length),
            text.length
        ));
        textarea.value = `${text.slice(0, pos)}${payload}${text.slice(pos)}`;
        const caret = pos + payload.length;
        textarea.setSelectionRange(caret, caret);
        adapter.notifyEditorValueChanged(textarea.value);
        textarea.focus();
    }

    /* ---------------- 源码模式：textarea Enter 拦截 ---------------- */

    function handleSourceKeydown(event) {
        if (!isFileCommandKeydown(event)) return false;
        const textarea = adapter.getSourceTextarea();
        if (!textarea || event.target !== textarea) return false;
        const commandRange = findFileCommandBeforeCursor(
            textarea.value,
            textarea.selectionStart,
            textarea.selectionEnd
        );
        if (!commandRange) return false;
        event.preventDefault();
        event.stopPropagation();
        pendingPos = null;
        openPicker({ sourceRange: commandRange });
        return true;
    }

    return {
        handleKeyDown,
        handleTransaction,
        handleSourceKeydown,
        // 斜杠菜单的 /file 入口（tiptap-slash-menu.js）：菜单已删掉命令文本，
        // 这里只挂起插入位置并打开选择器。取消上传时 restoreEditorFocus 把
        // 焦点还编辑器，pendingPos 由 openPicker 的 cancel 路径清空。
        openPickerAt(pos) {
            pendingPos = pos;
            openPicker();
        },
    };
}
