/**
 * Tiptap 旁路共维视觉装饰扩展（纯 ProseMirror Decoration，绝不修改 Markdown 文档、不进撤销栈、不触发保存）。
 * 支持两种用户可选的 AI/用户修改标记样式（underline 细虚线+✦ / heading-chip 标题微胶囊）与侧车关键点定位底纹，
 * 并通过轻量自定义事件将点击与悬停透视回传给 coauthor-manager.js。
 */
import { Extension, PM } from './tiptap-runtime.js';
import { createAiBrandIconElement } from './ai-brand-icons.js';

const { Plugin, PluginKey } = PM.state;
const { Decoration, DecorationSet } = PM.view;

export const coauthorDecoPluginKey = new PluginKey('dumbpadCoauthorDecorations');

const MAX_MATCHES_PER_DOC = 60;

function formatRelativeChinese(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
}

// Build a flat text projection of non-code textblocks with exact PM positions so
// multi-mark paragraphs match target snippets accurately without touching code blocks.
function collectTextSegments(doc) {
    const segments = [];
    let fullText = '';
    doc.descendants((node, pos) => {
        if (node.type.spec.code || node.type.name === 'codeBlock') {
            return false;
        }
        if (node.isText && node.text) {
            const start = fullText.length;
            fullText += node.text;
            segments.push({ start, end: fullText.length, pmFrom: pos, text: node.text });
            return false;
        }
        if (node.isTextblock && fullText.length > 0 && !fullText.endsWith('\n')) {
            fullText += '\n';
        }
        return true;
    });
    return { fullText, segments };
}

function mapTextOffsetToPmPos(segments, offset, isEnd = false) {
    for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        if (!isEnd && offset >= seg.start && offset < seg.end) {
            return seg.pmFrom + (offset - seg.start);
        }
        if (isEnd && offset > seg.start && offset <= seg.end) {
            return seg.pmFrom + (offset - seg.start);
        }
    }
    return null;
}

function findSnippetPmRange(index, rawSnippet) {
    const snippet = String(rawSnippet || '').trim();
    if (!snippet || snippet.length < 2) return null;

    // Try exact match first, then first non-empty line if snippet spans markdown headings/newlines
    const candidates = [snippet];
    if (snippet.includes('\n')) {
        const lines = snippet.split('\n').map(l => l.trim()).filter(l => l.length >= 4 && !l.startsWith('#'));
        if (lines.length > 0) candidates.push(lines[0]);
    }

    for (const needle of candidates) {
        const idx = index.fullText.indexOf(needle);
        if (idx === -1) continue;
        const from = mapTextOffsetToPmPos(index.segments, idx, false);
        const to = mapTextOffsetToPmPos(index.segments, idx + needle.length, true);
        if (from !== null && to !== null && to > from) {
            return { from, to };
        }
    }
    return null;
}

function buildCoauthorDecorationSet(doc, cfg) {
    if (!cfg || typeof cfg !== 'object') return DecorationSet.empty;
    const style = cfg.style || 'underline';
    const showHuman = Boolean(cfg.showHuman);
    const dismissed = cfg.dismissedSet instanceof Set ? cfg.dismissedSet : new Set();
    const focusedLedgerId = cfg.focusedLedgerId || '';
    const xraySectionSlug = cfg.xraySectionSlug || '';
    const ledgerEntries = Array.isArray(cfg.ledgerEntries) ? cfg.ledgerEntries : [];
    const keypoints = Array.isArray(cfg.keypoints) ? cfg.keypoints : [];

    if (style === 'off' && !focusedLedgerId && keypoints.length === 0) {
        return DecorationSet.empty;
    }

    const index = collectTextSegments(doc);
    const decorations = [];
    let count = 0;

    // 1. Keypoints subtle underline
    for (const kp of keypoints) {
        if (count >= MAX_MATCHES_PER_DOC) break;
        const snippet = kp?.located?.currentText || kp?.located?.text || kp?.quote || '';
        const range = findSnippetPmRange(index, snippet);
        if (!range) continue;
        decorations.push(Decoration.inline(range.from, range.to, {
            class: 'dumbpad-kp-span',
            'data-kp-id': String(kp.id || ''),
            title: `关键点：${kp.label || ''}`
        }));
        count += 1;
    }

    // 2. Provenance spans from active (un-reverted, un-dismissed) ledger entries
    const headingChipBySlug = new Map();
    for (const entry of ledgerEntries) {
        if (count >= MAX_MATCHES_PER_DOC) break;
        if (!entry || !entry.entryId || entry.revertedAt) continue;
        const isAi = String(entry.actor || '').startsWith('agent:');
        const isFocused = focusedLedgerId && entry.entryId === focusedLedgerId;
        const isDismissed = dismissed.has(entry.entryId);

        if (!isFocused) {
            if (style === 'off' || isDismissed) continue;
            if (!isAi && !showHuman) continue;
        }

        const slug = String(entry.sectionSlug || '').trim();
        if (style === 'heading-chip' && slug && !headingChipBySlug.has(slug)) {
            headingChipBySlug.set(slug, { entry, isAi });
        }

        const targetSnippet = entry.reverseEdit?.target || '';
        const range = findSnippetPmRange(index, targetSnippet);
        if (!range) continue;

        const classes = ['dumbpad-prov-span', isAi ? 'is-ai' : 'is-human'];
        if (isFocused) classes.push('is-ledger-focus');
        if (style === 'heading-chip' && xraySectionSlug && slug === xraySectionSlug) {
            classes.push('is-xray');
        }

        decorations.push(Decoration.inline(range.from, range.to, {
            class: classes.join(' '),
            'data-ledger-id': String(entry.entryId),
            'data-prov-actor': isAi ? 'ai' : 'human',
            ...(slug ? { 'data-prov-section': slug } : {}),
            title: `${isAi ? '✦ AI' : '✎ 用户'} · ${entry.actorLabel || ''} · 点击查看或安全撤回`
        }));
        count += 1;
    }

    // 3. Heading micro-capsule widgets (only in heading-chip mode)
    if (style === 'heading-chip' && headingChipBySlug.size > 0) {
        const headingSlugs = Array.isArray(cfg.headingIds) ? cfg.headingIds : [];
        let headingIdx = 0;
        doc.descendants((node, pos) => {
            if (node.type.name !== 'heading') {
                return !node.isTextblock && !node.isAtom && !node.type.spec.code;
            }
            const slug = headingSlugs[headingIdx] || '';
            headingIdx += 1;
            const chipInfo = slug ? headingChipBySlug.get(slug) : null;
            if (!chipInfo) return false;

            const { entry, isAi } = chipInfo;
            const endPos = pos + node.nodeSize - 1;
            decorations.push(Decoration.widget(endPos, () => {
                const chip = document.createElement('span');
                chip.className = `dumbpad-heading-prov-chip ${isAi ? 'is-ai' : 'is-human'}`;
                chip.setAttribute('contenteditable', 'false');
                chip.dataset.ledgerId = String(entry.entryId);
                chip.dataset.provSection = slug;
                const timeStr = formatRelativeChinese(entry.createdAt);
                const labelText = entry.actorLabel || (isAi ? 'AI' : '我');
                if (isAi) {
                    chip.appendChild(createAiBrandIconElement([entry.actorLabel, entry.actor], { size: 12, fallback: '✦' }));
                } else {
                    const pen = document.createElement('span');
                    pen.setAttribute('aria-hidden', 'true');
                    pen.textContent = '✎';
                    chip.appendChild(pen);
                }
                const textNode = document.createElement('span');
                textNode.textContent = `${labelText}${timeStr ? ` · ${timeStr}` : ''}`;
                chip.appendChild(textNode);
                chip.title = '悬停透视改动 · 点击查看详情或安全撤回';
                chip.addEventListener('mouseenter', () => {
                    window.dispatchEvent(new CustomEvent('dumbpad:coauthor-xray', { detail: { sectionSlug: slug } }));
                });
                chip.addEventListener('mouseleave', () => {
                    window.dispatchEvent(new CustomEvent('dumbpad:coauthor-xray', { detail: { sectionSlug: '' } }));
                });
                chip.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    window.dispatchEvent(new CustomEvent('dumbpad:coauthor-mark-click', {
                        detail: { ledgerId: entry.entryId, rect: chip.getBoundingClientRect() }
                    }));
                });
                return chip;
            }, { side: 1, key: `chip-${slug}-${entry.entryId}` }));
            return false;
        });
    }

    return decorations.length ? DecorationSet.create(doc, decorations) : DecorationSet.empty;
}

export const CoauthorDecorations = Extension.create({
    name: 'coauthorDecorations',

    addProseMirrorPlugins() {
        return [
            new Plugin({
                key: coauthorDecoPluginKey,
                state: {
                    init: () => ({ cfg: null, map: DecorationSet.empty }),
                    apply: (tr, value) => {
                        const meta = tr.getMeta(coauthorDecoPluginKey);
                        if (meta === undefined && !tr.docChanged) return value;
                        const nextCfg = meta !== undefined ? meta : value.cfg;
                        if (!nextCfg) return { cfg: null, map: DecorationSet.empty };
                        return {
                            cfg: nextCfg,
                            map: buildCoauthorDecorationSet(tr.doc, nextCfg)
                        };
                    }
                },
                props: {
                    decorations(state) {
                        return coauthorDecoPluginKey.getState(state)?.map || DecorationSet.empty;
                    },
                    handleClick(_view, _pos, event) {
                        const target = event?.target?.closest?.('.dumbpad-prov-span[data-ledger-id]');
                        if (!target) return false;
                        const ledgerId = target.getAttribute('data-ledger-id');
                        if (!ledgerId) return false;
                        window.dispatchEvent(new CustomEvent('dumbpad:coauthor-mark-click', {
                            detail: { ledgerId, rect: target.getBoundingClientRect() }
                        }));
                        return false;
                    }
                }
            })
        ];
    }
});

export { findSnippetPmRange, collectTextSegments };
