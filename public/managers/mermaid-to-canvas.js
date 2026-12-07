/*
 * Lazy one-way Mermaid-to-Excalidraw converter for DumbPad articles.
 * Dynamically imports the self-hosted /vendor/excalidraw/mermaid-bridge.js and
 * entry.js bundles on demand, producing an editable Excalidraw scene + WebP preview.
 */

const MERMAID_BRIDGE_URL = '/vendor/excalidraw/mermaid-bridge.js';
const EXCALIDRAW_ENTRY_URL = '/vendor/excalidraw/entry.js';

let mermaidBridgePromise = null;
let excalidrawEntryPromise = null;

function loadMermaidBridge() {
    if (!mermaidBridgePromise) {
        mermaidBridgePromise = import(MERMAID_BRIDGE_URL).catch((err) => {
            mermaidBridgePromise = null;
            throw err;
        });
    }
    return mermaidBridgePromise;
}

function loadExcalidrawEntry() {
    if (!excalidrawEntryPromise) {
        excalidrawEntryPromise = import(EXCALIDRAW_ENTRY_URL).catch((err) => {
            excalidrawEntryPromise = null;
            throw err;
        });
    }
    return excalidrawEntryPromise;
}

/**
 * Infer a DumbPad canvas kind and a concise default title from Mermaid source.
 */
export function inferMermaidCanvasMeta(source, fallbackArticleName = '') {
    const raw = String(source || '').trim();
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    let explicitTitle = '';
    for (const line of lines.slice(0, 6)) {
        const titleMatch = line.match(/^title\s*[:：]?\s*(.+)$/i)
            || line.match(/^%%\s*title\s*[:：]\s*(.+)$/i);
        if (titleMatch && titleMatch[1].trim()) {
            explicitTitle = titleMatch[1].trim().slice(0, 60);
            break;
        }
    }

    const headerLine = lines.find(line => !line.startsWith('%%')) || '';
    let kind = 'freeform';
    let defaultLabel = 'Mermaid 画布';
    if (/^(?:flowchart|graph)\b/i.test(headerLine)) {
        kind = 'flowchart';
        defaultLabel = '流程图';
    } else if (/^mindmap\b/i.test(headerLine)) {
        kind = 'mindmap';
        defaultLabel = '思维导图';
    } else if (/^(?:sequenceDiagram|classDiagram|stateDiagram|erDiagram|C4Context|C4Container|architecture-beta)\b/i.test(headerLine)) {
        kind = 'architecture';
        defaultLabel = '架构图';
    }

    const articlePrefix = String(fallbackArticleName || '').trim().slice(0, 28);
    const suggestedName = explicitTitle
        || (articlePrefix ? `${articlePrefix} · ${defaultLabel}` : defaultLabel);

    return { kind, suggestedName };
}

/**
 * Convert Mermaid diagram text into a DumbPad Canvas creation payload
 * ({ name, type, scene, previewWebpBase64 }).
 */
export async function convertMermaidToCanvasPayload(mermaidSource, options = {}) {
    const source = String(mermaidSource || '').trim();
    if (!source) {
        throw new Error('Mermaid 图表内容为空，无法转换');
    }

    const [{ parseMermaidToExcalidraw }, entry] = await Promise.all([
        loadMermaidBridge(),
        loadExcalidrawEntry()
    ]);

    if (typeof parseMermaidToExcalidraw !== 'function') {
        throw new Error('Mermaid 转换器未就绪');
    }
    if (typeof entry?.convertToExcalidrawElements !== 'function') {
        throw new Error('Excalidraw 转换器未就绪');
    }

    const parsed = await parseMermaidToExcalidraw(source, {
        themeVariables: { fontSize: '16px' }
    });
    const skeletonElements = Array.isArray(parsed?.elements) ? parsed.elements : [];
    if (skeletonElements.length === 0) {
        throw new Error('未能从 Mermaid 图表中解析出可编辑元素');
    }

    const elements = entry.convertToExcalidrawElements(skeletonElements, {
        regenerateIds: false
    });
    const files = parsed?.files && typeof parsed.files === 'object' ? parsed.files : {};
    const presetAppState = typeof entry.getPresetAppState === 'function'
        ? entry.getPresetAppState('standard')
        : {};
    const appState = {
        viewBackgroundColor: '#ffffff',
        ...presetAppState
    };

    const scene = {
        type: 'excalidraw',
        version: 2,
        source: 'dumbpad-canvas',
        elements,
        appState,
        files
    };

    let previewWebpBase64 = '';
    if (typeof entry.exportSceneDataWebpBase64 === 'function') {
        try {
            previewWebpBase64 = await entry.exportSceneDataWebpBase64({ elements, appState, files });
        } catch (err) {
            console.warn('[mermaid-to-canvas] initial WebP preview export skipped:', err);
        }
    }

    const { kind, suggestedName } = inferMermaidCanvasMeta(source, options.articleName);
    return {
        name: String(options.name || suggestedName).trim() || suggestedName,
        type: kind,
        scene,
        ...(previewWebpBase64 ? { previewWebpBase64 } : {})
    };
}
