export const FILE_COMMAND = '/file';
export const ARTICLE_FILE_TITLE_PREFIX = 'dumbpad-file=1';
// 插入图片时的默认显示宽度（px）：与尺寸菜单的「小图」缩略卡档一致。
// 编辑态为小巧方卡 + 右上角快捷删除，阅读态自动稍放大为精致缩略卡，
// 连续多图自然横向并排；需要展开大图时点图即可进灯箱或从菜单切窄/中/宽/自适应。
export const COMPACT_ARTICLE_IMAGE_WIDTH = 140;
export const DEFAULT_ARTICLE_IMAGE_WIDTH = COMPACT_ARTICLE_IMAGE_WIDTH;

function clampOffset(value, offset) {
    return Math.max(0, Math.min(String(value || '').length, Number(offset) || 0));
}

function escapeMarkdownLabel(value) {
    return String(value || '文件').replace(/[\[\]\\]/g, '\\$&');
}

function safeTitlePart(value) {
    return encodeURIComponent(String(value || '').trim().slice(0, 120));
}

export function formatFileSize(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
    return `${(value / (1024 * 1024)).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function findFileCommandBeforeCursor(value, selectionStart, selectionEnd) {
    const text = String(value || '');
    const start = clampOffset(text, selectionStart);
    const end = clampOffset(text, selectionEnd);
    if (start !== end || start < FILE_COMMAND.length) return null;

    const commandStart = start - FILE_COMMAND.length;
    if (text.slice(commandStart, start) !== FILE_COMMAND) return null;
    const charAfterCommand = text[start] || '';
    if (/^[A-Za-z0-9_-]$/.test(charAfterCommand)) return null;
    return { start: commandStart, end: start };
}

export function findFileCommandInMarkdownBlock(block = {}, textBeforeCursor = '') {
    const blockType = String(block.type || '').toLowerCase();
    if (blockType === 'code' || blockType === 'codespan') return null;

    const visiblePrefix = String(textBeforeCursor || '');
    const localRange = findFileCommandBeforeCursor(visiblePrefix, visiblePrefix.length, visiblePrefix.length);
    if (!localRange) return null;

    const occurrenceIndex = visiblePrefix
        .slice(0, localRange.end)
        .split(FILE_COMMAND)
        .length - 2;
    if (occurrenceIndex < 0) return null;

    const raw = String(block.raw || '');
    let rawOffset = -1;
    let from = 0;
    for (let index = 0; index <= occurrenceIndex; index += 1) {
        rawOffset = raw.indexOf(FILE_COMMAND, from);
        if (rawOffset < 0) return null;
        from = rawOffset + FILE_COMMAND.length;
    }

    const blockStart = Number(block.start);
    const blockEnd = Number(block.end);
    if (!Number.isInteger(blockStart) || !Number.isInteger(blockEnd)) return null;
    const start = blockStart + rawOffset;
    const end = start + FILE_COMMAND.length;
    if (start < blockStart || end > blockEnd) return null;
    return { start, end };
}

export function replaceFileCommand(value, range, replacement = '') {
    const text = String(value || '');
    const start = clampOffset(text, range?.start);
    const end = clampOffset(text, range?.end);
    if (start > end || text.slice(start, end) !== FILE_COMMAND) return null;
    const inserted = String(replacement || '');
    const next = `${text.slice(0, start)}${inserted}${text.slice(end)}`;
    const caret = start + inserted.length;
    return { value: next, selectionStart: caret, selectionEnd: caret };
}

/**
 * 图片落文形态：`![名](previewUrl "dumbpad-width=360")`。默认「窄」档，
 * 插入/粘贴都不占满纸面；需要更大用图片尺寸菜单再调。`/file`、设置里的
 * 「插入」、粘贴/拖入图片三条入口共用它，保证形态唯一。
 */
export function buildArticleImageMarkdown(asset = {}) {
    const alt = String(asset?.name || '图片').replace(/[[\]\\]/g, '\\$&');
    return `![${alt}](${asset.previewUrl} "dumbpad-width=${DEFAULT_ARTICLE_IMAGE_WIDTH}")`;
}

export function buildArticleFileMarkdown(asset = {}) {
    const name = escapeMarkdownLabel(asset.name || '文件');
    const url = String(asset.downloadUrl || asset.originalUrl || '').trim();
    if (!url) return '';
    const size = Math.max(0, Number(asset.size) || 0);
    const type = safeTitlePart(asset.type || 'application/octet-stream');
    const title = `${ARTICLE_FILE_TITLE_PREFIX};size=${size};type=${type};name=${safeTitlePart(asset.name || '')}`;
    // label 不再带 📎 前缀：图标由 CSS（a.dumbpad-article-file::before 的主题图标）
    // 提供，label 只放「文件名 · 大小」这类真实信息（旧 label 的 📎 由
    // DumbPadArticleFileLink 的解析期归一化去掉）。
    return `[${name} · ${formatFileSize(size)}](${url} "${title}")`;
}

export const ARTICLE_VIDEO_TITLE_PREFIX = 'dumbpad-video=1';
export const ARTICLE_AUDIO_TITLE_PREFIX = 'dumbpad-audio=1';

/**
 * 嵌入媒体的 title 元数据（dumbpad-video=1 / dumbpad-audio=1 开头，参数风格与
 * dumbpad-file=1 完全一致）→ { kind, size, type, name }；非媒体 title 返回 null。
 */
export function parseMediaTitle(title = '') {
    const text = String(title || '');
    const kind = text.startsWith(ARTICLE_VIDEO_TITLE_PREFIX)
        ? 'video'
        : text.startsWith(ARTICLE_AUDIO_TITLE_PREFIX) ? 'audio' : null;
    if (!kind) return null;
    const read = (key) => {
        const match = text.match(new RegExp(`(?:^|;)${key}=([^;]*)`));
        if (!match) return '';
        try {
            return decodeURIComponent(match[1]);
        } catch {
            return match[1];
        }
    };
    return {
        kind,
        size: Math.max(0, Number(read('size')) || 0),
        type: read('type'),
        name: read('name'),
    };
}

/**
 * 视频/音频资产的落文形态：`![名 · 大小](original链接 "dumbpad-video=1;…")`。
 * 复用图片的「title 携带元数据」先例，src 指向 original 变体（服务端对媒体
 * 返回 inline + Range，供原生播放器引用与拖动进度）。
 */
export function buildArticleMediaMarkdown(asset = {}, kind = 'video') {
    const fallbackName = kind === 'audio' ? '音频' : '视频';
    const url = String(asset.originalUrl || asset.downloadUrl || '').trim();
    if (!url) return '';
    const size = Math.max(0, Number(asset.size) || 0);
    const type = safeTitlePart(asset.type || (kind === 'audio' ? 'audio/mpeg' : 'video/mp4'));
    const title = `${kind === 'audio' ? ARTICLE_AUDIO_TITLE_PREFIX : ARTICLE_VIDEO_TITLE_PREFIX};size=${size};type=${type};name=${safeTitlePart(asset.name || '')}`;
    return `![${escapeMarkdownLabel(asset.name || fallbackName)} · ${formatFileSize(size)}](${url} "${title}")`;
}
