/**
 * Excalidraw 官网同提交离线沙箱入口：将 React 与画布内部状态完全封闭在容器内，
 * 向外仅暴露原生 JS 控制句柄、WebP 预览导出、起步模板与无代码连接节点生成器。
 * 主应用不直接依赖 React 或 JSX，只动态加载打包后的 /vendor/excalidraw/entry.js。
 */
import './asset-path.js';
import {
  EXTENDED_SHAPES_CATALOG,
  buildExtendedShapeSkeletons,
  buildExtendedLibraryItems,
  recognizeExtendedPolygon,
} from './extended-shapes.js';

if (typeof globalThis !== 'undefined') {
  globalThis.__DUMBPAD_AUTOSHAPE_RECOGNIZE__ = recognizeExtendedPolygon;
}

export { EXTENDED_SHAPES_CATALOG };

import React, { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Excalidraw,
  MainMenu,
  CaptureUpdateAction,
  convertToExcalidrawElements,
  exportScene,
  getCommonBounds,
  WelcomeScreen,
  useI18n,
  languages,
} from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';

const SHAPE_TYPES = new Set(['rectangle', 'diamond', 'ellipse', 'stickynote']);

export const DIAGRAM_STYLE_PRESETS = {
  standard: {
    name: 'standard',
    label: '标准规整 (XMind/流程图)',
    roughness: 0,
    fontFamily: 6, // Nunito + 系统无衬线中文，干净现代
    strokeWidth: 1,
    strokeWidthKey: 'thin',
    fontSize: 14,
    rootFontSize: 15,
    diamondFontSize: 13,
    arrowType: 'elbow',
    roundness: { type: 3 },
  },
  sketch: {
    name: 'sketch',
    label: '手绘草图 (Excalidraw)',
    roughness: 1,
    fontFamily: 5, // Excalifont / Xiaolai 手写风
    strokeWidth: 2,
    strokeWidthKey: 'medium',
    fontSize: 15,
    rootFontSize: 16,
    diamondFontSize: 14,
    arrowType: 'round',
    roundness: { type: 3 },
  },
};

function resolveStylePreset(styleName) {
  return styleName === 'sketch' ? DIAGRAM_STYLE_PRESETS.sketch : DIAGRAM_STYLE_PRESETS.standard;
}

export function getPresetAppState(styleName = 'standard') {
  const preset = resolveStylePreset(styleName);
  return {
    currentItemRoughness: preset.roughness,
    currentItemFontFamily: preset.fontFamily,
    currentItemStrokeWidthKey: preset.strokeWidthKey,
    currentItemFontSize: preset.fontSize,
    currentItemArrowType: preset.arrowType,
  };
}

const IMAGE_MIME_ALIAS = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
  'image/svg+xml': 'image/svg+xml',
  'image/bmp': 'image/bmp',
  'image/x-icon': 'image/x-icon',
  'image/avif': 'image/avif',
  'image/jfif': 'image/jfif',
};

function resolveImageMimeType(file) {
  const raw = String(file?.type || '').toLowerCase().trim();
  if (IMAGE_MIME_ALIAS[raw]) return IMAGE_MIME_ALIAS[raw];
  const name = String(file?.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  if (name.endsWith('.svg')) return 'image/svg+xml';
  if (name.endsWith('.bmp')) return 'image/bmp';
  if (name.endsWith('.avif')) return 'image/avif';
  return 'image/png';
}

function readBlobAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function measureImageDimensions(dataURL) {
  return new Promise((resolve) => {
    const img = new Image();
    const cleanup = () => {
      img.onload = null;
      img.onerror = null;
    };
    img.onload = () => {
      const w = img.naturalWidth || 280;
      const h = img.naturalHeight || 200;
      cleanup();
      resolve({ width: w, height: h });
    };
    img.onerror = () => {
      cleanup();
      resolve({ width: 280, height: 200 });
    };
    img.src = dataURL;
  });
}

/**
 * 离线插图：直接从本地 File/Blob 读取 dataURL、写入 api.addFiles 并插入居中选中图片图元。
 */
export async function insertImageFromFile(api, file, { maxEdge = 360 } = {}) {
  if (!api || !file) return null;
  const mimeType = resolveImageMimeType(file);
  const dataURL = await readBlobAsDataUrl(file);
  if (!dataURL) return null;
  const { width: natW, height: natH } = await measureImageDimensions(dataURL);
  const scale = Math.min(1, maxEdge / Math.max(1, natW, natH));
  const targetW = Math.max(64, Math.round(natW * scale));
  const targetH = Math.max(64, Math.round(natH * scale));

  const appState = api.getAppState?.() || {};
  const zoom = appState.zoom?.value || 1;
  const viewW = appState.width || (typeof window !== 'undefined' ? window.innerWidth : 390);
  const viewH = appState.height || (typeof window !== 'undefined' ? window.innerHeight : 700);
  const cx = (viewW / 2) / zoom - (appState.scrollX || 0);
  const cy = (viewH / 2) / zoom - (appState.scrollY || 0);

  const uid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const fileId = `imgfile_${uid}`;
  const elementId = `img_${uid}`;

  api.addFiles([
    {
      id: fileId,
      dataURL,
      mimeType,
      created: Date.now(),
    },
  ]);

  const [imageElement] = convertToExcalidrawElements([
    {
      type: 'image',
      id: elementId,
      fileId,
      status: 'saved',
      x: Math.round(cx - targetW / 2),
      y: Math.round(cy - targetH / 2),
      width: targetW,
      height: targetH,
    },
  ], { regenerateIds: false });

  if (!imageElement) return null;

  api.updateScene({
    elements: [...api.getSceneElements(), imageElement],
    appState: {
      selectedElementIds: { [elementId]: true },
      activeTool: {
        type: 'selection',
        customType: null,
        locked: false,
        lastActiveTool: null,
      },
    },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });

  return { id: elementId, fileId, width: targetW, height: targetH };
}

/**
 * 清洗持久化数据：剔除已删除图元与瞬态选区/协作者状态，防止文件膨胀与无意义保存。
 */
export function sanitizeSceneForSave(elements = [], appState = {}, files = {}) {
  const liveElements = (Array.isArray(elements) ? elements : []).filter((el) => el && !el.isDeleted);
  const referencedFileIds = new Set(
    liveElements.filter((el) => el.type === 'image' && el.fileId).map((el) => el.fileId)
  );
  const cleanFiles = {};
  for (const [fileId, fileData] of Object.entries(files || {})) {
    if (referencedFileIds.has(fileId)) {
      cleanFiles[fileId] = fileData;
    }
  }
  return {
    type: 'excalidraw',
    version: 2,
    elements: liveElements,
    appState: {
      viewBackgroundColor: appState?.viewBackgroundColor || '#ffffff',
      gridSize: appState?.gridSize ?? null,
    },
    files: cleanFiles,
  };
}

function buildConnectorPoints(dx, dy, { direction = 'down', mode = 'flow' } = {}) {
  const rdx = Math.round(dx);
  const rdy = Math.round(dy);
  if (mode === 'mindmap') {
    const ctrlX = Math.round(rdx * 0.48);
    const ctrlY = Math.round(rdy * 0.08);
    return [[0, 0], [ctrlX, ctrlY], [rdx, rdy]];
  }
  if (Math.abs(rdx) <= 4 || Math.abs(rdy) <= 4) {
    return [[0, 0], [rdx, rdy]];
  }
  if (direction === 'right' || direction === 'left') {
    const midX = Math.round(rdx * 0.5);
    return [[0, 0], [midX, 0], [midX, rdy], [rdx, rdy]];
  }
  const midY = Math.round(rdy * 0.5);
  return [[0, 0], [0, midY], [rdx, midY], [rdx, rdy]];
}

/**
 * 一键切换当前画布默认绘图风格（标准商务 XMind / 手绘草图），并可选转换现有图形风格。
 */
export function applyCanvasStylePreset(api, styleName = 'standard', { convertExisting = false } = {}) {
  const preset = resolveStylePreset(styleName);
  if (!api) return preset;

  const nextAppState = {
    currentItemRoughness: preset.roughness,
    currentItemFontFamily: preset.fontFamily,
    currentItemStrokeWidthKey: preset.strokeWidthKey,
    currentItemFontSize: preset.fontSize,
    currentItemArrowType: preset.arrowType,
  };

  if (!convertExisting) {
    api.updateScene({
      appState: nextAppState,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    return preset;
  }

  const elements = api.getSceneElements();
  const nextElements = elements.map((el) => {
    if (!el || el.isDeleted || el.type === 'freedraw' || el.type === 'image') return el;
    if (el.type === 'text') {
      return {
        ...el,
        fontFamily: preset.fontFamily,
        version: (el.version || 1) + 1,
        versionNonce: Math.floor(Math.random() * 2e9),
      };
    }
    return {
      ...el,
      roughness: preset.roughness,
      strokeWidth: preset.strokeWidth,
      version: (el.version || 1) + 1,
      versionNonce: Math.floor(Math.random() * 2e9),
    };
  });

  api.updateScene({
    elements: nextElements,
    appState: nextAppState,
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  return preset;
}

function applyStarterArrowBindings(elements, links) {
  const arrowIdsByShape = new Map();
  const linkByArrowId = new Map();
  for (const link of links) {
    linkByArrowId.set(link.arrowId, link);
    if (!arrowIdsByShape.has(link.startId)) arrowIdsByShape.set(link.startId, []);
    arrowIdsByShape.get(link.startId).push(link.arrowId);
    if (!arrowIdsByShape.has(link.endId)) arrowIdsByShape.set(link.endId, []);
    arrowIdsByShape.get(link.endId).push(link.arrowId);
  }
  return elements.map((el) => {
    const arrowIds = arrowIdsByShape.get(el.id);
    if (arrowIds) {
      let boundElements = Array.isArray(el.boundElements) ? [...el.boundElements] : [];
      for (const arrowId of arrowIds) {
        boundElements = appendArrowBinding(boundElements, arrowId);
      }
      return { ...el, boundElements };
    }
    const link = linkByArrowId.get(el.id);
    if (link) {
      return {
        ...el,
        ...(typeof link.x === 'number' ? { x: link.x } : {}),
        ...(typeof link.y === 'number' ? { y: link.y } : {}),
        ...(typeof link.width === 'number' ? { width: link.width } : {}),
        ...(typeof link.height === 'number' ? { height: link.height } : {}),
        ...(Array.isArray(link.points) ? { points: link.points } : {}),
        startBinding: { elementId: link.startId, fixedPoint: link.startFp, mode: 'orbit' },
        endBinding: { elementId: link.endId, fixedPoint: link.endFp, mode: 'orbit' },
      };
    }
    return el;
  });
}

/**
 * 起步模板生成（blank / flowchart / mindmap），支持标准规整（XMind/ProcessOn）与手绘草图两套尺度风格。
 */
export function buildStarterTemplateElements(template = 'blank', options = {}) {
  const styleName = typeof options === 'string' ? options : (options?.style || 'standard');
  const preset = resolveStylePreset(styleName);
  const isStandard = preset.name === 'standard';
  const uid = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  if (template === 'flowchart') {
    const edgeColor = isStandard ? '#64748b' : '#1e1e1e';
    const startId = `fc_${uid}_start`;
    const step1Id = `fc_${uid}_step1`;
    const condId = `fc_${uid}_cond`;
    const a1Id = `fc_${uid}_a1`;
    const a2Id = `fc_${uid}_a2`;
    const raw = convertToExcalidrawElements([
      {
        id: startId,
        type: 'ellipse',
        x: 196,
        y: 80,
        width: 112,
        height: 40,
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#0ca678' : '#1e1e1e',
        backgroundColor: isStandard ? '#e6fcf5' : 'transparent',
        fillStyle: 'solid',
        label: {
          text: '开始',
          fontFamily: preset.fontFamily,
          fontSize: preset.fontSize,
        },
        customData: { dumbpad: { role: 'flow-node', nodeKind: 'terminal', style: preset.name } },
      },
      {
        id: step1Id,
        type: 'rectangle',
        x: 186,
        y: 168,
        width: 132,
        height: 44,
        roundness: { type: 3 },
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#1971c2' : '#1e1e1e',
        backgroundColor: isStandard ? '#f8f9fa' : 'transparent',
        fillStyle: 'solid',
        label: {
          text: '处理步骤',
          fontFamily: preset.fontFamily,
          fontSize: preset.fontSize,
        },
        customData: { dumbpad: { role: 'flow-node', nodeKind: 'step', style: preset.name } },
      },
      {
        id: condId,
        type: 'diamond',
        x: 162,
        y: 260,
        width: 180,
        height: 80,
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#e67700' : '#1e1e1e',
        backgroundColor: isStandard ? '#fff9db' : 'transparent',
        fillStyle: 'solid',
        label: {
          text: '是否通过？',
          fontFamily: preset.fontFamily,
          fontSize: preset.diamondFontSize,
        },
        customData: { dumbpad: { role: 'flow-node', nodeKind: 'decision', style: preset.name } },
      },
      {
        id: a1Id,
        type: 'arrow',
        x: 252,
        y: 126,
        width: 0,
        height: 36,
        points: [[0, 0], [0, 36]],
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: edgeColor,
        roundness: null,
      },
      {
        id: a2Id,
        type: 'arrow',
        x: 252,
        y: 218,
        width: 0,
        height: 36,
        points: [[0, 0], [0, 36]],
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: edgeColor,
        roundness: null,
      },
    ], { regenerateIds: false });
    return applyStarterArrowBindings(raw, [
      { arrowId: a1Id, startId, endId: step1Id, startFp: [0.5, 1], endFp: [0.5, 0], x: 252, y: 126, width: 0, height: 36, points: [[0, 0], [0, 36]] },
      { arrowId: a2Id, startId: step1Id, endId: condId, startFp: [0.5, 1], endFp: [0.5, 0], x: 252, y: 218, width: 0, height: 36, points: [[0, 0], [0, 36]] },
    ]);
  }
  if (template === 'mindmap') {
    const rootBg = isStandard ? '#dbe4ff' : 'transparent';
    const rootStroke = isStandard ? '#364fc7' : '#1e1e1e';
    const edgeColor = isStandard ? '#868e96' : '#1e1e1e';
    const rootId = `mm_${uid}_root`;
    const r1Id = `mm_${uid}_r1`;
    const r2Id = `mm_${uid}_r2`;
    const a1Id = `mm_${uid}_a1`;
    const a2Id = `mm_${uid}_a2`;
    const pts1 = buildConnectorPoints(52, -52, { direction: 'right', mode: 'mindmap' });
    const pts2 = buildConnectorPoints(52, 52, { direction: 'right', mode: 'mindmap' });
    const raw = convertToExcalidrawElements([
      {
        id: rootId,
        type: 'rectangle',
        x: 120,
        y: 200,
        width: 128,
        height: 44,
        roundness: { type: 3 },
        roughness: preset.roughness,
        strokeWidth: isStandard ? 1 : 2,
        strokeColor: rootStroke,
        backgroundColor: rootBg,
        fillStyle: 'solid',
        label: {
          text: '中心主题',
          fontFamily: preset.fontFamily,
          fontSize: preset.rootFontSize,
        },
        customData: { dumbpad: { role: 'mindmap-node', parentId: null, level: 0, branch: 'root', style: preset.name } },
      },
      {
        id: r1Id,
        type: 'rectangle',
        x: 312,
        y: 152,
        width: 112,
        height: 36,
        roundness: { type: 3 },
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#2f9e44' : '#1e1e1e',
        backgroundColor: isStandard ? '#ebfbee' : 'transparent',
        fillStyle: 'solid',
        label: {
          text: '分支主题 1',
          fontFamily: preset.fontFamily,
          fontSize: preset.diamondFontSize,
        },
        customData: { dumbpad: { role: 'mindmap-node', parentId: rootId, level: 1, branch: 'right', style: preset.name } },
      },
      {
        id: r2Id,
        type: 'rectangle',
        x: 312,
        y: 256,
        width: 112,
        height: 36,
        roundness: { type: 3 },
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#d9480f' : '#1e1e1e',
        backgroundColor: isStandard ? '#fff4e6' : 'transparent',
        fillStyle: 'solid',
        label: {
          text: '分支主题 2',
          fontFamily: preset.fontFamily,
          fontSize: preset.diamondFontSize,
        },
        customData: { dumbpad: { role: 'mindmap-node', parentId: rootId, level: 1, branch: 'right', style: preset.name } },
      },
      {
        id: a1Id,
        type: 'arrow',
        x: 254,
        y: 222,
        width: 52,
        height: 52,
        points: pts1,
        roundness: { type: 2 },
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#2f9e44' : edgeColor,
        endArrowhead: null,
      },
      {
        id: a2Id,
        type: 'arrow',
        x: 254,
        y: 222,
        width: 52,
        height: 52,
        points: pts2,
        roundness: { type: 2 },
        roughness: preset.roughness,
        strokeWidth: preset.strokeWidth,
        strokeColor: isStandard ? '#d9480f' : edgeColor,
        endArrowhead: null,
      },
    ], { regenerateIds: false });
    return applyStarterArrowBindings(raw, [
      { arrowId: a1Id, startId: rootId, endId: r1Id, startFp: [1, 0.5], endFp: [0, 0.5], x: 254, y: 222, width: 52, height: 52, points: pts1 },
      { arrowId: a2Id, startId: rootId, endId: r2Id, startFp: [1, 0.5], endFp: [0, 0.5], x: 254, y: 222, width: 52, height: 52, points: pts2 },
    ]);
  }
  return [];
}

function getSourceAnchorPoint(source, direction) {
  if (direction === 'right') {
    return { x: source.x + source.width, y: source.y + source.height / 2 };
  }
  if (direction === 'left') {
    return { x: source.x, y: source.y + source.height / 2 };
  }
  if (direction === 'up') {
    return { x: source.x + source.width / 2, y: source.y };
  }
  return { x: source.x + source.width / 2, y: source.y + source.height };
}

function getTargetAnchorPoint(targetX, targetY, width, height, direction) {
  if (direction === 'right') {
    return { x: targetX, y: targetY + height / 2 };
  }
  if (direction === 'left') {
    return { x: targetX + width, y: targetY + height / 2 };
  }
  if (direction === 'up') {
    return { x: targetX + width / 2, y: targetY + height };
  }
  return { x: targetX + width / 2, y: targetY };
}

const MINDMAP_BRANCH_PALETTE = [
  { stroke: '#1971c2', bg: '#e7f5ff' },
  { stroke: '#2f9e44', bg: '#ebfbee' },
  { stroke: '#d9480f', bg: '#fff4e6' },
  { stroke: '#7048e8', bg: '#f3f0ff' },
  { stroke: '#0c8599', bg: '#e3fafc' },
];

function getDirectionalFixedPoints(direction) {
  if (direction === 'right') return { startFp: [1, 0.5], endFp: [0, 0.5] };
  if (direction === 'left') return { startFp: [0, 0.5], endFp: [1, 0.5] };
  if (direction === 'up') return { startFp: [0.5, 0], endFp: [0.5, 1] };
  return { startFp: [0.5, 1], endFp: [0.5, 0] };
}

function appendArrowBinding(boundElements, arrowId) {
  const prev = Array.isArray(boundElements) ? boundElements : [];
  if (prev.some((item) => item && item.id === arrowId)) return prev;
  return [...prev, { id: arrowId, type: 'arrow' }];
}

/**
 * 触屏免代码核心操作：从画布上已存在的节点 sourceId 一键长出下一个节点（自动继承源节点尺度与风格，并区分流程图与 XMind 导图语义）。
 */
export function appendConnectedNode(api, sourceId, {
  direction = 'down',
  shapeType = 'rectangle',
  labelText = '下一步',
  edgeLabel = '',
  customData = null,
  relation = 'flow', // 'flow' | 'child' | 'sibling'
  style = null,
  autoPan = true,
  ensureVisibleOptions = undefined,
} = {}) {
  if (!api) return null;
  const elements = api.getSceneElements();
  const source = elements.find((el) => el.id === sourceId && !el.isDeleted);
  if (!source) return null;

  const appState = api.getAppState?.() || {};
  const sourceMeta = source.customData?.dumbpad || {};
  const isMindmap = relation === 'child' || relation === 'sibling' || sourceMeta.role === 'mindmap-node';

  const boundText = elements.find((el) => !el.isDeleted && el.type === 'text' && el.containerId === source.id);
  const preset = resolveStylePreset(style || sourceMeta.style || ((source.roughness ?? appState.currentItemRoughness ?? 0) === 0 ? 'standard' : 'sketch'));
  const isStandard = preset.name === 'standard';
  const strokeWidth = typeof source.strokeWidth === 'number' ? source.strokeWidth : preset.strokeWidth;
  const roughness = typeof source.roughness === 'number' ? source.roughness : preset.roughness;
  const fontFamily = boundText?.fontFamily || appState.currentItemFontFamily || preset.fontFamily;
  const fontSize = boundText?.fontSize
    ? Math.max(12, Math.min(18, boundText.fontSize))
    : (shapeType === 'diamond' ? preset.diamondFontSize : preset.fontSize);

  let anchorParent = source;
  let actualDirection = direction;
  let nodeLevel = typeof sourceMeta.level === 'number' ? sourceMeta.level : 0;

  if (relation === 'sibling' && sourceMeta.parentId) {
    const realParent = elements.find((el) => el.id === sourceMeta.parentId && !el.isDeleted);
    if (realParent) {
      anchorParent = realParent;
      actualDirection = 'right';
    }
  } else if (relation === 'child') {
    actualDirection = 'right';
    nodeLevel += 1;
  }

  const width = isMindmap
    ? (shapeType === 'diamond' ? 120 : 112)
    : (shapeType === 'diamond' ? 136 : 132);
  const height = isMindmap
    ? (shapeType === 'diamond' ? 56 : 36)
    : (shapeType === 'diamond' ? 64 : 44);
  const gapX = isMindmap ? 56 : 52;
  const gapY = isMindmap ? 18 : 48;

  let nextX = source.x + (source.width - width) / 2;
  let nextY = source.y + source.height + gapY;

  if (relation === 'sibling' && anchorParent.id !== source.id) {
    nextX = source.x;
    nextY = source.y + source.height + gapY;
  } else if (actualDirection === 'right') {
    nextX = anchorParent.x + anchorParent.width + gapX;
    if (isMindmap) {
      const siblingYs = elements
        .filter((el) => !el.isDeleted && el.customData?.dumbpad?.parentId === anchorParent.id)
        .map((el) => el.y + el.height);
      nextY = siblingYs.length
        ? Math.max(...siblingYs) + gapY
        : anchorParent.y + (anchorParent.height - height) / 2;
    } else {
      nextY = anchorParent.y + (anchorParent.height - height) / 2;
    }
  } else if (actualDirection === 'left') {
    nextX = anchorParent.x - width - gapX;
    nextY = anchorParent.y + (anchorParent.height - height) / 2;
  } else if (actualDirection === 'up') {
    nextY = anchorParent.y - height - gapY;
  }

  // 防重叠：若目标位置附近已有图元，沿正交方向顺延偏移
  const collides = (x, y) => elements.some((el) => {
    if (!el || el.isDeleted || el.type === 'arrow' || el.type === 'line' || el.containerId) return false;
    return !(x + width + 14 < el.x || x > el.x + (el.width || 0) + 14 || y + height + 10 < el.y || y > el.y + (el.height || 0) + 10);
  });
  let guard = 0;
  while (collides(nextX, nextY) && guard < 24) {
    guard += 1;
    if (isMindmap || actualDirection === 'right' || actualDirection === 'left') {
      nextY += height + gapY;
    } else {
      nextX += width + 28;
    }
  }

  const roundedX = Math.round(nextX);
  const roundedY = Math.round(nextY);
  const startAnchor = getSourceAnchorPoint(anchorParent, actualDirection);
  const endAnchor = getTargetAnchorPoint(roundedX, roundedY, width, height, actualDirection);
  const arrowDx = Math.round(endAnchor.x - startAnchor.x);
  const arrowDy = Math.round(endAnchor.y - startAnchor.y);

  let nodeStroke = source.strokeColor || (isStandard ? '#1971c2' : '#1e1e1e');
  let nodeBg = source.backgroundColor || (isStandard ? '#f8f9fa' : 'transparent');
  if (isStandard && shapeType === 'diamond') {
    nodeStroke = '#e67700';
    nodeBg = '#fff9db';
  } else if (isStandard && isMindmap) {
    const siblingCount = elements.filter((el) => !el.isDeleted && el.customData?.dumbpad?.parentId === anchorParent.id).length;
    const paletteItem = anchorParent.id === source.id
      ? MINDMAP_BRANCH_PALETTE[siblingCount % MINDMAP_BRANCH_PALETTE.length]
      : { stroke: nodeStroke, bg: nodeBg };
    nodeStroke = paletteItem.stroke;
    nodeBg = paletteItem.bg;
  }

  const nextCustomData = customData || (isMindmap
    ? {
        dumbpad: {
          role: 'mindmap-node',
          parentId: anchorParent.id,
          level: nodeLevel,
          branch: actualDirection,
          style: preset.name,
        },
      }
    : {
        dumbpad: {
          role: 'flow-node',
          nodeKind: shapeType === 'diamond' ? 'decision' : 'step',
          style: preset.name,
        },
      });

  const connectorPoints = buildConnectorPoints(arrowDx, arrowDy, {
    direction: actualDirection,
    mode: isMindmap ? 'mindmap' : 'flow',
  });

  const targetSkeletonId = `dp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const created = convertToExcalidrawElements([
    {
      id: targetSkeletonId,
      type: shapeType,
      x: roundedX,
      y: roundedY,
      width,
      height,
      roughness,
      strokeWidth,
      strokeColor: nodeStroke,
      backgroundColor: nodeBg,
      fillStyle: 'solid',
      roundness: shapeType === 'rectangle' ? { type: 3 } : null,
      label: {
        text: labelText,
        fontFamily,
        fontSize,
      },
      customData: nextCustomData,
    },
    {
      type: 'arrow',
      x: Math.round(startAnchor.x),
      y: Math.round(startAnchor.y),
      width: Math.abs(arrowDx),
      height: Math.abs(arrowDy),
      points: connectorPoints,
      roughness,
      strokeWidth,
      strokeColor: isMindmap && isStandard ? nodeStroke : (isStandard ? '#64748b' : '#1e1e1e'),
      roundness: isMindmap ? { type: 2 } : null,
      endArrowhead: isMindmap ? null : 'arrow',
      ...(edgeLabel ? { label: { text: edgeLabel, fontFamily, fontSize: Math.max(12, fontSize - 2) } } : {}),
      ...(shapeType === 'stickynote' ? {} : { end: { id: targetSkeletonId } }),
    },
  ]);

  const newShape = created.find((el) => el.type === shapeType);
  const arrow = created.find((el) => el.type === 'arrow');
  if (!newShape || !arrow) return null;

  const { startFp, endFp } = getDirectionalFixedPoints(actualDirection);
  const patchedArrow = {
    ...arrow,
    startBinding: { elementId: anchorParent.id, fixedPoint: startFp, mode: 'orbit' },
    endBinding: { elementId: newShape.id, fixedPoint: endFp, mode: 'orbit' },
  };
  const nextElements = elements.map((el) => {
    if (el.id !== anchorParent.id) return el;
    return {
      ...el,
      version: (el.version || 1) + 1,
      versionNonce: Math.floor(Math.random() * 2e9),
      boundElements: appendArrowBinding(el.boundElements, patchedArrow.id),
    };
  });
  const createdWithBindings = created.map((el) => {
    if (el.id === arrow.id) return patchedArrow;
    if (el.id === newShape.id) {
      return {
        ...el,
        boundElements: appendArrowBinding(el.boundElements, patchedArrow.id),
      };
    }
    return el;
  });

  api.updateScene({
    elements: [
      ...nextElements,
      ...createdWithBindings,
    ],
    appState: {
      selectedElementIds: { [newShape.id]: true },
    },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  if (autoPan !== false) {
    ensureElementVisible(api, newShape.id, ensureVisibleOptions);
  }
  return newShape.id;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const commaIndex = result.indexOf(',');
      resolve(commaIndex >= 0 ? result.slice(commaIndex + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to encode WebP blob'));
    reader.readAsDataURL(blob);
  });
}

/**
 * 导出画布静态 WebP 预览图（纯 base64 字符串，供后端存盘 canvases.previews/<id>.webp）。
 */
export async function exportSceneWebpBase64(api) {
  if (!api) return '';
  const liveElements = api.getSceneElements().filter((el) => el && !el.isDeleted);
  if (liveElements.length === 0) return '';
  const appState = api.getAppState();
  const files = api.getFiles();
  const canvas = await exportScene({
    type: 'canvas',
    data: { elements: liveElements, appState, files },
    config: { theme: 'light', canvasBackgroundColor: appState.viewBackgroundColor || '#ffffff' },
  });
  const blob = await new Promise((resolve, reject) => canvas.toBlob(
    (result) => result ? resolve(result) : reject(new Error('Failed to encode canvas preview')),
    'image/webp', 0.82,
  ));
  return blobToBase64(blob);
}

/**
 * 若目标元素不在可视安全区内，仅平滑平移 scrollX / scrollY（保持当前缩放比例不变），
 * 防止触屏连续长节点后新节点跑到屏幕或底部操作坞之下。
 */
export function ensureElementVisible(api, elementId, {
  paddingX = 48,
  paddingTop = 84,
  paddingBottom = 160,
} = {}) {
  if (!api || !elementId) return false;
  const el = api.getSceneElements().find((item) => item.id === elementId && !item.isDeleted);
  if (!el) return false;

  const appState = api.getAppState();
  const zoom = appState?.zoom?.value || 1;
  const vw = appState?.width || window.innerWidth || 390;
  const vh = appState?.height || window.innerHeight || 844;
  let scrollX = appState?.scrollX || 0;
  let scrollY = appState?.scrollY || 0;

  const left = (el.x + scrollX) * zoom;
  const right = (el.x + el.width + scrollX) * zoom;
  const top = (el.y + scrollY) * zoom;
  const bottom = (el.y + el.height + scrollY) * zoom;

  let dx = 0;
  let dy = 0;
  const safeRight = Math.max(paddingX + 40, vw - paddingX);
  const safeBottom = Math.max(paddingTop + 60, vh - paddingBottom);

  if (left < paddingX) {
    dx = (paddingX - left) / zoom;
  } else if (right > safeRight) {
    dx = (safeRight - right) / zoom;
  }

  if (top < paddingTop) {
    dy = (paddingTop - top) / zoom;
  } else if (bottom > safeBottom) {
    dy = (safeBottom - bottom) / zoom;
  }

  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return false;

  api.updateScene({
    appState: {
      scrollX: scrollX + dx,
      scrollY: scrollY + dy,
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
  return true;
}

function resolveStrokeWidthFromKey(key) {
  if (key === 'thin') return 1;
  if (key === 'thick') return 4;
  return 2;
}

let cachedExtendedLibraryItems = null;
function getExtendedLibraryItems() {
  if (!cachedExtendedLibraryItems) {
    cachedExtendedLibraryItems = buildExtendedLibraryItems(convertToExcalidrawElements);
  }
  return cachedExtendedLibraryItems;
}

/**
 * 在当前视口中心（或指定坐标）插入扩展几何形状 / 流程图符号，并自动继承当前画布笔触与填充样式。
 */
export function insertExtendedShape(api, shapeKey, opts = {}) {
  if (!api || !shapeKey) return [];
  const appState = api.getAppState?.() || {};
  const zoom = appState.zoom?.value || 1;
  const viewW = appState.width || (typeof window !== 'undefined' ? window.innerWidth : 390);
  const viewH = appState.height || (typeof window !== 'undefined' ? window.innerHeight : 700);
  const cx = typeof opts.centerX === 'number' ? opts.centerX : ((viewW / 2) / zoom - (appState.scrollX || 0));
  const cy = typeof opts.centerY === 'number' ? opts.centerY : ((viewH / 2) / zoom - (appState.scrollY || 0));

  const skeletons = buildExtendedShapeSkeletons(shapeKey, {
    centerX: cx,
    centerY: cy,
    x: opts.x,
    y: opts.y,
    width: opts.width,
    height: opts.height,
    style: {
      roughness: appState.currentItemRoughness ?? 0,
      strokeWidth: resolveStrokeWidthFromKey(appState.currentItemStrokeWidthKey),
      strokeColor: appState.currentItemStrokeColor || '#1e1e1e',
      backgroundColor: appState.currentItemBackgroundColor || 'transparent',
      fillStyle: appState.currentItemFillStyle || 'solid',
      strokeStyle: appState.currentItemStrokeStyle || 'solid',
      opacity: appState.currentItemOpacity ?? 100,
      ...(opts.style || {}),
    },
  });
  if (!skeletons.length) return [];

  const created = convertToExcalidrawElements(skeletons);
  if (!created.length) return [];

  const selectedElementIds = {};
  for (const el of created) {
    selectedElementIds[el.id] = true;
  }
  const commonGroupId = created.length > 1 && Array.isArray(created[0].groupIds) && created[0].groupIds[0]
    ? created[0].groupIds[0]
    : null;

  api.updateScene({
    elements: [...api.getSceneElements(), ...created],
    appState: {
      selectedElementIds,
      ...(commonGroupId ? { selectedGroupIds: { [commonGroupId]: true } } : {}),
      activeTool: {
        type: 'selection',
        customType: null,
        locked: false,
        lastActiveTool: null,
      },
    },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });

  return created;
}

/**
 * 一键进入当前选中节点（图形、多边形或文字）的原位文本编辑态，避免移动端双击难触发。
 * 对不支持原位 boundText 的多边形/复合图形，自动创建或定位同组居中文字标签并进入编辑态。
 */
export function focusShapeTextEditor(containerEl, api = null) {
  const target = containerEl?.querySelector?.('.excalidraw') || containerEl;
  if (!target) return false;

  const focusTextarea = () => {
    const textarea = containerEl?.querySelector?.('.excalidraw-wysiwyg')
      || document.querySelector('.excalidraw-wysiwyg');
    if (textarea) {
      textarea.focus?.({ preventScroll: true });
      const len = textarea.value?.length || 0;
      textarea.setSelectionRange?.(len, len);
      return true;
    }
    return false;
  };

  const triggerEnterEdit = () => {
    target.focus?.({ preventScroll: true });
    target.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    }));
    if (!focusTextarea()) {
      requestAnimationFrame(focusTextarea);
    }
  };

  if (api) {
    const appState = api.getAppState?.() || {};
    const allElements = api.getSceneElements?.() || [];
    const selectedIds = Object.keys(appState.selectedElementIds || {}).filter((id) => appState.selectedElementIds[id]);
    const selected = allElements.filter((el) => !el.isDeleted && selectedIds.includes(el.id));
    const hasNativeTextTarget = selected.some((el) => SHAPE_TYPES.has(el.type) || el.type === 'text' || el.type === 'arrow');
    const isExtendedSelection = !hasNativeTextTarget && selected.length > 0 && selected.some((el) => el.type === 'line');

    if (isExtendedSelection) {
      const commonGroups = selected[0]?.groupIds || [];
      let existingText = null;
      if (commonGroups.length > 0) {
        existingText = allElements.find(
          (el) => !el.isDeleted && el.type === 'text' && Array.isArray(el.groupIds) && el.groupIds.some((g) => commonGroups.includes(g))
        ) || null;
      }
      if (existingText) {
        api.updateScene({
          appState: {
            selectedElementIds: { [existingText.id]: true },
            selectedGroupIds: {},
          },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
        requestAnimationFrame(triggerEnterEdit);
        return true;
      }

      const [minX, minY, maxX, maxY] = getCommonBounds(selected);
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const gid = commonGroups[0] || `dpgrp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const selectedIdSet = new Set(selected.map((el) => el.id));
      const updatedElements = allElements.map((el) => {
        if (!selectedIdSet.has(el.id)) return el;
        const nextGroups = Array.isArray(el.groupIds) && el.groupIds.includes(gid)
          ? el.groupIds
          : [...(el.groupIds || []), gid];
        return { ...el, groupIds: nextGroups };
      });
      const textId = `dptxt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const [draftText] = convertToExcalidrawElements([{
        id: textId,
        type: 'text',
        x: Math.round(cx - 18),
        y: Math.round(cy - 10),
        text: '标签',
        fontFamily: appState.currentItemFontFamily ?? 6,
        fontSize: appState.currentItemFontSize ?? 16,
        strokeColor: selected[0]?.strokeColor || appState.currentItemStrokeColor || '#1e1e1e',
        textAlign: 'center',
        verticalAlign: 'middle',
        groupIds: [gid],
      }], { regenerateIds: false });

      if (draftText) {
        const centeredText = {
          ...draftText,
          x: Math.round(cx - (draftText.width || 36) / 2),
          y: Math.round(cy - (draftText.height || 20) / 2),
        };
        api.updateScene({
          elements: [...updatedElements, centeredText],
          appState: {
            selectedElementIds: { [centeredText.id]: true },
            selectedGroupIds: {},
          },
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        requestAnimationFrame(triggerEnterEdit);
        return true;
      }
    }
  }

  triggerEnterEdit();
  return true;
}

function dispatchExcalidrawKey(containerEl, {
  key,
  code,
  keyCode,
  ctrlOrCmd = false,
  shiftKey = false,
} = {}) {
  const target = containerEl?.querySelector?.('.excalidraw') || containerEl;
  if (!target) return false;
  const isDarwin = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform || '');
  target.focus?.({ preventScroll: true });
  return target.dispatchEvent(new KeyboardEvent('keydown', {
    key,
    code,
    keyCode,
    which: keyCode,
    ctrlKey: Boolean(ctrlOrCmd && !isDarwin),
    metaKey: Boolean(ctrlOrCmd && isDarwin),
    shiftKey: Boolean(shiftKey),
    bubbles: true,
    cancelable: true,
  }));
}

function computeSelectionGrouping(selectedElements = [], appState = {}) {
  const nonBound = selectedElements.filter((el) => !(el.type === 'text' && el.containerId));
  let commonGroupIds = [];
  if (nonBound.length > 0) {
    commonGroupIds = nonBound.reduce((common, el) => {
      const gids = Array.isArray(el.groupIds) ? el.groupIds : [];
      return common === null ? [...gids] : common.filter((id) => gids.includes(id));
    }, null) || [];
  }
  const selectedGroupIds = Object.keys(appState?.selectedGroupIds || {}).filter(
    (id) => appState.selectedGroupIds[id]
  );
  const canGroup = nonBound.length >= 2 && commonGroupIds.length === 0;
  const canUngroup = !canGroup && (selectedGroupIds.length > 0 || commonGroupIds.length > 0);
  return { canGroup, canUngroup };
}

export const NATIVE_EXCALIDRAW_BUILD = {
  version: __DUMBPAD_EXCALIDRAW_VERSION__,
  commit: __DUMBPAD_EXCALIDRAW_COMMIT__,
};

function NativeWelcomeScreen() {
  const { t } = useI18n();
  return (
    <WelcomeScreen>
      <WelcomeScreen.Hints.MenuHint>{t('welcomeScreen.app.menuHint')}</WelcomeScreen.Hints.MenuHint>
      <WelcomeScreen.Hints.ToolbarHint />
      <WelcomeScreen.Hints.HelpHint />
      <WelcomeScreen.Center>
        <WelcomeScreen.Center.Logo />
        <WelcomeScreen.Center.Heading>
          {t('welcomeScreen.app.center_heading')}<br />
          {t('welcomeScreen.app.center_heading_line2')}<br />
          {t('welcomeScreen.app.center_heading_line3')}
        </WelcomeScreen.Center.Heading>
        <WelcomeScreen.Center.Menu>
          <WelcomeScreen.Center.MenuItemLoadScene />
          <WelcomeScreen.Center.MenuItemHelp />
        </WelcomeScreen.Center.Menu>
      </WelcomeScreen.Center>
    </WelcomeScreen>
  );
}

function NativeMainMenu({ themePreference, language, setLanguage }) {
  return (
    <MainMenu>
      <MainMenu.DefaultItems.LoadScene />
      <MainMenu.DefaultItems.SaveToActiveFile />
      <MainMenu.DefaultItems.Export />
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.DefaultItems.CommandPalette className="highlighted" />
      <MainMenu.DefaultItems.SearchMenu />
      <MainMenu.DefaultItems.Help />
      <MainMenu.DefaultItems.ClearCanvas />
      <MainMenu.Separator />
      <MainMenu.DefaultItems.Preferences />
      <MainMenu.DefaultItems.ToggleTheme allowSystemTheme theme={themePreference} />
      <MainMenu.ItemCustom>
        <select aria-label="语言" value={language} onChange={(event) => setLanguage(event.target.value)} style={{ width: '100%' }}>
          {languages.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
        </select>
      </MainMenu.ItemCustom>
      <MainMenu.DefaultItems.ChangeCanvasBackground />
    </MainMenu>
  );
}

function resolveViewportBounds(api, target) {
  const isBoundsTuple = Array.isArray(target) && target.length === 4 && target.every((n) => typeof n === 'number');
  if (isBoundsTuple || typeof target === 'string') {
    return target;
  }
  if (Array.isArray(target)) {
    const live = target.filter((el) => el && !el.isDeleted);
    return live.length ? getCommonBounds(live) : null;
  }
  if (target && typeof target === 'object' && typeof target.id === 'string') {
    return target.isDeleted ? null : getCommonBounds([target]);
  }
  if (target && typeof target === 'object' && typeof target.x === 'number') {
    return target;
  }
  const live = api.getSceneElements().filter((el) => el && !el.isDeleted);
  return live.length ? getCommonBounds(live) : null;
}

export function fitViewportToContent(api, target = null, opts = {}) {
  if (!api) return false;
  const resolved = resolveViewportBounds(api, target);
  if (!resolved) {
    api.updateScene({
      appState: { scrollX: 0, scrollY: 0, zoom: { value: 1 } },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
    return true;
  }
  let viewportTarget = resolved;
  if (Array.isArray(resolved) && resolved.length === 4) {
    let [minX, minY, maxX, maxY] = resolved;
    if (maxX - minX < 1) maxX = minX + 1;
    if (maxY - minY < 1) maxY = minY + 1;
    viewportTarget = [minX, minY, maxX, maxY];
  }
  api.setViewport({
    target: viewportTarget,
    fit: opts?.fit || 'scale-down',
    animation: opts?.animate === false ? false : (opts?.animation ?? { duration: 240 }),
    offsets: opts?.offsets ?? { ui: true },
  });
  return true;
}

export function resetViewportZoom(api) {
  if (!api) return false;
  const appState = api.getAppState?.() || {};
  const zoom = appState.zoom?.value || 1;
  const vw = appState.width || (typeof window !== 'undefined' ? window.innerWidth : 390);
  const vh = appState.height || (typeof window !== 'undefined' ? window.innerHeight : 700);
  const centerX = vw / (2 * zoom) - (appState.scrollX || 0);
  const centerY = vh / (2 * zoom) - (appState.scrollY || 0);
  api.updateScene({
    appState: {
      zoom: { value: 1 },
      scrollX: vw / 2 - centerX,
      scrollY: vh / 2 - centerY,
    },
    captureUpdate: CaptureUpdateAction.NEVER,
  });
  return true;
}

const ExcalidrawHost = forwardRef(function ExcalidrawHost(props, ref) {
  const {
    initialData = null,
    theme: initialTheme = 'system',
    langCode: initialLanguage = 'zh-CN',
    UIOptions: customUIOptions = {},
    onSceneChange = null,
    onSelectionChange = null,
    onUiStateChange = null,
    onPointerDown = null,
    onPointerUp = null,
    onScrollChange = null,
    onApiReady = null,
    onPreferencesChange = null,
  } = props;

  const [themePreference, setThemePreference] = useState(initialTheme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [language, setLanguage] = useState(initialLanguage);
  const theme = themePreference === 'system' ? (systemDark ? 'dark' : 'light') : themePreference;
  useEffect(() => {
    onPreferencesChange?.({ theme: themePreference, language });
  }, [themePreference, language]);
  useEffect(() => {
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemDark(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const wrapperRef = useRef(null);
  const apiRef = useRef(null);
  const preloadedLibraryForApiRef = useRef(null);
  const lastSelectionKeyRef = useRef('');
  const lastUiStateKeyRef = useRef('');
  const wasPenDetectedRef = useRef(Boolean(initialData?.appState?.penDetected));
  const manualPenModeRef = useRef(Boolean(initialData?.appState?.penMode));
  const activePenIdRef = useRef(null);

  useImperativeHandle(ref, () => ({
    getApi() {
      return apiRef.current;
    },
    getWrapper() {
      return wrapperRef.current;
    },
    setManualPenMode(nextPenMode) {
      manualPenModeRef.current = Boolean(nextPenMode);
    },
    setTheme(nextTheme) {
      setThemePreference(['dark', 'system'].includes(nextTheme) ? nextTheme : 'light');
    },
  }));

  useEffect(() => {
    setThemePreference(initialTheme);
  }, [initialTheme]);

  useEffect(() => {
    const hostNode = wrapperRef.current;
    if (!hostNode) return undefined;
    const isCanvasTarget = (target) => target instanceof Element && Boolean(target.closest('canvas, .excalidraw__canvas'));
    const onCapturePointerDown = (event) => {
      if (event.target instanceof Element && event.target.closest('.ToolIcon__penMode')) {
        manualPenModeRef.current = !Boolean(apiRef.current?.getAppState()?.penMode);
      }
      if (event.pointerType === 'pen' && isCanvasTarget(event.target)) {
        activePenIdRef.current = event.pointerId;
        return;
      }
      if (event.pointerType === 'touch' && activePenIdRef.current !== null && isCanvasTarget(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onCapturePointerMoveOrUp = (event) => {
      if (event.pointerType === 'pen' && activePenIdRef.current === event.pointerId) {
        if (event.type === 'pointerup' || event.type === 'pointercancel' || event.type === 'lostpointercapture') {
          activePenIdRef.current = null;
        }
        return;
      }
      if (event.pointerType === 'touch' && activePenIdRef.current !== null && isCanvasTarget(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const clearActivePen = () => {
      activePenIdRef.current = null;
    };
    hostNode.addEventListener('pointerdown', onCapturePointerDown, true);
    hostNode.addEventListener('pointermove', onCapturePointerMoveOrUp, true);
    hostNode.addEventListener('pointerup', onCapturePointerMoveOrUp, true);
    hostNode.addEventListener('pointercancel', onCapturePointerMoveOrUp, true);
    hostNode.addEventListener('lostpointercapture', onCapturePointerMoveOrUp, true);
    window.addEventListener('blur', clearActivePen);
    return () => {
      activePenIdRef.current = null;
      hostNode.removeEventListener('pointerdown', onCapturePointerDown, true);
      hostNode.removeEventListener('pointermove', onCapturePointerMoveOrUp, true);
      hostNode.removeEventListener('pointerup', onCapturePointerMoveOrUp, true);
      hostNode.removeEventListener('pointercancel', onCapturePointerMoveOrUp, true);
      hostNode.removeEventListener('lostpointercapture', onCapturePointerMoveOrUp, true);
      window.removeEventListener('blur', clearActivePen);
    };
  }, []);

  useEffect(() => () => {
    preloadedLibraryForApiRef.current = null;
    apiRef.current = null;
  }, []);

  const handleChange = (elements, appState, files) => {
    let effectivePenMode = Boolean(appState?.penMode);
    if (appState && !wasPenDetectedRef.current && appState.penDetected) {
      wasPenDetectedRef.current = true;
      if (effectivePenMode && !manualPenModeRef.current && apiRef.current) {
        effectivePenMode = false;
        queueMicrotask(() => {
          const api = apiRef.current;
          if (api && !manualPenModeRef.current && api.getAppState()?.penMode) {
            api.updateScene({
              appState: { penMode: false, penDetected: true },
              captureUpdate: CaptureUpdateAction.NEVER,
            });
          }
        });
      }
    }

    onSceneChange?.(elements, appState, files);
    if (onUiStateChange && appState) {
      const api = apiRef.current;
      const editorInterface = api?.getEditorInterface?.() || {
        formFactor: 'desktop',
        isTouchScreen: false,
        isLandscape: true,
      };
      const formFactor = editorInterface.formFactor || 'desktop';
      const isTouchScreen = Boolean(editorInterface.isTouchScreen);
      const isLandscape = Boolean(editorInterface.isLandscape);
      const toolType = appState.activeTool?.type || 'selection';
      const toolLocked = Boolean(appState.activeTool?.locked);
      const penMode = effectivePenMode;
      const penDetected = Boolean(appState.penDetected);
      const strokeColor = appState.currentItemStrokeColor || '#1e1e1e';
      const roughness = appState.currentItemRoughness ?? 0;
      const fontFamily = appState.currentItemFontFamily ?? 6;
      const strokeWidthKey = appState.currentItemStrokeWidthKey || 'medium';
      const gridMode = Boolean(appState.gridModeEnabled);
      const snapMode = Boolean(appState.objectsSnapModeEnabled);
      const zoomValue = Math.round((appState.zoom?.value || 1) * 100);
      const editingText = Boolean(appState.editingTextElement);
      const isDragging = Boolean(
        appState.selectedElementsAreBeingDragged
        || appState.newElement
        || appState.resizingElement
        || appState.selectionElement
      );
      const openMenu = appState.openMenu || '';
      const openDialog = appState.openDialog?.name ? `${appState.openDialog.name}:${appState.openDialog.tab || ''}` : '';
      const openSidebarName = appState.openSidebar?.name || '';
      const openPopup = appState.openPopup || '';
      const hasContextMenu = Boolean(appState.contextMenu);
      const openOverlay = Boolean(openMenu || openDialog || openSidebarName || openPopup || hasContextMenu);
      const viewModeEnabled = Boolean(appState.viewModeEnabled);
      const uiKey = [
        Boolean(api),
        formFactor,
        isTouchScreen,
        isLandscape,
        toolType,
        toolLocked,
        penMode,
        penDetected,
        strokeColor,
        roughness,
        fontFamily,
        strokeWidthKey,
        gridMode,
        snapMode,
        zoomValue,
        editingText,
        isDragging,
        openMenu,
        openDialog,
        openSidebarName,
        openPopup,
        hasContextMenu,
        viewModeEnabled,
        appState.theme,
      ].join('|');
      if (uiKey !== lastUiStateKeyRef.current) {
        lastUiStateKeyRef.current = uiKey;
        onUiStateChange({
          formFactor,
          isTouchScreen,
          isLandscape,
          activeTool: appState.activeTool,
          penMode,
          penDetected,
          currentItemStrokeColor: strokeColor,
          currentItemRoughness: roughness,
          currentItemFontFamily: fontFamily,
          currentItemStrokeWidthKey: strokeWidthKey,
          gridModeEnabled: gridMode,
          objectsSnapModeEnabled: snapMode,
          zoomPercent: zoomValue,
          editingText,
          isDragging,
          openOverlay,
          viewModeEnabled,
          openMenu: appState.openMenu || null,
          openDialog: appState.openDialog || null,
          openSidebar: appState.openSidebar || null,
          appState,
        });
      }
    }
    if (onSelectionChange) {
      const selectedIds = Object.keys(appState?.selectedElementIds || {}).filter(
        (id) => appState.selectedElementIds[id]
      );
      const selectedElements = selectedIds.length
        ? elements.filter((el) => !el.isDeleted && appState.selectedElementIds[el.id])
        : [];
      const primaryShape = selectedElements.length === 1 && SHAPE_TYPES.has(selectedElements[0].type)
        ? selectedElements[0]
        : null;
      const isPolygonShape = selectedElements.length === 1
        && selectedElements[0].type === 'line'
        && Boolean(selectedElements[0].polygon);
      const { canGroup, canUngroup } = computeSelectionGrouping(selectedElements, appState);
      const canEditExtendedText = isPolygonShape || (
        !primaryShape
        && selectedElements.length > 0
        && selectedElements.some((el) => el.type === 'line')
        && !selectedElements.some((el) => SHAPE_TYPES.has(el.type) || el.type === 'arrow')
      );
      const groupSig = Object.keys(appState?.selectedGroupIds || {}).filter((id) => appState.selectedGroupIds[id]).join(',');
      const boundsSig = selectedElements
        .map((el) => `${el.id}:${Math.round(el.x)},${Math.round(el.y)},${Math.round(el.width)},${Math.round(el.height)}`)
        .join(';');
      const key = `${boundsSig}|${groupSig}|${canGroup}|${canUngroup}|${isPolygonShape}|${canEditExtendedText}|${appState?.scrollX ?? 0}|${appState?.scrollY ?? 0}|${appState?.zoom?.value ?? 1}|${appState?.width ?? 0}|${appState?.height ?? 0}`;
      if (key !== lastSelectionKeyRef.current) {
        lastSelectionKeyRef.current = key;
        onSelectionChange({
          selectedIds,
          selectedElements,
          primaryShape,
          isPolygonShape,
          canEditExtendedText,
          canGroup,
          canUngroup,
          appState,
        });
      }
    }
  };

  const mergedCanvasActions = {
    loadScene: true,
    saveToActiveFile: true,
    export: { saveFileToDisk: true },
    saveAsImage: true,
    toggleTheme: true,
    changeViewBackgroundColor: true,
    clearCanvas: true,
    ...(customUIOptions.canvasActions || {}),
  };

  return (
    <div ref={wrapperRef} style={{ width: '100%', height: '100%' }}>
      <Excalidraw
        onExcalidrawAPI={(api) => {
          apiRef.current = api;
          if (api) {
            lastUiStateKeyRef.current = '';
            if (preloadedLibraryForApiRef.current !== api && typeof api.updateLibrary === 'function') {
              preloadedLibraryForApiRef.current = api;
              Promise.resolve(
                api.updateLibrary({
                  libraryItems: getExtendedLibraryItems(),
                  merge: true,
                  openLibraryMenu: false,
                  defaultStatus: 'unpublished',
                })
              ).catch(() => {});
            }
            onApiReady?.(api);
          }
        }}
        initialData={initialData}
        theme={theme}
        langCode={language}
        onThemeChange={setThemePreference}
        handleKeyboardGlobally={true}
        isCollaborating={false}
        onChange={handleChange}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onScrollChange={onScrollChange}
        UIOptions={{
          ...customUIOptions,
          canvasActions: mergedCanvasActions,
        }}
      >
        <NativeMainMenu themePreference={themePreference} language={language} setLanguage={setLanguage} />
        <NativeWelcomeScreen />
      </Excalidraw>
    </div>
  );
});

/**
 * 挂载 Excalidraw React 沙箱宿主并返回原生 JS 控制句柄。
 * 调用 unmount() 会立即卸载 React Root 以便低端设备回收内存。
 */
export function mountExcalidrawHost(container, options = {}) {
  if (!container) {
    throw new Error('mountExcalidrawHost requires a DOM container');
  }
  const hostRef = React.createRef();
  let root = createRoot(container);
  let unmounted = false;

  root.render(<ExcalidrawHost ref={hostRef} {...options} />);

  const getSafeApi = () => (unmounted ? null : hostRef.current?.getApi() || null);

  return {
    getApi() {
      return getSafeApi();
    },
    getEditorInterface() {
      return getSafeApi()?.getEditorInterface?.() || null;
    },
    getViewportOffsets() {
      return getSafeApi()?.getViewportOffsets?.() || null;
    },
    setTheme(nextTheme) {
      if (!unmounted) hostRef.current?.setTheme(nextTheme);
    },
    updateScene(sceneData) {
      getSafeApi()?.updateScene(sceneData);
    },
    setActiveTool(tool) {
      getSafeApi()?.setActiveTool(tool);
    },
    closeMenus() {
      const api = getSafeApi();
      if (!api) return;
      api.updateScene({
        appState: {
          openMenu: null,
          openPopup: null,
          contextMenu: null,
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    },
    openMermaidDialog() {
      const api = getSafeApi();
      if (!api) return;
      api.updateScene({
        appState: {
          openMenu: null,
          openPopup: null,
          openDialog: { name: 'ttd', tab: 'mermaid' },
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    },
    insertImageFile(file, opts) {
      return insertImageFromFile(getSafeApi(), file, opts);
    },
    applyStylePreset(styleName, opts) {
      return applyCanvasStylePreset(getSafeApi(), styleName, opts);
    },
    toggleLock(force) {
      const api = getSafeApi();
      if (!api) return false;
      const curTool = api.getAppState()?.activeTool || { type: 'selection', customType: null, lastActiveTool: null };
      const nextLocked = typeof force === 'boolean' ? force : !Boolean(curTool.locked);
      api.updateScene({
        appState: {
          activeTool: {
            ...curTool,
            locked: nextLocked,
          },
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      return nextLocked;
    },
    togglePenMode(force) {
      const api = getSafeApi();
      if (!api) return false;
      const nextPenMode = typeof force === 'boolean' ? force : !Boolean(api.getAppState()?.penMode);
      hostRef.current?.setManualPenMode(nextPenMode);
      api.updateScene({
        appState: {
          penMode: nextPenMode,
          penDetected: true,
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      return nextPenMode;
    },
    focusSelectedText() {
      return focusShapeTextEditor(container, getSafeApi());
    },
    getExtendedShapesCatalog() {
      return EXTENDED_SHAPES_CATALOG;
    },
    insertExtendedShape(shapeKey, opts) {
      return insertExtendedShape(getSafeApi(), shapeKey, opts);
    },
    triggerUndo() {
      const btn = container.querySelector('.undo-button-container button:not(:disabled)');
      if (btn) {
        btn.click();
        return true;
      }
      return dispatchExcalidrawKey(container, { key: 'z', code: 'KeyZ', keyCode: 90, ctrlOrCmd: true });
    },
    triggerRedo() {
      const btn = container.querySelector('.redo-button-container button:not(:disabled)');
      if (btn) {
        btn.click();
        return true;
      }
      return dispatchExcalidrawKey(container, { key: 'z', code: 'KeyZ', keyCode: 90, ctrlOrCmd: true, shiftKey: true });
    },
    duplicateSelected() {
      return dispatchExcalidrawKey(container, { key: 'd', code: 'KeyD', keyCode: 68, ctrlOrCmd: true });
    },
    deleteSelected() {
      return dispatchExcalidrawKey(container, { key: 'Delete', code: 'Delete', keyCode: 46 });
    },
    toggleGroupSelected() {
      const api = getSafeApi();
      if (!api) return false;
      const appState = api.getAppState?.() || {};
      const selectedElements = api.getSceneElements().filter((el) => !el.isDeleted && appState.selectedElementIds?.[el.id]);
      const { canGroup, canUngroup } = computeSelectionGrouping(selectedElements, appState);
      if (canUngroup && !canGroup) {
        return dispatchExcalidrawKey(container, { key: 'G', code: 'KeyG', keyCode: 71, ctrlOrCmd: true, shiftKey: true });
      }
      if (canGroup) {
        return dispatchExcalidrawKey(container, { key: 'g', code: 'KeyG', keyCode: 71, ctrlOrCmd: true });
      }
      return false;
    },
    ensureElementVisible(elementId, opts) {
      return ensureElementVisible(getSafeApi(), elementId, opts);
    },
    fitToContent(target, opts) {
      return fitViewportToContent(getSafeApi(), target, opts);
    },
    scrollToContent(target, opts) {
      return fitViewportToContent(getSafeApi(), target, opts);
    },
    resetZoom() {
      return resetViewportZoom(getSafeApi());
    },
    appendConnectedNode(sourceId, nodeOptions) {
      return appendConnectedNode(getSafeApi(), sourceId, nodeOptions);
    },
    exportSceneWebpBase64() {
      return exportSceneWebpBase64(getSafeApi());
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      const currentRoot = root;
      root = null;
      currentRoot?.unmount();
    },
  };
}
