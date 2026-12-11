/*
 * Lazy Excalidraw host bridge for DumbPad canvases. Dynamically loads the
 * offline /vendor/excalidraw/entry.js bundle & entry.css only on first open,
 * isolating React/Excalidraw internals and exposing clean scene & WebP APIs.
 */

const EXCALIDRAW_ENTRY_URL = '/vendor/excalidraw/entry.js';
const EXCALIDRAW_CSS_URL = '/vendor/excalidraw/entry.css';

let vendorModulePromise = null;
let vendorCssPromise = null;

function ensureExcalidrawVendorCss() {
    if (vendorCssPromise) return vendorCssPromise;
    const existing = document.getElementById('excalidraw-vendor-css');
    if (existing) {
        vendorCssPromise = Promise.resolve(existing);
        return vendorCssPromise;
    }
    vendorCssPromise = new Promise((resolve) => {
        const link = document.createElement('link');
        link.id = 'excalidraw-vendor-css';
        link.rel = 'stylesheet';
        link.href = EXCALIDRAW_CSS_URL;
        link.onload = () => resolve(link);
        link.onerror = () => resolve(link);
        document.head.appendChild(link);
    });
    return vendorCssPromise;
}

async function loadExcalidrawVendor() {
    const cssReady = ensureExcalidrawVendorCss();
    if (!vendorModulePromise) {
        vendorModulePromise = import(EXCALIDRAW_ENTRY_URL).catch((err) => {
            vendorModulePromise = null;
            throw err;
        });
    }
    const [, vendor] = await Promise.all([cssReady, vendorModulePromise]);
    return vendor;
}

export function resolveCurrentTheme() {
    const docTheme = document.documentElement.getAttribute('data-theme');
    if (docTheme === 'dark') return 'dark';
    if (docTheme === 'light') return 'light';
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
}

export async function mountCanvasEditor(container, options = {}) {
    if (!container) throw new Error('mountCanvasEditor requires a container element');
    const vendor = await loadExcalidrawVendor();
    const {
        initialScene = null,
        theme = resolveCurrentTheme(),
        langCode = 'zh-CN',
        hostRootEl = null,
        onSceneChange = null,
        onReady = null,
        onTouchStateChange = null
    } = options;

    let latestElements = Array.isArray(initialScene?.elements) ? initialScene.elements : [];
    let latestAppState = initialScene?.appState && typeof initialScene.appState === 'object'
        ? initialScene.appState
        : { viewBackgroundColor: '#ffffff' };
    let latestFiles = initialScene?.files && typeof initialScene.files === 'object'
        ? initialScene.files
        : {};
    let handle = null;
    let isReady = false;

    const syncTouchAttributes = (snap) => {
        const target = hostRootEl || container;
        if (!target) return;
        const ei = handle?.getEditorInterface?.();
        const formFactor = ei?.formFactor || (window.innerWidth < 640 ? 'phone' : (window.matchMedia?.('(pointer: coarse)')?.matches ? 'tablet' : 'desktop'));
        target.dataset.touchUi = formFactor;
        if (snap) {
            target.dataset.touchStyleOpen = String(Boolean(snap.nativeStyleBarVisible));
        }
        onTouchStateChange?.({ formFactor, disclosure: snap || null });
    };

    const initialData = {
        elements: latestElements,
        appState: {
            viewBackgroundColor: theme === 'dark' ? '#121212' : '#ffffff',
            ...latestAppState
        },
        files: latestFiles,
        scrollToContent: latestElements.length > 0
    };

    handle = vendor.mountExcalidrawHost(container, {
        initialData,
        theme,
        langCode,
        onApiReady: (api) => {
            isReady = true;
            syncTouchAttributes(handle?.getTouchToolDisclosureState?.());
            onReady?.(api);
        },
        onTouchToolDisclosureChange: (snap) => {
            syncTouchAttributes(snap);
        },
        onSceneChange: (elements, appState, files) => {
            latestElements = Array.isArray(elements) ? elements : latestElements;
            latestAppState = appState || latestAppState;
            latestFiles = files || latestFiles;
            if (isReady && typeof onSceneChange === 'function') {
                onSceneChange({ elements: latestElements, appState: latestAppState, files: latestFiles });
            }
        }
    });

    // Observe theme changes on <html> so canvas follows DumbPad dark/light toggle live
    const themeObserver = new MutationObserver(() => {
        handle?.setTheme?.(resolveCurrentTheme());
    });
    themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme']
    });

    // Sync formFactor on viewport resize
    const onResize = () => syncTouchAttributes(handle?.getTouchToolDisclosureState?.());
    window.addEventListener('resize', onResize, { passive: true });

    return {
        getApi() {
            return handle?.getApi?.() || null;
        },
        getSanitizedScene() {
            const api = handle?.getApi?.();
            const elements = api ? api.getSceneElements() : latestElements;
            const appState = api ? api.getAppState() : latestAppState;
            const files = api ? api.getFiles() : latestFiles;
            if (typeof vendor.sanitizeSceneForSave === 'function') {
                return vendor.sanitizeSceneForSave(elements, appState, files);
            }
            return {
                type: 'excalidraw',
                version: 2,
                source: 'dumbpad-canvas',
                elements: (elements || []).filter(el => el && !el.isDeleted),
                appState: { viewBackgroundColor: appState?.viewBackgroundColor || '#ffffff' },
                files: files || {}
            };
        },
        updateScene(scene) {
            if (!scene || !handle) return;
            latestElements = Array.isArray(scene.elements) ? scene.elements : [];
            latestAppState = scene.appState || {};
            latestFiles = scene.files || {};
            const api = handle.getApi?.();
            if (api && latestFiles && Object.keys(latestFiles).length > 0 && typeof api.addFiles === 'function') {
                api.addFiles(Object.values(latestFiles));
            }
            handle.updateScene({
                elements: latestElements,
                appState: latestAppState
            });
        },
        async exportWebpBase64() {
            try {
                if (typeof handle?.exportSceneWebpBase64 === 'function') {
                    return await handle.exportSceneWebpBase64();
                }
            } catch (err) {
                console.warn('[canvas-host] exportSceneWebpBase64 failed:', err);
            }
            return null;
        },
        fitToContent() {
            return handle?.fitToContent?.();
        },
        isOutlineOpen() {
            return Boolean(handle?.isOutlineOpen?.());
        },
        toggleOutline() {
            if (!handle) return false;
            const next = !Boolean(handle.isOutlineOpen?.());
            handle.setOutlineOpen?.(next);
            return Boolean(handle.isOutlineOpen?.() ?? next);
        },
        setTheme(nextTheme) {
            handle?.setTheme?.(nextTheme);
        },
        unmount() {
            themeObserver.disconnect();
            window.removeEventListener('resize', onResize);
            const target = hostRootEl || container;
            if (target) {
                delete target.dataset.touchUi;
                delete target.dataset.touchStyleOpen;
            }
            handle?.unmount?.();
            handle = null;
        }
    };
}
