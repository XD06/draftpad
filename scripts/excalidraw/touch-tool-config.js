/**
 * Excalidraw 触屏工具一体化配置菜单的元数据结构与调色板常量（纯 JS，零 DOM/React 依赖）：
 * 为 TouchToolConfigPopover 与单元测试提供一致的工具名称、分组切换选项、默认调色板与按工具裁剪的配置区描述，
 * 避免切换颜色、线宽、压感、斜度与箭头形态时需要在多个原生按钮之间反复点击。
 */

export const TOOL_LABELS = {
  freedraw: '自由书写',
  autoshape: '自动形状',
  rectangle: '矩形',
  diamond: '菱形',
  ellipse: '椭圆',
  arrow: '箭头',
  line: '线条',
  text: '文字',
  stickynote: '便签',
  bucketfill: '油漆桶填充',
  frame: '画框',
};

export const TOOL_GROUP_OPTIONS = [
  [
    { type: 'freedraw', label: '自由书写' },
    { type: 'autoshape', label: '自动形状' },
  ],
  [
    { type: 'rectangle', label: '矩形' },
    { type: 'diamond', label: '菱形' },
    { type: 'ellipse', label: '椭圆' },
  ],
  [
    { type: 'arrow', label: '箭头' },
    { type: 'line', label: '线条' },
  ],
];

export const STROKE_COLOR_SWATCHES = [
  '#1e1e1e',
  '#e03131',
  '#2f9e44',
  '#1971c2',
  '#f08c00',
  '#6741d9',
  '#0c8599',
  '#868e96',
];

export const BACKGROUND_COLOR_SWATCHES = [
  'transparent',
  '#ffc9c9',
  '#b2f2bb',
  '#a5d8ff',
  '#ffec99',
  '#eebefa',
  '#e9ecef',
  '#ffffff',
];

export const BUCKETFILL_COLOR_SWATCHES = BACKGROUND_COLOR_SWATCHES.filter((c) => c !== 'transparent');

export function getToolGroupOptions(toolType) {
  return TOOL_GROUP_OPTIONS.find((group) => group.some((item) => item.type === toolType)) || null;
}

export function getToolConfigSchema(toolType) {
  switch (toolType) {
    case 'freedraw':
      return {
        label: TOOL_LABELS.freedraw,
        groupOptions: getToolGroupOptions('freedraw'),
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: true,
        strokeWidth: true,
        pressure: true,
        strokeStyle: false,
        roughness: false,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        smartSnap: true,
        colorMode: 'standard',
      };
    case 'autoshape':
      return {
        label: TOOL_LABELS.autoshape,
        groupOptions: getToolGroupOptions('autoshape'),
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: true,
        strokeWidth: true,
        pressure: false,
        strokeStyle: true,
        roughness: true,
        roundness: true,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        smartSnap: true,
        colorMode: 'standard',
      };
    case 'rectangle':
    case 'diamond':
      return {
        label: TOOL_LABELS[toolType],
        groupOptions: getToolGroupOptions(toolType),
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: true,
        strokeWidth: true,
        pressure: false,
        strokeStyle: true,
        roughness: true,
        roundness: true,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        colorMode: 'standard',
      };
    case 'ellipse':
      return {
        label: TOOL_LABELS.ellipse,
        groupOptions: getToolGroupOptions('ellipse'),
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: true,
        strokeWidth: true,
        pressure: false,
        strokeStyle: true,
        roughness: true,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        colorMode: 'standard',
      };
    case 'arrow':
      return {
        label: TOOL_LABELS.arrow,
        groupOptions: getToolGroupOptions('arrow'),
        strokeColor: true,
        backgroundColor: false,
        allowTransparentBg: false,
        fillStyle: false,
        strokeWidth: true,
        pressure: false,
        strokeStyle: true,
        roughness: true,
        roundness: false,
        arrowType: true,
        arrowheads: true,
        text: false,
        opacity: true,
        smartSnap: true,
        colorMode: 'standard',
      };
    case 'line':
      return {
        label: TOOL_LABELS.line,
        groupOptions: getToolGroupOptions('line'),
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: true,
        strokeWidth: true,
        pressure: false,
        strokeStyle: true,
        roughness: true,
        roundness: true,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        smartSnap: true,
        colorMode: 'standard',
      };
    case 'text':
      return {
        label: TOOL_LABELS.text,
        groupOptions: null,
        strokeColor: true,
        backgroundColor: false,
        allowTransparentBg: false,
        fillStyle: false,
        strokeWidth: false,
        pressure: false,
        strokeStyle: false,
        roughness: false,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: true,
        opacity: true,
        colorMode: 'standard',
      };
    case 'stickynote':
      return {
        label: TOOL_LABELS.stickynote,
        groupOptions: null,
        strokeColor: true,
        backgroundColor: true,
        allowTransparentBg: true,
        fillStyle: false,
        strokeWidth: false,
        pressure: false,
        strokeStyle: false,
        roughness: false,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        colorMode: 'stickynote',
      };
    case 'bucketfill':
      return {
        label: TOOL_LABELS.bucketfill,
        groupOptions: null,
        strokeColor: false,
        backgroundColor: true,
        allowTransparentBg: false,
        fillStyle: false,
        strokeWidth: false,
        pressure: false,
        strokeStyle: false,
        roughness: false,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        colorMode: 'standard',
      };
    case 'frame':
      return {
        label: TOOL_LABELS.frame,
        groupOptions: null,
        strokeColor: true,
        backgroundColor: false,
        allowTransparentBg: false,
        fillStyle: false,
        strokeWidth: false,
        pressure: false,
        strokeStyle: false,
        roughness: false,
        roundness: false,
        arrowType: false,
        arrowheads: false,
        text: false,
        opacity: true,
        colorMode: 'standard',
      };
    default:
      return null;
  }
}
