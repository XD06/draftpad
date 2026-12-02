/**
 * Ensures EXCALIDRAW_ASSET_PATH resolves to DumbPad's local vendor directory
 * before @excalidraw/excalidraw initializes its font registry on module load.
 * Must remain the first import inside scripts/excalidraw/entry.jsx.
 */
if (typeof globalThis.EXCALIDRAW_ASSET_PATH !== 'string' || !globalThis.EXCALIDRAW_ASSET_PATH) {
  globalThis.EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/';
}
