/*
 * Finger-tracking swipe-to-dismiss gestures for mobile left/right drawers.
 * Translates the drawer 1:1 with touch input, interpolates scrim opacity live,
 * and commits or snaps back using velocity-aware thresholds without fighting scroll.
 */

const SLOP_PX = 8;
const DISMISS_DISTANCE_RATIO = 0.30;
const DISMISS_VELOCITY_PX_PER_MS = 0.35;
const RUBBER_BAND_MAX_PX = 24;

export function computeDrawerDragState({ dx = 0, width = 320, side = 'left', velocityX = 0 } = {}) {
    const safeWidth = Math.max(120, Number(width) || 320);
    const isLeft = side === 'left';
    // Positive dismissDelta means moving in the dismiss direction
    const dismissDelta = isLeft ? -dx : dx;
    const dismissVelocity = isLeft ? -velocityX : velocityX;

    let offsetPx = 0;
    let progress = 0;
    if (dismissDelta >= 0) {
        const clamped = Math.min(safeWidth + 28, dismissDelta);
        offsetPx = isLeft ? -clamped : clamped;
        progress = Math.max(0, Math.min(1, clamped / safeWidth));
    } else {
        // Gentle iOS rubber-band resistance when pulling past the resting edge
        const pull = Math.abs(dismissDelta);
        const damped = Math.min(RUBBER_BAND_MAX_PX, Math.sqrt(pull) * 2.2);
        offsetPx = isLeft ? damped : -damped;
        progress = 0;
    }

    const shouldClose = progress >= DISMISS_DISTANCE_RATIO
        || (dismissDelta > 20 && dismissVelocity >= DISMISS_VELOCITY_PX_PER_MS);

    return {
        offsetPx,
        progress,
        scrimOpacity: Number((1 - progress).toFixed(3)),
        shouldClose
    };
}

function isCenteredMobileSheet(drawer) {
    if (typeof document === 'undefined') return true;
    return !document.body.classList.contains('desktop-workbench-drawer');
}

export function attachMobileDrawerGestures({
    drawer,
    overlay,
    side = 'left',
    onClose
} = {}) {
    if (!drawer || drawer.dataset.drawerGestureBound === 'true') return () => {};
    drawer.dataset.drawerGestureBound = 'true';

    let tracking = false;
    let axisLocked = null; // 'x' | 'y' | null
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastTime = 0;
    let velocityX = 0;
    let drawerWidth = 320;
    let rafId = null;
    let pendingState = null;

    const applyFrame = () => {
        rafId = null;
        if (!pendingState) return;
        const { offsetPx, scrimOpacity } = pendingState;
        const yTransform = isCenteredMobileSheet(drawer) ? '-50%' : '0px';
        drawer.style.setProperty('transform', `translate3d(${offsetPx.toFixed(1)}px, ${yTransform}, 0)`, 'important');
        if (overlay) {
            overlay.style.opacity = String(scrimOpacity);
        }
    };

    const scheduleFrame = (state) => {
        pendingState = state;
        if (rafId !== null) return;
        if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(applyFrame);
        } else {
            applyFrame();
        }
    };

    const clearInlineDragStyles = () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
        }
        rafId = null;
        pendingState = null;
        delete drawer.dataset.drawerDragging;
        drawer.style.removeProperty('transform');
        if (overlay) {
            delete overlay.dataset.dragging;
            overlay.style.removeProperty('opacity');
        }
    };

    const onTouchStart = (event) => {
        if (!drawer.classList.contains('visible')) return;
        if ((window.innerWidth || 0) > 980) return;
        if (!event.touches || event.touches.length !== 1) return;
        const touch = event.touches[0];
        tracking = true;
        axisLocked = null;
        startX = touch.clientX;
        startY = touch.clientY;
        lastX = touch.clientX;
        lastTime = performance.now();
        velocityX = 0;
        drawerWidth = drawer.getBoundingClientRect?.().width || 320;
    };

    const onTouchMove = (event) => {
        if (!tracking || !event.touches || event.touches.length !== 1) return;
        const touch = event.touches[0];
        const dx = touch.clientX - startX;
        const dy = touch.clientY - startY;

        if (!axisLocked) {
            if (Math.hypot(dx, dy) < SLOP_PX) return;
            if (Math.abs(dx) > Math.abs(dy) * 1.15) {
                axisLocked = 'x';
                drawer.dataset.drawerDragging = 'true';
                if (overlay) overlay.dataset.dragging = 'true';
            } else {
                axisLocked = 'y';
                tracking = false;
                return;
            }
        }

        if (axisLocked !== 'x') return;
        if (event.cancelable) event.preventDefault();

        const now = performance.now();
        const dt = Math.max(1, now - lastTime);
        const instantVelocity = (touch.clientX - lastX) / dt;
        velocityX = velocityX * 0.4 + instantVelocity * 0.6;
        lastX = touch.clientX;
        lastTime = now;

        const state = computeDrawerDragState({ dx, width: drawerWidth, side, velocityX });
        scheduleFrame(state);
    };

    const finishDrag = (cancelled = false) => {
        if (!tracking) return;
        const wasDraggingX = axisLocked === 'x';
        const dx = lastX - startX;
        tracking = false;
        axisLocked = null;

        if (!wasDraggingX) return;
        const finalState = computeDrawerDragState({ dx, width: drawerWidth, side, velocityX });
        clearInlineDragStyles();

        if (!cancelled && finalState.shouldClose && typeof onClose === 'function') {
            // Flush cleared inline transition/transform at the current dragged offset so the
            // CSS close transition glides smoothly from where the finger left off.
            void drawer.offsetWidth;
            onClose();
        }
    };

    const onTouchEnd = () => finishDrag(false);
    const onTouchCancel = () => finishDrag(true);

    drawer.addEventListener('touchstart', onTouchStart, { passive: true });
    drawer.addEventListener('touchmove', onTouchMove, { passive: false });
    drawer.addEventListener('touchend', onTouchEnd, { passive: true });
    drawer.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
        clearInlineDragStyles();
        drawer.removeEventListener('touchstart', onTouchStart);
        drawer.removeEventListener('touchmove', onTouchMove);
        drawer.removeEventListener('touchend', onTouchEnd);
        drawer.removeEventListener('touchcancel', onTouchCancel);
        delete drawer.dataset.drawerGestureBound;
    };
}
