/*
 * Canvas scene sanitization, starter templates, semantic topology projection,
 * and placeholder preview SVG generation for DumbPad Excalidraw canvases.
 */

const crypto = require('crypto');

const MAX_CANVAS_SCENE_BYTES = 4 * 1024 * 1024;
const MAX_CANVAS_FILE_BYTES = 512 * 1024;
const MAX_CANVAS_PREVIEW_BYTES = 512 * 1024;

const TRANSIENT_APP_STATE_KEYS = new Set([
    'collaborators',
    'cursorButton',
    'draggingElement',
    'editingElement',
    'editingGroupId',
    'editingLinearElement',
    'editingTextElement',
    'multiElement',
    'newElement',
    'openDialog',
    'openMenu',
    'openPopup',
    'openSidebar',
    'pasteDialog',
    'pendingImageElementId',
    'resizingElement',
    'selectedElementIds',
    'selectedGroupIds',
    'selectedLinearElement',
    'selectionElement',
    'showHyperlinkPopup',
    'startBoundElement',
    'suggestedBindings',
    'toast',
    'userToFollow'
]);

const ALLOWED_CANVAS_KINDS = new Set(['freeform', 'flowchart', 'mindmap', 'architecture', 'wireframe']);
const ALLOWED_CANVAS_STATUSES = new Set(['inbox', 'active', 'archived']);

function normalizeCanvasKind(value, fallback = 'freeform') {
    const clean = String(value || '').trim().toLowerCase();
    return ALLOWED_CANVAS_KINDS.has(clean) ? clean : fallback;
}

function normalizeCanvasStatus(value, fallback = 'active') {
    const clean = String(value || '').trim().toLowerCase();
    return ALLOWED_CANVAS_STATUSES.has(clean) ? clean : fallback;
}

function normalizeStringList(list, { maxItems = 24, maxLength = 48 } = {}) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of list) {
        const clean = String(raw || '').trim().slice(0, maxLength);
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
        if (out.length >= maxItems) break;
    }
    return out;
}

function createCanvasId() {
    const stamp = Date.now().toString(36);
    const rand = crypto.randomBytes(4).toString('hex');
    return `cv_${stamp}_${rand}`;
}

function sanitizeAppState(rawAppState) {
    const source = rawAppState && typeof rawAppState === 'object' && !Array.isArray(rawAppState)
        ? rawAppState
        : {};
    const cleaned = {};
    for (const [key, value] of Object.entries(source)) {
        if (TRANSIENT_APP_STATE_KEYS.has(key)) continue;
        if (value === undefined || typeof value === 'function') continue;
        cleaned[key] = value;
    }
    if (!cleaned.viewBackgroundColor || typeof cleaned.viewBackgroundColor !== 'string') {
        cleaned.viewBackgroundColor = '#ffffff';
    }
    return cleaned;
}

function sanitizeSceneFiles(rawFiles, { allowOversizedExistingFileIds = new Set() } = {}) {
    if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
        return {};
    }
    const allowedSet = allowOversizedExistingFileIds instanceof Set
        ? allowOversizedExistingFileIds
        : new Set(Array.isArray(allowOversizedExistingFileIds) ? allowOversizedExistingFileIds : []);
    const out = {};
    for (const [fileId, entry] of Object.entries(rawFiles)) {
        if (!fileId || !entry || typeof entry !== 'object') continue;
        const dataURL = typeof entry.dataURL === 'string' ? entry.dataURL : '';
        if (dataURL && !allowedSet.has(fileId)) {
            const bytes = Buffer.byteLength(dataURL, 'utf8');
            if (bytes > MAX_CANVAS_FILE_BYTES) {
                const err = new Error(`Canvas embedded file "${fileId}" exceeds ${Math.round(MAX_CANVAS_FILE_BYTES / 1024)}KB limit`);
                err.code = 'CANVAS_FILE_TOO_LARGE';
                err.statusCode = 413;
                throw err;
            }
        }
        out[fileId] = entry;
    }
    return out;
}

function sanitizeCanvasScene(rawScene, options = {}) {
    if (!rawScene || typeof rawScene !== 'object' || Array.isArray(rawScene)) {
        const err = new Error('Canvas scene must be a JSON object');
        err.code = 'INVALID_CANVAS_SCENE';
        err.statusCode = 400;
        throw err;
    }

    if (rawScene.type !== undefined && rawScene.type !== 'excalidraw') {
        const err = new Error('Canvas scene type must be "excalidraw"');
        err.code = 'INVALID_CANVAS_SCENE';
        err.statusCode = 400;
        throw err;
    }

    if (rawScene.elements !== undefined && !Array.isArray(rawScene.elements)) {
        const err = new Error('Canvas scene elements must be an array');
        err.code = 'INVALID_CANVAS_SCENE';
        err.statusCode = 400;
        throw err;
    }

    const elements = Array.isArray(rawScene.elements)
        ? rawScene.elements.filter(item => item && typeof item === 'object' && !Array.isArray(item))
        : [];
    const appState = sanitizeAppState(rawScene.appState);
    const files = sanitizeSceneFiles(rawScene.files, options);

    const normalized = {
        type: 'excalidraw',
        version: Number.isInteger(rawScene.version) && rawScene.version > 0 ? rawScene.version : 2,
        source: typeof rawScene.source === 'string' && rawScene.source.trim()
            ? rawScene.source.trim().slice(0, 120)
            : 'dumbpad-canvas',
        elements,
        appState,
        files
    };

    const byteLength = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
    if (byteLength > MAX_CANVAS_SCENE_BYTES) {
        const err = new Error(`Canvas scene exceeds ${Math.round(MAX_CANVAS_SCENE_BYTES / (1024 * 1024))}MB limit`);
        err.code = 'CANVAS_SCENE_TOO_LARGE';
        err.statusCode = 413;
        throw err;
    }

    return { scene: normalized, byteLength };
}

function makeBaseElement(overrides = {}) {
    const now = Date.now();
    return {
        id: overrides.id || crypto.randomBytes(8).toString('hex'),
        type: 'rectangle',
        x: 0,
        y: 0,
        width: 180,
        height: 76,
        angle: 0,
        strokeColor: '#1e1e1e',
        backgroundColor: '#ffffff',
        fillStyle: 'solid',
        strokeWidth: 2,
        strokeStyle: 'solid',
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: { type: 3 },
        seed: Math.floor(Math.random() * 1e9),
        version: 1,
        versionNonce: Math.floor(Math.random() * 1e9),
        isDeleted: false,
        boundElements: null,
        updated: now,
        link: null,
        locked: false,
        ...overrides
    };
}

function makeLabeledBox({ id, textId, x, y, width, height, text, backgroundColor = '#f8f9fa', strokeColor = '#1e1e1e', type = 'rectangle', customData = null }) {
    const box = makeBaseElement({
        id,
        type,
        x,
        y,
        width,
        height,
        backgroundColor,
        strokeColor,
        boundElements: [{ id: textId, type: 'text' }],
        ...(customData ? { customData } : {})
    });
    const label = makeBaseElement({
        id: textId,
        type: 'text',
        x: x + 16,
        y: y + Math.round((height - 24) / 2),
        width: Math.max(40, width - 32),
        height: 24,
        backgroundColor: 'transparent',
        strokeColor,
        roundness: null,
        text,
        originalText: text,
        fontSize: 18,
        fontFamily: 1,
        textAlign: 'center',
        verticalAlign: 'middle',
        baseline: 18,
        lineHeight: 1.25,
        containerId: id,
        autoResize: true
    });
    return [box, label];
}

function makeArrow({ id, from, to }) {
    const startX = from.x + from.width;
    const startY = from.y + from.height / 2;
    const endX = to.x;
    const endY = to.y + to.height / 2;
    const dx = endX - startX;
    const dy = endY - startY;
    return makeBaseElement({
        id,
        type: 'arrow',
        x: startX,
        y: startY,
        width: Math.abs(dx),
        height: Math.abs(dy),
        backgroundColor: 'transparent',
        strokeColor: '#495057',
        roundness: { type: 2 },
        points: [[0, 0], [dx, dy]],
        lastCommittedPoint: null,
        startBinding: { elementId: from.id, focus: 0, gap: 6 },
        endBinding: { elementId: to.id, focus: 0, gap: 6 },
        startArrowhead: null,
        endArrowhead: 'arrow'
    });
}

function buildStarterCanvasScene(template = 'blank', name = '未命名画布') {
    const cleanTemplate = String(template || 'blank').trim().toLowerCase();
    const rootTitle = String(name || '未命名画布').trim().slice(0, 40) || '未命名画布';

    if (cleanTemplate === 'flowchart') {
        const [startBox, startText] = makeLabeledBox({
            id: 'flow_start',
            textId: 'flow_start_text',
            x: 120,
            y: 180,
            width: 170,
            height: 72,
            text: '开始',
            backgroundColor: '#e7f5ff',
            strokeColor: '#1971c2'
        });
        const [stepBox, stepText] = makeLabeledBox({
            id: 'flow_step',
            textId: 'flow_step_text',
            x: 370,
            y: 180,
            width: 190,
            height: 72,
            text: '核心步骤',
            backgroundColor: '#f3f0ff',
            strokeColor: '#6741d9'
        });
        const [endBox, endText] = makeLabeledBox({
            id: 'flow_end',
            textId: 'flow_end_text',
            x: 640,
            y: 180,
            width: 170,
            height: 72,
            text: '结果输出',
            backgroundColor: '#ebfbee',
            strokeColor: '#2f9e44'
        });
        const arrow1 = makeArrow({ id: 'flow_arrow_1', from: startBox, to: stepBox });
        const arrow2 = makeArrow({ id: 'flow_arrow_2', from: stepBox, to: endBox });
        startBox.boundElements.push({ id: arrow1.id, type: 'arrow' });
        stepBox.boundElements.push({ id: arrow1.id, type: 'arrow' }, { id: arrow2.id, type: 'arrow' });
        endBox.boundElements.push({ id: arrow2.id, type: 'arrow' });

        return {
            type: 'excalidraw',
            version: 2,
            source: 'dumbpad-canvas',
            elements: [startBox, startText, stepBox, stepText, endBox, endText, arrow1, arrow2],
            appState: { viewBackgroundColor: '#ffffff' },
            files: {}
        };
    }

    if (cleanTemplate === 'mindmap') {
        const [rootBox, rootText] = makeLabeledBox({
            id: 'mm_root',
            textId: 'mm_root_text',
            x: 160,
            y: 220,
            width: 200,
            height: 76,
            text: rootTitle,
            backgroundColor: '#edf2ff',
            strokeColor: '#3b5bdb',
            customData: { mindmap: { role: 'root', depth: 0 } }
        });
        const [branchA, branchAText] = makeLabeledBox({
            id: 'mm_branch_1',
            textId: 'mm_branch_1_text',
            x: 450,
            y: 130,
            width: 176,
            height: 64,
            text: '主题一',
            backgroundColor: '#e6fcf5',
            strokeColor: '#099268',
            customData: { mindmap: { role: 'branch', parentId: 'mm_root', depth: 1, side: 'right' } }
        });
        const [branchB, branchBText] = makeLabeledBox({
            id: 'mm_branch_2',
            textId: 'mm_branch_2_text',
            x: 450,
            y: 310,
            width: 176,
            height: 64,
            text: '主题二',
            backgroundColor: '#fff4e6',
            strokeColor: '#d9480f',
            customData: { mindmap: { role: 'branch', parentId: 'mm_root', depth: 1, side: 'right' } }
        });
        const edgeA = makeArrow({ id: 'mm_edge_1', from: rootBox, to: branchA });
        const edgeB = makeArrow({ id: 'mm_edge_2', from: rootBox, to: branchB });
        rootBox.boundElements.push({ id: edgeA.id, type: 'arrow' }, { id: edgeB.id, type: 'arrow' });
        branchA.boundElements.push({ id: edgeA.id, type: 'arrow' });
        branchB.boundElements.push({ id: edgeB.id, type: 'arrow' });

        return {
            type: 'excalidraw',
            version: 2,
            source: 'dumbpad-canvas',
            elements: [rootBox, rootText, branchA, branchAText, branchB, branchBText, edgeA, edgeB],
            appState: { viewBackgroundColor: '#ffffff' },
            files: {}
        };
    }

    return {
        type: 'excalidraw',
        version: 2,
        source: 'dumbpad-canvas',
        elements: [],
        appState: { viewBackgroundColor: '#ffffff' },
        files: {}
    };
}

function projectCanvasToTopology(scene) {
    const rawElements = Array.isArray(scene?.elements) ? scene.elements : [];
    const active = rawElements.filter(el => el && typeof el === 'object' && !el.isDeleted);

    const boundTextByContainer = new Map();
    const standaloneNotes = [];
    let freedrawCount = 0;

    for (const el of active) {
        if (el.type === 'freedraw') {
            freedrawCount += 1;
            continue;
        }
        if (el.type === 'text') {
            const text = String(el.text ?? el.originalText ?? '').trim();
            if (!text) continue;
            if (el.containerId) {
                const prev = boundTextByContainer.get(el.containerId);
                boundTextByContainer.set(el.containerId, prev ? `${prev}\n${text}` : text);
            } else {
                standaloneNotes.push({
                    id: String(el.id || ''),
                    text,
                    x: Number(el.x) || 0,
                    y: Number(el.y) || 0
                });
            }
        }
    }

    const SHAPE_TYPES = new Set(['rectangle', 'ellipse', 'diamond', 'frame', 'magicframe', 'image']);
    const nodes = [];
    const edges = [];

    for (const el of active) {
        if (el.type === 'arrow' || el.type === 'line') {
            const from = el.startBinding?.elementId ? String(el.startBinding.elementId) : null;
            const to = el.endBinding?.elementId ? String(el.endBinding.elementId) : null;
            const label = boundTextByContainer.get(el.id) || '';
            if (el.type === 'arrow' || from || to || label) {
                edges.push({
                    id: String(el.id || ''),
                    type: el.type,
                    from,
                    to,
                    ...(label ? { label } : {})
                });
            }
            continue;
        }

        if (SHAPE_TYPES.has(el.type)) {
            const customShape = el.customData?.dumbpadShape || el.customData?.shapeType || null;
            const label = boundTextByContainer.get(el.id) || String(el.name || '').trim();
            nodes.push({
                id: String(el.id || ''),
                type: customShape ? String(customShape) : el.type,
                label,
                ...(el.frameId ? { frameId: String(el.frameId) } : {})
            });
        }
    }

    const textChunks = [];
    for (const node of nodes) {
        if (node.label) textChunks.push(node.label);
    }
    for (const edge of edges) {
        if (edge.label) textChunks.push(edge.label);
    }
    for (const note of standaloneNotes) {
        if (note.text) textChunks.push(note.text);
    }

    return {
        nodes,
        edges,
        notes: standaloneNotes.map(item => item.text),
        elementCount: active.length,
        freedrawCount,
        hasHandwriting: freedrawCount > 0,
        searchableText: textChunks.join('\n')
    };
}

function escapeXml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function buildPlaceholderPreviewSvg(title = '未命名画布') {
    const safeTitle = escapeXml(String(title || '未命名画布').trim().slice(0, 32) || '未命名画布');
    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360" role="img" aria-label="' + safeTitle + '">',
        '<defs>',
        '<pattern id="dp-grid" width="24" height="24" patternUnits="userSpaceOnUse">',
        '<circle cx="12" cy="12" r="1.2" fill="#d8dee9"/>',
        '</pattern>',
        '</defs>',
        '<rect width="640" height="360" rx="16" fill="#f8fafc"/>',
        '<rect width="640" height="360" rx="16" fill="url(#dp-grid)"/>',
        '<rect x="188" y="108" width="108" height="64" rx="12" fill="#edf2ff" stroke="#5c7cfa" stroke-width="2.5"/>',
        '<rect x="348" y="176" width="112" height="64" rx="12" fill="#e6fcf5" stroke="#20c997" stroke-width="2.5"/>',
        '<path d="M296 140 C324 140, 322 208, 344 208" fill="none" stroke="#868e96" stroke-width="2.5" stroke-linecap="round"/>',
        '<polygon points="348,208 338,203 338,213" fill="#868e96"/>',
        '<text x="320" y="294" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="18" font-weight="600" fill="#334155">' + safeTitle + '</text>',
        '<text x="320" y="320" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif" font-size="13" fill="#64748b">空白画布 · 点击进入绘制</text>',
        '</svg>'
    ].join('');
}

module.exports = {
    MAX_CANVAS_SCENE_BYTES,
    MAX_CANVAS_FILE_BYTES,
    MAX_CANVAS_PREVIEW_BYTES,
    normalizeCanvasKind,
    normalizeCanvasStatus,
    normalizeStringList,
    createCanvasId,
    sanitizeCanvasScene,
    buildStarterCanvasScene,
    projectCanvasToTopology,
    buildPlaceholderPreviewSvg
};
