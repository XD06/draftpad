/**
 * Tiptap 旁路共维视觉装饰扩展（纯 ProseMirror Decoration，绝不修改 Markdown 文档、不进撤销栈、不触发保存）。
 * 支持批量（batch）与多段/富文本 Markdown 修改的精准全文定位（剥离 Markdown 标记对齐 ProseMirror 纯文本），
 * 覆盖所有改动小节的标题微胶囊、悬停透视高亮、细虚线+✦标记与侧车关键点底纹。
 */
import { Extension, PM } from './tiptap-runtime.js';
import { createAiBrandIconElement } from './ai-brand-icons.js';

const { Plugin, PluginKey } = PM.state;
const { Decoration, DecorationSet } = PM.view;

export const coauthorDecoPluginKey = new PluginKey('dumbpadCoauthorDecorations');

const MAX_MATCHES_PER_DOC = 200;
const MAX_RANGES_PER_OP = 28;

function formatRelativeChinese(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return '刚刚';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `${Math.floor(diffSec / 86400)} 天前`;
}

// Strip Markdown syntax from a single source line so it aligns 1-to-1 with ProseMirror rendered plain text.
export function markdownLineToPlainText(rawLine = '') {
    let text = String(rawLine || '').trim();
    if (!text) return '';
    // Skip fenced code delimiters and horizontal rules / table dividers
    if (/^```/.test(text) || /^[-*_]{3,}$/.test(text) || /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(text)) {
        return '';
    }
    // Strip leading blockquote / heading / list / task markers (possibly nested)
    let prev;
    do {
        prev = text;
        text = text
            .replace(/^>\s*/, '')
            .replace(/^#{1,6}\s+/, '')
            .replace(/^[-*+]\s+/, '')
            .replace(/^\d+[.)]\s+/, '')
            .replace(/^\[[ xX/\-]\]\s+/, '');
    } while (text !== prev);

    // Strip inline Markdown formatting while preserving visible text
    text = text
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*\n]+)\*\*/g, '$1')
        .replace(/__([^_\n]+)__/g, '$1')
        .replace(/~~([^~\n]+)~~/g, '$1')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
        .replace(/<\/?(?:mark|u|span|strong|em|b|i|s|del|sup|sub|code)(?:\s[^>]*)?>/gi, '')
        .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
        .trim();

    return text;
}

// Build a flat text projection of non-code textblocks with exact PM positions AND heading anchors.
function collectTextSegments(doc, headingIds = []) {
    const segments = [];
    const headings = [];
    let fullText = '';
    let headingIdx = 0;

    doc.descendants((node, pos) => {
        if (node.type.spec.code || node.type.name === 'codeBlock') {
            return false;
        }
        if (node.type.name === 'heading') {
            const slug = headingIds[headingIdx] || '';
            headingIdx += 1;
            headings.push({ pos, endPos: pos + node.nodeSize - 1, slug, text: node.textContent || '' });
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

    return { fullText, segments, headings };
}

function findEnclosingHeadingSlug(headings, pmPos) {
    if (!Array.isArray(headings) || headings.length === 0) return '';
    let activeSlug = '';
    for (const h of headings) {
        if (h.pos <= pmPos) {
            if (h.slug) activeSlug = h.slug;
        } else {
            break;
        }
    }
    return activeSlug;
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

function matchSingleNeedle(index, needle, minOffset = 0) {
    if (!needle || needle.length < 2) return null;
    let idx = index.fullText.indexOf(needle, minOffset);
    if (idx === -1 && minOffset > 0) {
        idx = index.fullText.indexOf(needle);
    }
    if (idx === -1) return null;
    const from = mapTextOffsetToPmPos(index.segments, idx, false);
    const to = mapTextOffsetToPmPos(index.segments, idx + needle.length, true);
    if (from !== null && to !== null && to > from) {
        return { from, to, nextOffset: idx + needle.length };
    }
    return null;
}

// Match EVERY changed line/paragraph in a (possibly multi-paragraph Markdown) snippet!
function findAllSnippetPmRanges(index, rawSnippet, { maxRanges = MAX_RANGES_PER_OP } = {}) {
    const snippet = String(rawSnippet || '').trim();
    if (!snippet || snippet.length < 2) return [];

    // Fast path: single-line exact match
    if (!snippet.includes('\n')) {
        const direct = matchSingleNeedle(index, snippet) || matchSingleNeedle(index, markdownLineToPlainText(snippet));
        return direct ? [{ from: direct.from, to: direct.to }] : [];
    }

    // Multi-line / rich-Markdown path: match every meaningful content line sequentially
    const lines = snippet.split('\n');
    const ranges = [];
    let searchCursor = 0;
    let inFence = false;

    for (const rawLine of lines) {
        if (ranges.length >= maxRanges) break;
        const trimmed = rawLine.trim();
        if (/^```/.test(trimmed)) {
            inFence = !inFence;
            continue;
        }
        if (inFence || !trimmed || /^#{1,6}\s+/.test(trimmed)) continue;

        const plain = markdownLineToPlainText(trimmed);
        if (!plain || plain.length < 3) continue;

        let hit = matchSingleNeedle(index, plain, searchCursor);
        // Fallback for table rows or partially altered lines: try longest clean phrase
        if (!hit && plain.includes('|')) {
            const cells = plain.split('|').map(c => c.trim()).filter(c => c.length >= 4);
            if (cells.length) {
                hit = matchSingleNeedle(index, cells[0], searchCursor);
            }
        }
        if (!hit && plain.length > 24) {
            // Try a clean inner slice (e.g. if leading/trailing punctuation differed after roundtrip)
            const headSlice = plain.slice(0, Math.min(36, plain.length)).trim();
            const tailSlice = plain.slice(Math.max(0, plain.length - 36)).trim();
            const headHit = matchSingleNeedle(index, headSlice, searchCursor);
            const tailHit = headHit ? matchSingleNeedle(index, tailSlice, headHit.nextOffset - headSlice.length) : null;
            if (headHit && tailHit && tailHit.to >= headHit.from && (tailHit.to - headHit.from) <= plain.length + 32) {
                hit = { from: headHit.from, to: tailHit.to, nextOffset: tailHit.nextOffset };
            } else if (headHit) {
                hit = headHit;
            }
        }
        if (hit) {
            ranges.push({ from: hit.from, to: hit.to });
            searchCursor = hit.nextOffset;
        }
    }

    return ranges;
}

function findSnippetPmRange(index, rawSnippet) {
    const list = findAllSnippetPmRanges(index, rawSnippet, { maxRanges: 1 });
    return list[0] || null;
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
    const headingSlugs = Array.isArray(cfg.headingIds) ? cfg.headingIds : [];

    if (style === 'off' && !focusedLedgerId && keypoints.length === 0) {
        return DecorationSet.empty;
    }

    const index = collectTextSegments(doc, headingSlugs);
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
    //    Supports BOTH single edits and multi-section `batch` edits (`entry.reverseEdits[]`)!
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

        const registerChipSlug = (slug) => {
            const clean = String(slug || '').trim();
            if (style === 'heading-chip' && clean && !headingChipBySlug.has(clean)) {
                headingChipBySlug.set(clean, { entry, isAi });
            }
        };

        if (Array.isArray(entry.sectionSlugs)) {
            entry.sectionSlugs.forEach(registerChipSlug);
        }
        registerChipSlug(entry.sectionSlug);

        const ops = Array.isArray(entry.reverseEdits) && entry.reverseEdits.length > 0
            ? entry.reverseEdits
            : (entry.reverseEdit ? [entry.reverseEdit] : []);

        for (const op of ops) {
            if (count >= MAX_MATCHES_PER_DOC) break;
            const targetSnippet = op?.target || '';
            const ranges = findAllSnippetPmRanges(index, targetSnippet);
            for (const range of ranges) {
                if (count >= MAX_MATCHES_PER_DOC) break;
                const inferredSlug = findEnclosingHeadingSlug(index.headings, range.from);
                const spanSlug = String(op?.sectionSlug || inferredSlug || entry.sectionSlug || '').trim();
                registerChipSlug(spanSlug);

                const classes = ['dumbpad-prov-span', isAi ? 'is-ai' : 'is-human'];
                if (isFocused) classes.push('is-ledger-focus');
                if (style === 'heading-chip' && xraySectionSlug && spanSlug === xraySectionSlug) {
                    classes.push('is-xray');
                }

                decorations.push(Decoration.inline(range.from, range.to, {
                    class: classes.join(' '),
                    'data-ledger-id': String(entry.entryId),
                    'data-prov-actor': isAi ? 'ai' : 'human',
                    ...(spanSlug ? { 'data-prov-section': spanSlug } : {}),
                    title: `${isAi ? '✦ AI' : '✎ 用户'} · ${entry.actorLabel || ''} · 点击查看或安全撤回`
                }));
                if (style === 'underline' && isAi) {
                    decorations.push(Decoration.widget(range.to, () => {
                        const star = document.createElement('span');
                        star.className = 'dumbpad-prov-end-star';
                        star.setAttribute('aria-hidden', 'true');
                        star.setAttribute('contenteditable', 'false');
                        star.textContent = '✦';
                        return star;
                    }, { side: 1, key: `star-${entry.entryId}-${range.to}` }));
                }
                count += 1;
            }
        }
    }

    // 3. Heading micro-capsule widgets (only in heading-chip mode; covers EVERY modified section!)
    if (style === 'heading-chip' && headingChipBySlug.size > 0) {
        for (const h of index.headings) {
            const slug = h.slug || '';
            const chipInfo = slug ? headingChipBySlug.get(slug) : null;
            if (!chipInfo) continue;

            const { entry, isAi } = chipInfo;
            decorations.push(Decoration.widget(h.endPos, () => {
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
                chip.title = '悬停透视本节所有 AI 改动 · 点击查看详情或安全撤回';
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
        }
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

export { findSnippetPmRange, findAllSnippetPmRanges, collectTextSegments };
