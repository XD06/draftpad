/*
 * Framework-agnostic WAAPI list delete exit and undo restore animation engine.
 * Supports height/padding box collapse (<80 rows), pure-transform FLIP (>=80
 * rows or spaced cards), mid-exit interruption without flicker, and reduced motion.
 */

export const LIST_MOTION_TIMING = Object.freeze({
    CONTENT_OUT_MS: 170,
    BOX_OUT_MS: 230,
    BOX_OUT_DELAY_MS: 110,
    BOX_IN_MS: 250,
    CONTENT_IN_MS: 210,
    CONTENT_IN_DELAY_MS: 70,
    FLASH_MS: 900,
    FLASH_DELAY_MS: 140,
    STAGGER_STEP_MS: 40,
    STAGGER_CAP: 5,
    FLIP_ROW_THRESHOLD: 80
});

const EASE_IN = 'cubic-bezier(.5, 0, .75, .4)';
const EASE_OUT = 'cubic-bezier(.22, .9, .3, 1)';
const DEFAULT_ACCENT_WASH = 'rgba(46, 125, 87, .14)';

export function prefersReducedMotion() {
    try {
        return typeof window !== 'undefined'
            && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
        return false;
    }
}

export function batchDelay(index = 0) {
    const clamped = Math.min(Math.max(0, Number(index) || 0), LIST_MOTION_TIMING.STAGGER_CAP);
    return clamped * LIST_MOTION_TIMING.STAGGER_STEP_MS;
}

export function getAccentWashColor() {
    try {
        const value = getComputedStyle(document.documentElement).getPropertyValue('--accent-wash').trim();
        return value || DEFAULT_ACCENT_WASH;
    } catch {
        return DEFAULT_ACCENT_WASH;
    }
}

function measureBoxHeight(row, cs) {
    if (!row) return 0;
    if (cs?.boxSizing === 'border-box') {
        return row.offsetHeight || parseFloat(cs.height) || 0;
    }
    const parsed = parseFloat(cs?.height);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    return row.offsetHeight || 0;
}

function getVisibleSiblings(listContainer, rowSelector, excludeEl = null) {
    if (!listContainer) return [];
    const nodes = rowSelector
        ? Array.from(listContainer.querySelectorAll(rowSelector))
        : Array.from(listContainer.children);
    const viewportHeight = typeof window !== 'undefined' ? (window.innerHeight || 900) : 900;
    return nodes.filter(el => {
        if (!el || el === excludeEl) return false;
        const rect = el.getBoundingClientRect?.();
        if (!rect) return true;
        return rect.bottom >= -200 && rect.top <= viewportHeight + 240;
    });
}

function getFollowingVisibleSiblings(row, listContainer, rowSelector) {
    if (!row) return [];
    const parent = listContainer || row.parentElement;
    if (!parent) return [];
    const all = rowSelector
        ? Array.from(parent.querySelectorAll(rowSelector))
        : Array.from(parent.children);
    const idx = all.indexOf(row);
    if (idx < 0) return [];
    const viewportHeight = typeof window !== 'undefined' ? (window.innerHeight || 900) : 900;
    const following = [];
    for (let i = idx + 1; i < all.length; i += 1) {
        const el = all[i];
        const rect = el.getBoundingClientRect?.();
        if (!rect || (rect.bottom >= -200 && rect.top <= viewportHeight + 240)) {
            following.push(el);
        }
    }
    return following;
}

export function captureSiblingTops(listContainer, rowSelector = null, excludeEl = null) {
    const map = new Map();
    for (const el of getVisibleSiblings(listContainer, rowSelector, excludeEl)) {
        const rect = el.getBoundingClientRect?.();
        if (rect) map.set(el, rect.top);
    }
    return map;
}

export function isRowInViewport(row, scrollContainer = null) {
    if (!row || typeof row.getBoundingClientRect !== 'function') return true;
    const rect = row.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) return true;
    if (scrollContainer && typeof scrollContainer.getBoundingClientRect === 'function') {
        const cRect = scrollContainer.getBoundingClientRect();
        if (cRect.height > 0) {
            return rect.top >= cRect.top && rect.bottom <= cRect.bottom;
        }
    }
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 0) : 0;
    if (vh <= 0) return true;
    return rect.top >= 0 && rect.bottom <= vh;
}

export function scrollRowIntoViewIfNeeded(row, scrollContainer = null) {
    if (!row || typeof row.scrollIntoView !== 'function') return false;
    if (isRowInViewport(row, scrollContainer)) return false;
    try {
        row.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        return true;
    } catch {
        return false;
    }
}

function shouldUseFlip(row, listContainer, rowSelector, flipThreshold, explicitFlip) {
    if (typeof explicitFlip === 'boolean') return explicitFlip;
    const parent = listContainer || row?.parentElement;
    if (parent) {
        const count = rowSelector
            ? parent.querySelectorAll(rowSelector).length
            : parent.children.length;
        if (count >= flipThreshold) return true;
    }
    try {
        const cs = row ? getComputedStyle(row) : null;
        const marginBottom = parseFloat(cs?.marginBottom) || 0;
        const marginTop = parseFloat(cs?.marginTop) || 0;
        // Cards with large vertical margins (e.g. .thought-card 24px gap) avoid
        // animating margin AND avoid a post-removal snap by running pure-transform FLIP.
        if (marginBottom > 8 || marginTop > 8) return true;
    } catch {
        // Fallback to box collapse when computed styles are unavailable.
    }
    return false;
}

function clearRowExitInlineStyles(row) {
    if (!row) return;
    row.style.overflow = '';
    row.style.minHeight = '';
    row.style.position = '';
    row.style.top = '';
    row.style.left = '';
    row.style.width = '';
    row.style.pointerEvents = '';
    row.style.visibility = '';
    delete row.dataset.exiting;
}

function runFlipShift(siblings, oldTops, { duration, easing }) {
    const anims = [];
    for (const el of siblings) {
        const prevTop = oldTops.get(el);
        if (prevTop === undefined) continue;
        const nextRect = el.getBoundingClientRect?.();
        if (!nextRect) continue;
        const deltaY = prevTop - nextRect.top;
        if (Math.abs(deltaY) < 0.5) continue;
        if (typeof el.animate !== 'function') continue;
        const anim = el.animate(
            [
                { transform: `translate3d(0, ${deltaY.toFixed(2)}px, 0)` },
                { transform: 'translate3d(0, 0, 0)' }
            ],
            { duration, easing, fill: 'none' }
        );
        anims.push(anim);
    }
    return anims;
}

/**
 * Animates a row out on delete: content slides left 26px + fades (170ms),
 * then box collapses to 0 height/padding (or siblings FLIP up) over 230ms
 * starting at +110ms (~340ms total).
 */
export function animateOut(row, {
    delay = 0,
    listContainer = null,
    rowSelector = null,
    flipThreshold = LIST_MOTION_TIMING.FLIP_ROW_THRESHOLD,
    useFlip = null
} = {}) {
    if (!row || prefersReducedMotion() || typeof row.animate !== 'function') {
        return {
            mode: 'instant',
            finished: Promise.resolve({ cancelled: false }),
            cancel() {},
            captureVisualState() { return null; }
        };
    }

    const face = row.querySelector('[data-face]') || row;
    const flip = shouldUseFlip(row, listContainer, rowSelector, flipThreshold, useFlip);
    const parent = listContainer || row.parentElement;

    if (flip) {
        let cancelled = false;
        let flipTimer = null;
        let pulledOutOfFlow = false;
        const anims = [];
        let siblingAnims = [];
        let resolveFinished;
        const finished = new Promise(resolve => { resolveFinished = resolve; });

        row.dataset.exiting = 'true';
        const contentAnim = face.animate(
            [
                { transform: 'translate3d(0, 0, 0)', opacity: 1 },
                { transform: 'translate3d(-26px, 0, 0)', opacity: 0 }
            ],
            {
                duration: LIST_MOTION_TIMING.CONTENT_OUT_MS,
                delay,
                easing: EASE_IN,
                fill: 'both'
            }
        );
        anims.push(contentAnim);

        const finishAll = () => {
            if (cancelled) return;
            const all = [...anims, ...siblingAnims];
            Promise.all(all.map(a => a.finished.catch(() => {}))).then(() => {
                if (cancelled) return;
                all.forEach(a => { try { a.cancel(); } catch {} });
                clearRowExitInlineStyles(row);
                resolveFinished({ cancelled: false });
            });
        };

        flipTimer = setTimeout(() => {
            flipTimer = null;
            if (cancelled || !row.isConnected) return;
            const following = getFollowingVisibleSiblings(row, parent, rowSelector);
            const oldTops = new Map();
            following.forEach(el => {
                const r = el.getBoundingClientRect?.();
                if (r) oldTops.set(el, r.top);
            });
            const rowTop = row.offsetTop;
            const rowLeft = row.offsetLeft;
            const rowWidth = row.offsetWidth;
            pulledOutOfFlow = true;
            row.style.position = 'absolute';
            row.style.top = `${rowTop}px`;
            row.style.left = `${rowLeft}px`;
            row.style.width = `${rowWidth}px`;
            row.style.pointerEvents = 'none';
            siblingAnims = runFlipShift(following, oldTops, {
                duration: LIST_MOTION_TIMING.BOX_OUT_MS,
                easing: EASE_OUT
            });
            finishAll();
        }, delay + LIST_MOTION_TIMING.BOX_OUT_DELAY_MS);

        return {
            mode: 'flip',
            finished,
            captureVisualState() {
                try {
                    const fcs = getComputedStyle(face);
                    const siblingTops = captureSiblingTops(parent, rowSelector, row);
                    return {
                        mode: 'flip',
                        pulledOutOfFlow,
                        opacity: Number.isFinite(parseFloat(fcs.opacity)) ? parseFloat(fcs.opacity) : 0,
                        transform: fcs.transform && fcs.transform !== 'none' ? fcs.transform : 'translate3d(0, 0, 0)',
                        siblingTops
                    };
                } catch {
                    return null;
                }
            },
            cancel() {
                if (cancelled) return;
                cancelled = true;
                if (flipTimer !== null) {
                    clearTimeout(flipTimer);
                    flipTimer = null;
                }
                for (const a of [...anims, ...siblingAnims]) {
                    try { a.cancel(); } catch {}
                }
                clearRowExitInlineStyles(row);
                resolveFinished({ cancelled: true });
            }
        };
    }

    // Standard box-collapse mode (< 80 rows, zero/small margin)
    const cs = getComputedStyle(row);
    const h = measureBoxHeight(row, cs);
    const pt = cs.paddingTop;
    const pb = cs.paddingBottom;
    const bc = cs.borderBottomColor;

    row.style.overflow = 'hidden';
    row.style.minHeight = '0px';
    row.dataset.exiting = 'true';

    const content = face.animate(
        [
            { transform: 'translate3d(0, 0, 0)', opacity: 1 },
            { transform: 'translate3d(-26px, 0, 0)', opacity: 0 }
        ],
        {
            duration: LIST_MOTION_TIMING.CONTENT_OUT_MS,
            delay,
            easing: EASE_IN,
            fill: 'both'
        }
    );
    const box = row.animate(
        [
            { height: `${h}px`, paddingTop: pt, paddingBottom: pb, borderBottomColor: bc },
            { height: '0px', paddingTop: '0px', paddingBottom: '0px', borderBottomColor: 'transparent' }
        ],
        {
            duration: LIST_MOTION_TIMING.BOX_OUT_MS,
            delay: delay + LIST_MOTION_TIMING.BOX_OUT_DELAY_MS,
            easing: EASE_OUT,
            fill: 'both'
        }
    );
    const anims = [content, box];
    let cancelled = false;
    let resolveFinished;
    const finished = new Promise(resolve => { resolveFinished = resolve; });

    Promise.all(anims.map(a => a.finished.catch(() => {}))).then(() => {
        if (cancelled) return;
        anims.forEach(a => { try { a.cancel(); } catch {} });
        clearRowExitInlineStyles(row);
        resolveFinished({ cancelled: false });
    });

    return {
        mode: 'box',
        finished,
        captureVisualState() {
            try {
                const rcs = getComputedStyle(row);
                const fcs = getComputedStyle(face);
                return {
                    mode: 'box',
                    height: measureBoxHeight(row, rcs),
                    paddingTop: rcs.paddingTop,
                    paddingBottom: rcs.paddingBottom,
                    borderBottomColor: rcs.borderBottomColor,
                    opacity: Number.isFinite(parseFloat(fcs.opacity)) ? parseFloat(fcs.opacity) : 0,
                    transform: fcs.transform && fcs.transform !== 'none' ? fcs.transform : 'translate3d(0, 0, 0)'
                };
            } catch {
                return null;
            }
        },
        cancel() {
            if (cancelled) return;
            cancelled = true;
            anims.forEach(a => { try { a.cancel(); } catch {} });
            clearRowExitInlineStyles(row);
            resolveFinished({ cancelled: true });
        }
    };
}

/**
 * Animates a restored row back in at its original index:
 * - Fresh restore: box expands 0->natural (250ms), content settles -8px->0 (210ms @ +70ms),
 *   accent-wash flash (900ms @ +140ms).
 * - Mid-exit interruption (fromState provided): smoothly reverses directly from captured
 *   computed height/padding/opacity/transform with zero disappear/pop flicker.
 */
export function animateIn(row, {
    delay = 0,
    fromState = null,
    beforeSiblingTops = null,
    listContainer = null,
    rowSelector = null,
    scrollContainer = null,
    scrollIntoView = true,
    flipThreshold = LIST_MOTION_TIMING.FLIP_ROW_THRESHOLD,
    useFlip = null
} = {}) {
    if (!row || prefersReducedMotion() || typeof row.animate !== 'function') {
        if (row && scrollIntoView) scrollRowIntoViewIfNeeded(row, scrollContainer);
        return {
            finished: Promise.resolve({ cancelled: false }),
            cancel() {}
        };
    }

    if (scrollIntoView) {
        scrollRowIntoViewIfNeeded(row, scrollContainer);
    }

    const face = row.querySelector('[data-face]') || row;
    const parent = listContainer || row.parentElement;
    const anims = [];
    let cancelled = false;
    let resolveFinished;
    const finished = new Promise(resolve => { resolveFinished = resolve; });

    const useFlipIn = fromState?.mode === 'flip'
        || (!fromState && beforeSiblingTops && shouldUseFlip(row, parent, rowSelector, flipThreshold, useFlip));

    if (useFlipIn) {
        const prevTops = fromState?.siblingTops || beforeSiblingTops;
        if (prevTops && prevTops.size > 0) {
            const siblings = getVisibleSiblings(parent, rowSelector, row);
            anims.push(...runFlipShift(siblings, prevTops, {
                duration: LIST_MOTION_TIMING.BOX_IN_MS,
                easing: EASE_OUT
            }));
        }
        const startTransform = fromState?.transform || 'translate3d(0, -8px, 0)';
        const startOpacity = fromState && Number.isFinite(fromState.opacity) ? fromState.opacity : 0;
        const contentDelay = fromState ? delay : delay + LIST_MOTION_TIMING.CONTENT_IN_DELAY_MS;
        anims.push(face.animate(
            [
                { transform: startTransform, opacity: startOpacity },
                { transform: 'none', opacity: 1 }
            ],
            {
                duration: LIST_MOTION_TIMING.CONTENT_IN_MS,
                delay: contentDelay,
                easing: EASE_OUT,
                fill: 'both'
            }
        ));
        anims.push(row.animate(
            [
                { backgroundColor: getAccentWashColor() },
                { backgroundColor: 'transparent' }
            ],
            {
                duration: LIST_MOTION_TIMING.FLASH_MS,
                delay: delay + LIST_MOTION_TIMING.FLASH_DELAY_MS,
                easing: 'ease-out'
            }
        ));
    } else {
        const cs = getComputedStyle(row);
        const h = measureBoxHeight(row, cs);
        const pt = cs.paddingTop;
        const pb = cs.paddingBottom;
        const bc = cs.borderBottomColor;

        row.style.overflow = 'hidden';
        row.style.minHeight = '0px';

        const startHeight = fromState?.mode === 'box' ? `${fromState.height}px` : '0px';
        const startPt = fromState?.mode === 'box' ? fromState.paddingTop : '0px';
        const startPb = fromState?.mode === 'box' ? fromState.paddingBottom : '0px';
        const startBc = fromState?.mode === 'box' ? fromState.borderBottomColor : 'transparent';

        anims.push(row.animate(
            [
                { height: startHeight, paddingTop: startPt, paddingBottom: startPb, borderBottomColor: startBc },
                { height: `${h}px`, paddingTop: pt, paddingBottom: pb, borderBottomColor: bc }
            ],
            {
                duration: LIST_MOTION_TIMING.BOX_IN_MS,
                delay,
                easing: EASE_OUT,
                fill: 'both'
            }
        ));

        const startTransform = fromState?.mode === 'box' ? fromState.transform : 'translate3d(0, -8px, 0)';
        const startOpacity = fromState?.mode === 'box' && Number.isFinite(fromState.opacity) ? fromState.opacity : 0;
        const contentDelay = fromState?.mode === 'box' ? delay : delay + LIST_MOTION_TIMING.CONTENT_IN_DELAY_MS;

        anims.push(face.animate(
            [
                { transform: startTransform, opacity: startOpacity },
                { transform: 'none', opacity: 1 }
            ],
            {
                duration: LIST_MOTION_TIMING.CONTENT_IN_MS,
                delay: contentDelay,
                easing: EASE_OUT,
                fill: 'both'
            }
        ));

        anims.push(row.animate(
            [
                { backgroundColor: getAccentWashColor() },
                { backgroundColor: 'transparent' }
            ],
            {
                duration: LIST_MOTION_TIMING.FLASH_MS,
                delay: delay + LIST_MOTION_TIMING.FLASH_DELAY_MS,
                easing: 'ease-out'
            }
        ));
    }

    const cleanup = () => {
        anims.forEach(a => { try { a.cancel(); } catch {} });
        row.style.overflow = '';
        row.style.minHeight = '';
    };

    Promise.all(anims.map(a => a.finished.catch(() => {}))).then(() => {
        if (cancelled) return;
        cleanup();
        resolveFinished({ cancelled: false });
    });

    return {
        finished,
        cancel() {
            if (cancelled) return;
            cancelled = true;
            cleanup();
            resolveFinished({ cancelled: true });
        }
    };
}
