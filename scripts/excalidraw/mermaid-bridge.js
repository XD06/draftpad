/*
 * Lazy offline Mermaid-to-Excalidraw bridge bundled to /vendor/excalidraw/mermaid-bridge.js.
 * Exposes parseMermaidToExcalidraw from @excalidraw/mermaid-to-excalidraw with zero
 * runtime CDN calls and zero impact on main app or Excalidraw entry.js boot bundles.
 */
export { parseMermaidToExcalidraw } from '@excalidraw/mermaid-to-excalidraw';
