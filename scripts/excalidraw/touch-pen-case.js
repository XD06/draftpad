/**
 * DumbPad Stage 0 移动端 / 平板端拟真文具笔盒图标生成器：
 * 为 15 个触屏绘图工具生成离线自包含 3D 渐变文具 SVG data URI 与动态墨水遮罩（零外网请求），
 * 纯 CSS ::before / ::after 注入，严禁改动桌面端原生样式及 React 自管 DOM。
 */

export const PEN_CASE_TOOL_KEYS = [
  'hand',
  'selection',
  'lasso',
  'freedraw',
  'autoshape',
  'eraser',
  'rectangle',
  'diamond',
  'ellipse',
  'arrow',
  'line',
  'bucketfill',
  'laser',
  'text',
  'stickynote',
  'image',
  'frame',
];

export const PEN_CASE_COMPOSITE_KEYS = ['shapes'];

export const PEN_CASE_GROUP_OVERRIDES = [
  { attr: 'data-dp-pen-subtool', value: 'autoshape', testid: 'toolbar-freedraw', iconKey: 'autoshape' },
  { attr: 'data-dp-select-subtool', value: 'lasso', testid: 'toolbar-selection', iconKey: 'lasso' },
  { attr: 'data-dp-shape-subtool', value: 'shapes', testid: 'toolbar-rectangle', iconKey: 'shapes' },
  { attr: 'data-dp-shape-subtool', value: 'diamond', testid: 'toolbar-rectangle', iconKey: 'diamond' },
  { attr: 'data-dp-shape-subtool', value: 'ellipse', testid: 'toolbar-rectangle', iconKey: 'ellipse' },
  { attr: 'data-dp-arrow-subtool', value: 'line', testid: 'toolbar-arrow', iconKey: 'line' },
];

const USER_SHAPES_GROUP_PATHS =
  "<g transform='translate(9.3 12.1) scale(0.0172)' stroke='#000' stroke-width='28' stroke-linejoin='round'>"
  + "<path d='M931.414 838.293H417.067c-7.573 0-14.613-4.053-18.453-10.667s-3.84-14.72 0-21.333l257.173-445.44c3.84-6.613 10.88-10.667 18.453-10.667s14.613 4.053 18.453 10.667l257.173 445.44a21.192 21.192 0 0 1 0 21.333c-3.733 6.613-10.773 10.667-18.453 10.667z m-477.333-42.666h440.427l-220.267-381.44-220.16 381.44z'/>"
  + "<path d='M864.321 159.787c-50.773-50.773-118.293-78.72-190.08-78.72s-139.307 27.947-190.08 78.72c-50.773 50.773-78.72 118.293-78.72 190.08 0 13.227 0.96 26.347 2.773 39.147h-220.48c-70.72 0-128.213 57.493-128.213 128.213v311.04c0 70.72 57.493 128.213 128.213 128.213h311.04c70.72 0 128.213-57.493 128.213-128.213v-213.76c15.467 2.773 31.253 4.16 47.253 4.16 71.787 0 139.307-27.947 190.08-78.72 50.773-50.773 78.72-118.293 78.72-190.08s-27.947-139.307-78.72-190.08z m-280 668.48c0 47.147-38.4 85.547-85.547 85.547h-311.04c-47.147 0-85.547-38.4-85.547-85.547v-311.04c0-47.147 38.4-85.547 85.547-85.547h230.4c12.907 40.427 35.307 77.44 66.133 108.267 28.8 28.8 62.933 50.24 100.16 63.36v224.96z m0-270.934c-55.147-24-98.987-69.333-120.853-125.653h35.307c47.147 0 85.547 38.4 85.547 85.547v40.107zM674.241 576c-16.213 0-32-1.707-47.253-5.013v-53.76c0-70.72-57.493-128.213-128.213-128.213h-47.253a225.452 225.452 0 0 1-3.413-39.147c0-124.693 101.44-226.133 226.133-226.133s226.133 101.44 226.133 226.133S798.935 576 674.242 576z'/>"
  + '</g>';

const INK_MASK_PATHS = {
  freedraw: "<path d='M18 5.2L15.1 13.6Q18 14.3 20.9 13.6Z'/><rect x='11.2' y='21.5' width='13.6' height='2.2' rx='0.6'/>",
  autoshape: "<path d='M18 5.2L16.3 12.2H19.7Z'/><rect x='11.2' y='21.8' width='13.6' height='2.2' rx='0.6'/><path d='M28 5.5L29 8.2L31.7 9.2L29 10.2L28 12.9L27 10.2L24.3 9.2L27 8.2Z'/>",
  shapes: `${USER_SHAPES_GROUP_PATHS}<rect x='12.5' y='8.8' width='11' height='1.6' rx='0.8'/>`,
  rectangle: "<rect x='11.8' y='13.2' width='12.4' height='12.4' rx='2.2' fill='none' stroke='#000' stroke-width='2.1'/><rect x='12.5' y='8.8' width='11' height='1.6' rx='0.8'/>",
  diamond: "<path d='M18 11.8L25.4 19.2L18 26.6L10.6 19.2Z' fill='none' stroke='#000' stroke-width='2.1' stroke-linejoin='round'/><rect x='12.5' y='8.8' width='11' height='1.6' rx='0.8'/>",
  ellipse: "<circle cx='18' cy='19.4' r='6.6' fill='none' stroke='#000' stroke-width='2.1'/><rect x='12.5' y='8.8' width='11' height='1.6' rx='0.8'/>",
  arrow: "<path d='M18 27.5V12.5' fill='none' stroke='#000' stroke-width='2.4' stroke-linecap='round'/><path d='M13.2 16.8L18 11.4L22.8 16.8' fill='none' stroke='#000' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/><rect x='12.5' y='8.2' width='11' height='1.5' rx='0.75'/>",
  line: "<line x1='20.5' y1='10.5' x2='20.5' y2='33' stroke='#000' stroke-width='2.2' stroke-linecap='round'/><rect x='14' y='7.2' width='9.5' height='1.6' rx='0.8'/>",
  bucketfill: "<path d='M22.8 20.6C25.5 22.8 28.4 26.1 28.4 29.1C28.4 31.4 26.7 33.1 24.7 33.1C22.7 33.1 21.1 31.4 21.1 29.1C21.1 26.5 23.2 23.6 22.8 20.6Z'/><path d='M28.2 35.1C29.5 36.8 30.8 38.4 30.8 39.8C30.8 41.2 29.7 42.3 28.3 42.3C26.9 42.3 25.8 41.2 25.8 39.8C25.8 38.4 27 36.8 28.2 35.1Z'/>",
  text: "<path d='M18 13.5L13.4 25.5H15.5L16.5 22.8H19.5L20.5 25.5H22.6L18 13.5ZM17.1 21L18 18.2L18.9 21H17.1Z'/><rect x='12.2' y='28' width='11.6' height='2.2' rx='1.1'/>",
  stickynote: "<path fill-rule='evenodd' d='M6.5 15.2Q6.5 12.5 9.2 12.5H26.8Q29.5 12.5 29.5 15.2V28.8L22.8 35.5H9.2Q6.5 35.5 6.5 32.8ZM10.4 18.8H25.6V20.2H10.4ZM10.4 23.2H23.2V24.6H10.4ZM10.4 27.6H19V29H10.4Z' opacity='0.92'/>",
};

const PEN_CASE_SURFACE_SELECTORS = [
  '.dp-excalidraw-shell[data-dp-touch-surface="phone"]',
  '.dp-excalidraw-shell[data-dp-touch-surface="tablet"]',
];

const PEN_CASE_CONTAINERS = ['.mobile-toolbar', '.App-toolbar', '.tool-popover-content'];

/**
 * 将内联 SVG 字符串无损转义为离线 CSS data URI（零外网 URL 依赖）。
 */
export function encodeSvgDataUri(svg) {
  const normalized = String(svg || '')
    .trim()
    .replace(/\r?\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/"/g, "'");
  const encoded = normalized
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/\{/g, '%7B')
    .replace(/\}/g, '%7D');
  return `data:image/svg+xml,${encoded}`;
}

function getPalette(theme) {
  const isDark = theme === 'dark';
  return {
    isDark,
    barrelLight: isDark ? '#7b829c' : '#ffffff',
    barrelMid: isDark ? '#585e75' : '#eef1f6',
    barrelDark: isDark ? '#3b3f52' : '#d2d8e4',
    barrelStroke: isDark ? '#9aa1bd' : '#aeb7c6',
    metalLight: isDark ? '#eef2fc' : '#fafbfe',
    metalMid: isDark ? '#b0b8cf' : '#c6cddb',
    metalDark: isDark ? '#666e85' : '#8d96a8',
    cardTop: isDark ? '#646b84' : '#ffffff',
    cardBottom: isDark ? '#43485c' : '#e6ebf3',
    cardBorder: isDark ? '#939bb8' : '#b7c0d0',
    lineMute: isDark ? '#abb2c8' : '#8d97aa',
    eraserSleeveTop: isDark ? '#6d738c' : '#fdfefe',
    eraserSleeveBottom: isDark ? '#454a5e' : '#dde3ee',
    eraserRubberTop: isDark ? '#ffa1af' : '#ffb8c2',
    eraserRubberMid: isDark ? '#f06d80' : '#f27889',
    eraserRubberSide: isDark ? '#c94c5f' : '#d8556a',
    rulerTop: isDark ? '#6d748d' : '#fcfdff',
    rulerBottom: isDark ? '#464c60' : '#dfe5ef',
    cursorFill: isDark ? '#f1f3fa' : '#3a3f4f',
    cursorInner: isDark ? '#ffffff' : '#656c80',
    cursorRim: isDark ? '#8b92ab' : '#1f232e',
  };
}

/**
 * 为指定工具与明暗主题生成垂直拟真文具 SVG（viewBox="0 0 36 48"）。
 */
export function buildPenCaseIconSvg(toolKey, theme = 'light') {
  const p = getPalette(theme);
  let body = '';

  switch (toolKey) {
    case 'freedraw':
      body = `
        <defs>
          <linearGradient id='gb' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.barrelMid}'/>
            <stop offset='32%' stop-color='${p.barrelLight}'/>
            <stop offset='78%' stop-color='${p.barrelMid}'/>
            <stop offset='100%' stop-color='${p.barrelDark}'/>
          </linearGradient>
          <linearGradient id='gm' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.metalDark}'/>
            <stop offset='35%' stop-color='${p.metalLight}'/>
            <stop offset='75%' stop-color='${p.metalMid}'/>
            <stop offset='100%' stop-color='${p.metalDark}'/>
          </linearGradient>
        </defs>
        <path d='M18 4.8L22.2 14.5L21.5 21H14.5L13.8 14.5Z' fill='url(%23gm)' stroke='${p.metalDark}' stroke-width='0.7'/>
        <line x1='18' y1='5.4' x2='18' y2='13.6' stroke='${p.metalDark}' stroke-width='0.85' stroke-linecap='round'/>
        <circle cx='18' cy='14.2' r='1.1' fill='${p.metalDark}'/>
        <rect x='11.2' y='20.8' width='13.6' height='3.5' rx='1' fill='url(%23gm)'/>
        <path d='M10.4 24.3H25.6L26.2 48H9.8Z' fill='url(%23gb)' stroke='${p.barrelStroke}' stroke-width='0.8'/>
        <rect x='13.2' y='26' width='2.1' height='20' rx='1' fill='#ffffff' opacity='${p.isDark ? '0.16' : '0.65'}'/>
      `;
      break;

    case 'autoshape':
      body = `
        <defs>
          <linearGradient id='ga' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.isDark ? '#67699c' : '#ecebff'}'/>
            <stop offset='35%' stop-color='${p.isDark ? '#8689c2' : '#ffffff'}'/>
            <stop offset='80%' stop-color='${p.isDark ? '#5d6091' : '#dfddfa'}'/>
            <stop offset='100%' stop-color='${p.isDark ? '#41436e' : '#c6c3ec'}'/>
          </linearGradient>
          <linearGradient id='gm' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.metalDark}'/>
            <stop offset='38%' stop-color='${p.metalLight}'/>
            <stop offset='100%' stop-color='${p.metalDark}'/>
          </linearGradient>
        </defs>
        <path d='M18 4.8L21.4 13.8L22.5 20.8H13.5L14.6 13.8Z' fill='url(%23gm)' stroke='${p.metalDark}' stroke-width='0.7'/>
        <rect x='11.2' y='20.8' width='13.6' height='3.8' rx='1' fill='url(%23gm)'/>
        <path d='M10.4 24.6H25.6L26.2 48H9.8Z' fill='url(%23ga)' stroke='${p.isDark ? '#a0a3d8' : '#b2afe0'}' stroke-width='0.8'/>
        <line x1='15.2' y1='25' x2='15.2' y2='47.5' stroke='#ffffff' stroke-width='1.5' opacity='${p.isDark ? '0.18' : '0.7'}'/>
        <path d='M28 5.5L29 8.2L31.7 9.2L29 10.2L28 12.9L27 10.2L24.3 9.2L27 8.2Z' fill='${p.isDark ? '#a8a5ff' : '#6965db'}' opacity='0.35'/>
      `;
      break;

    case 'eraser':
      body = `
        <defs>
          <linearGradient id='ger' x1='0' y1='0' x2='1' y2='0.2'>
            <stop offset='0%' stop-color='${p.isDark ? '#eef1f8' : '#ffffff'}'/>
            <stop offset='72%' stop-color='${p.isDark ? '#d8deec' : '#f5f7fb'}'/>
            <stop offset='100%' stop-color='${p.isDark ? '#bfc7da' : '#e6ebf3'}'/>
          </linearGradient>
          <linearGradient id='ges' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.isDark ? '#6ba8fb' : '#63a4ff'}'/>
            <stop offset='50%' stop-color='${p.isDark ? '#4d90f5' : '#4a8ef2'}'/>
            <stop offset='100%' stop-color='${p.isDark ? '#3a78dc' : '#357ae0'}'/>
          </linearGradient>
        </defs>
        <path d='M7.4 11.2Q7.4 7.8 10.8 7.8H25.2Q28.6 7.8 28.6 11.2V22.8H7.4Z' fill='url(#ger)' stroke='${p.cardBorder}' stroke-width='0.85' stroke-linejoin='round'/>
        <path d='M10.2 10.2H25.8' stroke='#ffffff' stroke-width='1.3' stroke-linecap='round' opacity='${p.isDark ? '0.45' : '0.9'}'/>
        <path d='M7.4 22.4H28.6V48H7.4Z' fill='url(#ges)' stroke='${p.isDark ? '#7db3ff' : '#3b82f6'}' stroke-width='0.8'/>
        <line x1='7.8' y1='22.9' x2='28.2' y2='22.9' stroke='#ffffff' stroke-width='0.8' opacity='0.4'/>
        <rect x='7.8' y='27.2' width='20.4' height='2.2' fill='#ffffff' opacity='0.88'/>
        <rect x='9.8' y='24' width='2' height='22.5' rx='1' fill='#ffffff' opacity='0.22'/>
      `;
      break;

    case 'hand':
      body = `
        <defs>
          <linearGradient id='ghd' x1='0' y1='0' x2='0' y2='1'>
            <stop offset='0%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <rect x='5' y='8' width='26' height='36' rx='13' fill='url(%23ghd)' stroke='${p.cardBorder}' stroke-width='0.9'/>
        <path d='M12.4 23.5V16.8a1.2 1.2 0 0 1 2.4 0v5.1m0-7.2a1.2 1.2 0 0 1 2.4 0v7.2m0-7.9a1.2 1.2 0 0 1 2.4 0v7.9m0-5.4a1.2 1.2 0 0 1 2.4 0v7.2c0 3.7-2.4 6.5-5.7 6.5-2.6 0-4.4-1.5-5.5-3.8l-1.5-3a1.2 1.2 0 0 1 2.1-1.1l1.4 2.1Z' fill='none' stroke='${p.cursorFill}' stroke-width='1.65' stroke-linecap='round' stroke-linejoin='round'/>
      `;
      break;

    case 'selection':
      body = `
        <defs>
          <linearGradient id='gsel' x1='0' y1='0' x2='1' y2='1'>
            <stop offset='0%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <rect x='5.5' y='8.5' width='25' height='35' rx='9' fill='url(%23gsel)' stroke='${p.cardBorder}' stroke-width='0.9'/>
        <path d='M13.5 14.2L24.5 23.6L19.4 24.4L21.9 30L19.7 31L17.2 25.4L13.5 28.8Z' fill='${p.cursorFill}' stroke='${p.cursorRim}' stroke-width='0.9' stroke-linejoin='round'/>
        <path d='M14.7 16.5L14.7 26.2L17.6 23.6' fill='none' stroke='${p.cursorInner}' stroke-width='1' stroke-linecap='round' opacity='0.5'/>
      `;
      break;

    case 'lasso':
      body = `
        <defs>
          <linearGradient id='glas' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.barrelDark}'/>
            <stop offset='35%' stop-color='${p.barrelLight}'/>
            <stop offset='100%' stop-color='${p.barrelDark}'/>
          </linearGradient>
        </defs>
        <ellipse cx='18' cy='16.5' rx='9.5' ry='6.5' fill='none' stroke='${p.cursorFill}' stroke-width='1.8' stroke-dasharray='3.2 2.4' stroke-linecap='round'/>
        <circle cx='18' cy='23' r='2.1' fill='${p.metalMid}' stroke='${p.metalDark}' stroke-width='0.8'/>
        <path d='M13 26.5H23L23.8 48H12.2Z' fill='url(%23glas)' stroke='${p.barrelStroke}' stroke-width='0.8'/>
        <rect x='14.4' y='28' width='1.8' height='18' rx='0.9' fill='#ffffff' opacity='${p.isDark ? '0.16' : '0.65'}'/>
      `;
      break;

    case 'shapes':
    case 'rectangle':
    case 'diamond':
    case 'ellipse':
      body = `
        <defs>
          <linearGradient id='gcard' x1='0' y1='0' x2='0.2' y2='1'>
            <stop offset='0%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <path d='M7.5 11.5Q7.5 7.5 11.5 7.5H24.5Q28.5 7.5 28.5 11.5V48H7.5Z' fill='url(%23gcard)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <path d='M10.2 10.5H25.8' stroke='#ffffff' stroke-width='1.2' opacity='${p.isDark ? '0.18' : '0.8'}' stroke-linecap='round'/>
      `;
      break;

    case 'arrow':
      body = `
        <defs>
          <linearGradient id='garr' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.cardBottom}'/>
            <stop offset='35%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <path d='M8.5 11Q8.5 7 12.5 7H23.5Q27.5 7 27.5 11V48H8.5Z' fill='url(%23garr)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <rect x='11.2' y='11.2' width='2' height='34' rx='1' fill='#ffffff' opacity='${p.isDark ? '0.14' : '0.7'}'/>
      `;
      break;

    case 'line':
      body = `
        <defs>
          <linearGradient id='grul' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.rulerTop}'/>
            <stop offset='65%' stop-color='${p.rulerBottom}'/>
            <stop offset='100%' stop-color='${p.barrelDark}'/>
          </linearGradient>
        </defs>
        <path d='M10.5 8Q10.5 5.6 12.9 5.6H23.1Q25.5 5.6 25.5 8V48H10.5Z' fill='url(%23grul)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <path d='M10.8 11.5H15.2M10.8 15.5H13.8M10.8 19.5H15.2M10.8 23.5H13.8M10.8 27.5H15.2M10.8 31.5H13.8M10.8 35.5H15.2M10.8 39.5H13.8' stroke='${p.lineMute}' stroke-width='1.1' stroke-linecap='round'/>
      `;
      break;

    case 'text':
      body = `
        <defs>
          <linearGradient id='gtxt' x1='0' y1='0' x2='0' y2='1'>
            <stop offset='0%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <path d='M7.5 12Q7.5 8.5 11 8.5H25Q28.5 8.5 28.5 12V48H7.5Z' fill='url(%23gtxt)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <rect x='10' y='11' width='16' height='21.5' rx='4' fill='${p.isDark ? '#272a36' : '#f4f6fb'}' stroke='${p.cardBorder}' stroke-width='0.7'/>
      `;
      break;

    case 'bucketfill':
      body = `
        <defs>
          <linearGradient id='gbf' x1='0' y1='0' x2='1' y2='0.4'>
            <stop offset='0%' stop-color='${p.isDark ? '#585e75' : '#ffffff'}'/>
            <stop offset='72%' stop-color='${p.isDark ? '#4a5064' : '#f8fafe'}'/>
            <stop offset='100%' stop-color='${p.isDark ? '#3d4254' : '#ebeff6'}'/>
          </linearGradient>
        </defs>
        <g transform='rotate(-26 16 25)'>
          <path d='M9.6 22.8C9.6 13.8 22.4 13.8 22.4 22.8' fill='none' stroke='${p.cardBorder}' stroke-width='1.2' stroke-linecap='round'/>
          <path d='M8.4 19.6H23.6L22.4 33.4Q22.1 35.6 19.9 35.6H12.1Q9.9 35.6 9.6 33.4Z' fill='url(#gbf)' stroke='${p.cardBorder}' stroke-width='0.9' stroke-linejoin='round'/>
          <ellipse cx='16' cy='19.6' rx='7.6' ry='2.5' fill='${p.isDark ? '#3a3f50' : '#ffffff'}' stroke='${p.cardBorder}' stroke-width='0.85'/>
          <line x1='11.2' y1='23' x2='11.9' y2='32.6' stroke='#ffffff' stroke-width='1.2' stroke-linecap='round' opacity='${p.isDark ? '0.18' : '0.85'}'/>
        </g>
      `;
      break;

    case 'laser':
      body = `
        <defs>
          <radialGradient id='glsr' cx='50%' cy='50%' r='50%'>
            <stop offset='0%' stop-color='#ff5a5a' stop-opacity='0.78'/>
            <stop offset='48%' stop-color='#ff8787' stop-opacity='0.34'/>
            <stop offset='100%' stop-color='#ff8787' stop-opacity='0'/>
          </radialGradient>
          <linearGradient id='glsb' x1='0' y1='0' x2='1' y2='0'>
            <stop offset='0%' stop-color='${p.isDark ? '#4d5368' : '#f7f9fc'}'/>
            <stop offset='38%' stop-color='${p.isDark ? '#5d637b' : '#ffffff'}'/>
            <stop offset='100%' stop-color='${p.isDark ? '#3f4457' : '#edf1f7'}'/>
          </linearGradient>
        </defs>
        <path d='M10.4 13Q10.4 7.8 15.6 7.8H20.4Q25.6 7.8 25.6 13V19.4H10.4Z' fill='${p.isDark ? '#545a70' : '#ffffff'}' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <circle cx='18' cy='13.4' r='5.6' fill='url(#glsr)'/>
        <circle cx='18' cy='13.4' r='2.1' fill='#ff5c5c' opacity='0.9'/>
        <circle cx='17.3' cy='12.7' r='0.7' fill='#ffffff' opacity='0.85'/>
        <path d='M9.8 19.6Q9.8 18.2 11.2 18.2H24.8Q26.2 18.2 26.2 19.6V48H9.8Z' fill='url(#glsb)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <line x1='10.4' y1='21.8' x2='25.6' y2='21.8' stroke='${p.cardBorder}' stroke-width='0.7' opacity='0.65'/>
        <path d='M15.4 28.4a4.2 4.2 0 1 0 5.2 0M18 26.4V30.6' fill='none' stroke='${p.lineMute}' stroke-width='1.25' stroke-linecap='round' opacity='0.85'/>
        <rect x='12.4' y='23.4' width='1.8' height='22.6' rx='0.9' fill='#ffffff' opacity='${p.isDark ? '0.16' : '0.8'}'/>
      `;
      break;

    case 'stickynote':
      body = `
        <path d='M6.5 15.2Q6.5 12.5 9.2 12.5H26.8Q29.5 12.5 29.5 15.2V28.8L22.8 35.5H9.2Q6.5 35.5 6.5 32.8Z' fill='${p.isDark ? '#4a4630' : '#fff9db'}' stroke='${p.cardBorder}' stroke-width='0.9' stroke-linejoin='round'/>
        <path d='M10.4 19.5H25.6M10.4 23.9H23.2M10.4 28.3H19' stroke='${p.lineMute}' stroke-width='1.2' stroke-linecap='round' opacity='0.7'/>
        <path d='M22.8 35.5V30.4Q22.8 28.8 24.4 28.8H29.5Z' fill='${p.isDark ? '#8b7b38' : '#e9d88b'}' stroke='${p.cardBorder}' stroke-width='0.75' stroke-linejoin='round'/>
      `;
      break;

    case 'image':
      body = `
        <defs>
          <linearGradient id='gsky' x1='0' y1='0' x2='0' y2='1'>
            <stop offset='0%' stop-color='#74c0fc'/>
            <stop offset='100%' stop-color='#d0ebff'/>
          </linearGradient>
        </defs>
        <g transform='rotate(-4 18 27)'>
          <rect x='6.5' y='10' width='23' height='28' rx='3.2' fill='${p.cardTop}' stroke='${p.cardBorder}' stroke-width='0.9'/>
          <rect x='9' y='12.6' width='18' height='15.5' rx='1.5' fill='url(%23gsky)'/>
          <circle cx='22.5' cy='16.8' r='2.1' fill='#ffe066'/>
          <path d='M9 28.1L14.5 20.8L18.8 25.4L21.8 22.2L27 28.1Z' fill='#38a169'/>
        </g>
      `;
      break;

    case 'frame':
      body = `
        <defs>
          <linearGradient id='gfr' x1='0' y1='0' x2='0' y2='1'>
            <stop offset='0%' stop-color='${p.cardTop}'/>
            <stop offset='100%' stop-color='${p.cardBottom}'/>
          </linearGradient>
        </defs>
        <path d='M7.5 11.5Q7.5 8 11 8H25Q28.5 8 28.5 11.5V48H7.5Z' fill='url(%23gfr)' stroke='${p.cardBorder}' stroke-width='0.85'/>
        <path d='M12 16.5V13.5H15M21 13.5H24V16.5M12 24.5V27.5H15M21 27.5H24V24.5' fill='none' stroke='${p.cursorFill}' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/>
        <rect x='14.5' y='16' width='7' height='9' rx='1' fill='none' stroke='${p.lineMute}' stroke-width='1' stroke-dasharray='2 1.5'/>
      `;
      break;

    default:
      body = `<circle cx='18' cy='24' r='8' fill='${p.barrelMid}' stroke='${p.barrelStroke}'/>`;
      break;
  }

  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 36 48'>${body}</svg>`;
}

/**
 * 为支持墨水或便签着色的工具生成纯黑透明遮罩 SVG（供 CSS mask-image 动态染色）；固定材质工具返回 null。
 */
export function buildPenCaseInkMaskSvg(toolKey) {
  const path = INK_MASK_PATHS[toolKey];
  if (!path) return null;
  return `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 36 48' fill='#000'>${path}</svg>`;
}

function parseHexLuminance(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim();
  if (!/^#[0-9a-f]{6}$/i.test(clean)) return null;
  const r = parseInt(clean.slice(1, 3), 16) / 255;
  const g = parseInt(clean.slice(3, 5), 16) / 255;
  const b = parseInt(clean.slice(5, 7), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * 解析触屏工具条文具笔尖应呈现的高对比度有效墨水颜色，防止深色主题黑字或浅色主题白字隐身。
 */
export function resolveEffectiveInkColor(appState = {}, activeToolType = 'freedraw', theme = 'light') {
  const raw = activeToolType === 'stickynote'
    ? (appState?.currentItemStickynoteStrokeColor || appState?.currentItemStrokeColor)
    : appState?.currentItemStrokeColor;
  const clean = typeof raw === 'string' && raw.trim() && raw !== 'transparent' ? raw.trim() : '#1e1e1e';
  const lum = parseHexLuminance(clean);
  if (theme === 'dark') {
    if (lum !== null && lum < 0.22) return '#d8dae8';
    return clean;
  }
  if (lum !== null && lum > 0.92) return '#495057';
  return clean;
}

/**
 * 解析当前工具的填充底色，供触屏色标反馈使用。
 */
export function resolveEffectiveFillColor(appState = {}, activeToolType = 'rectangle') {
  const raw = activeToolType === 'stickynote'
    ? appState?.currentItemStickynoteBackgroundColor
    : appState?.currentItemBackgroundColor;
  if (typeof raw === 'string' && raw.trim() && raw !== 'transparent') {
    return raw.trim();
  }
  return activeToolType === 'stickynote' ? '#fff3bf' : '#74c0fc';
}

/**
 * 解析便签按钮的纸面高亮底色。
 */
export function resolveEffectiveStickyColor(appState = {}, theme = 'light') {
  const raw = appState?.currentItemStickynoteBackgroundColor;
  if (typeof raw === 'string' && raw.trim() && raw !== 'transparent') {
    return raw.trim();
  }
  return theme === 'dark' ? '#e8c966' : '#fff3bf';
}

function buildToolIconRule(surfaceSelector, testid, iconKey, theme) {
  const baseUri = encodeSvgDataUri(buildPenCaseIconSvg(iconKey, theme));
  const maskSvg = buildPenCaseInkMaskSvg(iconKey);
  const rules = [];
  for (const container of PEN_CASE_CONTAINERS) {
    const baseTarget = `${surfaceSelector} ${container} .ToolIcon[data-testid="${testid}"] .ToolIcon__icon`;
    rules.push(`${baseTarget}::before{background-image:url("${baseUri}");}`);
    if (maskSvg) {
      const maskUri = encodeSvgDataUri(maskSvg);
      const colorVar = iconKey === 'stickynote'
        ? 'var(--dp-sticky-color,#fff3bf)'
        : iconKey === 'bucketfill'
          ? 'var(--dp-fill-color,#74c0fc)'
          : 'var(--dp-ink-color,#1e1e1e)';
      rules.push(
        `${baseTarget}::after{background-color:${colorVar};-webkit-mask-image:url("${maskUri}");mask-image:url("${maskUri}");}`
      );
    } else {
      rules.push(`${baseTarget}::after{display:none;content:none;}`);
    }
  }
  return rules.join('\n');
}

function buildGroupOverrideRule(surfaceSelector, override, theme) {
  const baseUri = encodeSvgDataUri(buildPenCaseIconSvg(override.iconKey, theme));
  const maskSvg = buildPenCaseInkMaskSvg(override.iconKey);
  const scopedAttr = `[${override.attr}="${override.value}"]`;
  const rules = [];
  for (const container of ['.mobile-toolbar', '.App-toolbar']) {
    const target = `${surfaceSelector}${scopedAttr} ${container} .dumbpad-tool-group-trigger.ToolIcon[data-testid="${override.testid}"] .ToolIcon__icon`;
    rules.push(`${target}::before{background-image:url("${baseUri}");}`);
    if (maskSvg) {
      const maskUri = encodeSvgDataUri(maskSvg);
      rules.push(
        `${target}::after{display:block;content:"";background-color:var(--dp-ink-color,#1e1e1e);-webkit-mask-image:url("${maskUri}");mask-image:url("${maskUri}");}`
      );
    } else {
      rules.push(`${target}::after{display:none;content:none;}`);
    }
  }
  return rules.join('\n');
}

/**
 * 生成仅作用域在手机与平板端（data-dp-touch-surface="phone" / "tablet"）的拟真笔盒图标 CSS 文本。
 */
export function buildPenCaseStylesheet() {
  const lines = [];
  for (const theme of ['light', 'dark']) {
    const themeSuffix = theme === 'dark' ? '[data-dp-theme="dark"]' : '';
    for (const baseSurface of PEN_CASE_SURFACE_SELECTORS) {
      const surfaceSelector = `${baseSurface}${themeSuffix}`;
      for (const toolKey of PEN_CASE_TOOL_KEYS) {
        lines.push(buildToolIconRule(surfaceSelector, `toolbar-${toolKey}`, toolKey, theme));
      }
      for (const override of PEN_CASE_GROUP_OVERRIDES) {
        lines.push(buildGroupOverrideRule(surfaceSelector, override, theme));
      }
    }
  }
  return lines.join('\n');
}

/**
 * 向文档 <head> 幂等注入或更新 Stage 0 笔盒拟真图标样式表（不产生外网请求）。
 */
export function injectPenCaseIconStyles(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !doc.head) return null;
  let styleEl = doc.getElementById('dp-pen-case-icons');
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = 'dp-pen-case-icons';
    doc.head.appendChild(styleEl);
  }
  const nextCss = buildPenCaseStylesheet();
  if (styleEl.textContent !== nextCss) {
    styleEl.textContent = nextCss;
  }
  return styleEl;
}
