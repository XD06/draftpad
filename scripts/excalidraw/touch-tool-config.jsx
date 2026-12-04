/**
 * DumbPad Stage 0 移动端 / 平板端一体化工具配置浮窗组件：
 * 在再次点击当前激活工具时，将描边色、背景填充、线条粗细、压感、斜度与箭头形态等常用配置收拢在单一浮窗内，
 * 与官方桌面端零重合且不触碰任何外网资源。
 */

import React from 'react';
import { CONFIGURABLE_TOOL_TYPES } from './touch-tool-disclosure.js';
import {
  BACKGROUND_COLOR_SWATCHES,
  BUCKETFILL_COLOR_SWATCHES,
  STROKE_COLOR_SWATCHES,
  getToolConfigSchema,
} from './touch-tool-config.js';
import './touch-tool-panel.css';

const FILL_STYLE_OPTIONS = [
  { value: 'hachure', label: '斜线', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M5 13 13 5M5 19 19 5M11 19l8-8" /></svg> },
  { value: 'cross-hatch', label: '交叉线', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round"><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M5 12 12 5M5 19 19 5M12 19l7-7M5 12l7 7M5 5l14 14" /></svg> },
  { value: 'solid', label: '实心', svg: <svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.5"><rect x="4.5" y="4.5" width="15" height="15" rx="2" /></svg> },
];

const STROKE_WIDTH_OPTIONS = [
  { value: 'thin', label: '细', strokeWidth: 1.5 },
  { value: 'medium', label: '中', strokeWidth: 2.8 },
  { value: 'bold', label: '粗', strokeWidth: 4.5 },
];

const PRESSURE_OPTIONS = [
  { value: 'constant', label: '等宽', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round"><path d="M4 14c2.5-5 5-5 8 0s5.5 5 8 0" /></svg> },
  { value: 'variable', label: '压感', svg: <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.5 14.5C5.2 10 7.8 9.2 10.6 12.6c1.9 2.3 3.4 2.1 5.1-.5 1.1-1.7 2.4-2.1 4.8-.6l-.9 1.6c-1.5-.9-2.2-.8-3 .4-2 3.1-4.5 3.6-7.1.6C7.6 11.8 6.4 12.1 5.1 15.2l-1.6-.7Z" /></svg> },
];

const STROKE_STYLE_OPTIONS = [
  { value: 'solid', label: '实线', dash: undefined },
  { value: 'dashed', label: '虚线', dash: '4.5 3.5' },
  { value: 'dotted', label: '点线', dash: '1.5 3.5' },
];

const ROUGHNESS_OPTIONS = [
  { value: 0, label: '整洁', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round"><path d="M4 12h16" /></svg> },
  { value: 1, label: '手绘', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round"><path d="M4 12c3-2 5 2 8 0s5 2 8 0" /></svg> },
  { value: 2, label: '漫画', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d="M4 13l3-3 3 4 3-5 3 4 4-2" /></svg> },
];

const ROUNDNESS_OPTIONS = [
  { value: 'sharp', label: '直角', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="miter"><path d="M6 18V6h12" /></svg> },
  { value: 'round', label: '圆角', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M6 18V11a5 5 0 0 1 5-5h7" /></svg> },
];

const ARROW_TYPE_OPTIONS = [
  { value: 'sharp', label: '直线', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d="M4 17 19 7" /><path d="M13 6h6v6" /></svg> },
  { value: 'round', label: '弧线', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d="M4 17c3-8 9-10 15-10" /><path d="M14 4l5 3-3 5" /></svg> },
  { value: 'elbow', label: '折线', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round"><path d="M4 17h7V7h8" /><path d="M15 4l4 3-4 3" /></svg> },
];

const ARROWHEAD_OPTIONS = [
  { value: null, label: '无' },
  { value: 'arrow', label: '箭头' },
  { value: 'triangle', label: '三角' },
  { value: 'dot', label: '圆点' },
];

const FONT_FAMILY_OPTIONS = [
  { value: 5, label: '手写' },
  { value: 6, label: '无衬线' },
  { value: 7, label: '粗标' },
  { value: 8, label: '等宽' },
];

const FONT_SIZE_OPTIONS = [
  { value: 16, label: 'S' },
  { value: 20, label: 'M' },
  { value: 28, label: 'L' },
  { value: 36, label: 'XL' },
];

const TEXT_ALIGN_OPTIONS = [
  { value: 'left', label: '左对齐', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M4 6h16M4 12h10M4 18h14" /></svg> },
  { value: 'center', label: '居中', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M4 6h16M7 12h10M5 18h14" /></svg> },
  { value: 'right', label: '右对齐', svg: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><path d="M4 6h16M10 12h10M6 18h14" /></svg> },
];

function renderArrowheadPreview(kind, side) {
  if (!kind) {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
        <path d="M5 12h14" />
      </svg>
    );
  }
  const transform = side === 'start' ? 'translate(24 0) scale(-1 1)' : undefined;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <g transform={transform}>
        <path d="M4 12h13" />
        {kind === 'arrow' && <path d="M13 7l5 5-5 5" />}
        {kind === 'triangle' && <polygon points="13,7 19,12 13,17" fill="currentColor" />}
        {kind === 'dot' && <circle cx="17" cy="12" r="2.8" fill="currentColor" />}
      </g>
    </svg>
  );
}

function normalizeColorForInput(hex, fallback) {
  return typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex) ? hex : fallback;
}

export function TouchToolConfigPopover({
  open = false,
  formFactor = 'desktop',
  theme = 'light',
  activeToolType = 'selection',
  appState = {},
  smartSnapEnabled = true,
  onToggleSmartSnap,
  onUpdateAppState,
  onSwitchTool,
  onClose,
}) {
  if (!open || (formFactor !== 'phone' && formFactor !== 'tablet') || !CONFIGURABLE_TOOL_TYPES.has(activeToolType)) {
    return null;
  }
  const schema = getToolConfigSchema(activeToolType);
  if (!schema) return null;

  const isSticky = schema.colorMode === 'stickynote';
  const strokeKey = isSticky ? 'currentItemStickynoteStrokeColor' : 'currentItemStrokeColor';
  const bgKey = isSticky ? 'currentItemStickynoteBackgroundColor' : 'currentItemBackgroundColor';
  const strokeColor = appState[strokeKey] || '#1e1e1e';
  const backgroundColor = appState[bgKey] || (schema.allowTransparentBg ? 'transparent' : '#a5d8ff');
  const fillStyle = appState.currentItemFillStyle || 'hachure';
  const strokeWidthKey = appState.currentItemStrokeWidthKey || 'medium';
  const strokeVariability = appState.currentItemStrokeVariability || 'constant';
  const strokeStyle = appState.currentItemStrokeStyle || 'solid';
  const roughness = typeof appState.currentItemRoughness === 'number' ? appState.currentItemRoughness : 1;
  const roundness = appState.currentItemRoundness || 'round';
  const arrowType = appState.currentItemArrowType || 'round';
  const startArrowhead = appState.currentItemStartArrowhead ?? null;
  const endArrowhead = appState.currentItemEndArrowhead === undefined ? 'arrow' : appState.currentItemEndArrowhead;
  const fontFamily = appState.currentItemFontFamily ?? 5;
  const fontSize = appState.currentItemFontSize ?? 20;
  const textAlign = appState.currentItemTextAlign || 'left';
  const opacity = typeof appState.currentItemOpacity === 'number' ? appState.currentItemOpacity : 100;

  const bgSwatches = schema.allowTransparentBg ? BACKGROUND_COLOR_SWATCHES : BUCKETFILL_COLOR_SWATCHES;
  const stopEvent = (event) => event.stopPropagation();
  const patchState = (patch) => onUpdateAppState?.(patch);

  return (
    <div
      className="dp-tool-config-popover"
      data-testid="touch-tool-config-popover"
      data-tool={activeToolType}
      data-form-factor={formFactor}
      data-theme={theme}
      role="dialog"
      aria-label={`${schema.label}配置`}
      onPointerDown={stopEvent}
      onClick={stopEvent}
    >
      <div className="dp-tcp-header">
        {schema.groupOptions ? (
          <div className="dp-tcp-switcher" role="group" aria-label="子工具切换">
            {schema.groupOptions.map((item) => (
              <button
                key={item.type}
                type="button"
                className={`dp-tcp-switch-btn${activeToolType === item.type ? ' is-active' : ''}`}
                data-testid={`tool-config-subtool-${item.type}`}
                aria-pressed={activeToolType === item.type}
                onClick={() => onSwitchTool?.(item.type)}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="dp-tcp-title">{schema.label}</div>
        )}
        <button
          type="button"
          className="dp-tcp-close"
          data-testid="tool-config-close"
          aria-label="关闭配置弹窗"
          title="关闭"
          onClick={() => onClose?.()}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      {schema.strokeColor && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-label">描边颜色</div>
          <div className="dp-tcp-swatches">
            {STROKE_COLOR_SWATCHES.map((hex) => (
              <button
                key={hex}
                type="button"
                className={`dp-tcp-swatch${strokeColor.toLowerCase() === hex ? ' is-active' : ''}`}
                style={{ backgroundColor: hex }}
                data-testid={`tool-config-stroke-${hex}`}
                aria-label={`描边颜色 ${hex}`}
                aria-pressed={strokeColor.toLowerCase() === hex}
                onClick={() => patchState({ [strokeKey]: hex })}
              />
            ))}
            <label className="dp-tcp-swatch-custom" title="自定义描边颜色">
              <input
                type="color"
                aria-label="自定义描边颜色"
                value={normalizeColorForInput(strokeColor, '#1e1e1e')}
                onChange={(e) => patchState({ [strokeKey]: e.target.value })}
              />
            </label>
          </div>
        </div>
      )}

      {schema.backgroundColor && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-label">填充背景</div>
          <div className="dp-tcp-swatches">
            {bgSwatches.map((hex) => {
              const isTransparent = hex === 'transparent';
              const active = backgroundColor.toLowerCase() === hex;
              return (
                <button
                  key={hex}
                  type="button"
                  className={`dp-tcp-swatch${isTransparent ? ' dp-tcp-swatch--transparent' : ''}${active ? ' is-active' : ''}`}
                  style={isTransparent ? undefined : { backgroundColor: hex }}
                  data-testid={`tool-config-bg-${hex}`}
                  aria-label={isTransparent ? '透明背景' : `背景颜色 ${hex}`}
                  aria-pressed={active}
                  onClick={() => patchState({ [bgKey]: hex })}
                />
              );
            })}
            <label className="dp-tcp-swatch-custom" title="自定义背景颜色">
              <input
                type="color"
                aria-label="自定义背景颜色"
                value={normalizeColorForInput(backgroundColor, '#a5d8ff')}
                onChange={(e) => patchState({ [bgKey]: e.target.value })}
              />
            </label>
          </div>
        </div>
      )}

      {schema.fillStyle && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-label">填充样式</div>
          <div className="dp-tcp-pills">
            {FILL_STYLE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`dp-tcp-pill${fillStyle === opt.value ? ' is-active' : ''}`}
                data-testid={`tool-config-fill-${opt.value}`}
                title={opt.label}
                aria-label={opt.label}
                aria-pressed={fillStyle === opt.value}
                onClick={() => patchState({ currentItemFillStyle: opt.value })}
              >
                {opt.svg}
              </button>
            ))}
          </div>
        </div>
      )}

      {(schema.strokeWidth || schema.pressure) && (
        <div className={schema.strokeWidth && schema.pressure ? 'dp-tcp-grid-two' : undefined}>
          {schema.strokeWidth && (
            <div className="dp-tcp-section">
              <div className="dp-tcp-label">描边宽度</div>
              <div className="dp-tcp-pills">
                {STROKE_WIDTH_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${strokeWidthKey === opt.value ? ' is-active' : ''}`}
                    data-testid={`tool-config-width-${opt.value}`}
                    title={opt.label}
                    aria-label={`线宽 ${opt.label}`}
                    aria-pressed={strokeWidthKey === opt.value}
                    onClick={() => patchState({ currentItemStrokeWidthKey: opt.value })}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={opt.strokeWidth} strokeLinecap="round">
                      <path d="M5 12h14" />
                    </svg>
                  </button>
                ))}
              </div>
            </div>
          )}

          {schema.pressure && (
            <div className="dp-tcp-section">
              <div className="dp-tcp-label">压感</div>
              <div className="dp-tcp-pills">
                {PRESSURE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${strokeVariability === opt.value ? ' is-active' : ''}`}
                    data-testid={`tool-config-pressure-${opt.value}`}
                    title={opt.label}
                    aria-label={opt.label}
                    aria-pressed={strokeVariability === opt.value}
                    onClick={() => patchState({ currentItemStrokeVariability: opt.value })}
                  >
                    {opt.svg}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {(schema.strokeStyle || schema.roughness) && (
        <div className={schema.strokeStyle && schema.roughness ? 'dp-tcp-grid-two' : undefined}>
          {schema.strokeStyle && (
            <div className="dp-tcp-section">
              <div className="dp-tcp-label">边框样式</div>
              <div className="dp-tcp-pills">
                {STROKE_STYLE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${strokeStyle === opt.value ? ' is-active' : ''}`}
                    data-testid={`tool-config-stroke-style-${opt.value}`}
                    title={opt.label}
                    aria-label={opt.label}
                    aria-pressed={strokeStyle === opt.value}
                    onClick={() => patchState({ currentItemStrokeStyle: opt.value })}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeDasharray={opt.dash}>
                      <path d="M4 12h16" />
                    </svg>
                  </button>
                ))}
              </div>
            </div>
          )}

          {schema.roughness && (
            <div className="dp-tcp-section">
              <div className="dp-tcp-label">线条质感</div>
              <div className="dp-tcp-pills">
                {ROUGHNESS_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${roughness === opt.value ? ' is-active' : ''}`}
                    data-testid={`tool-config-roughness-${opt.value}`}
                    title={opt.label}
                    aria-label={opt.label}
                    aria-pressed={roughness === opt.value}
                    onClick={() => patchState({ currentItemRoughness: opt.value })}
                  >
                    {opt.svg}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {schema.roundness && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-label">边角</div>
          <div className="dp-tcp-pills">
            {ROUNDNESS_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`dp-tcp-pill${roundness === opt.value ? ' is-active' : ''}`}
                data-testid={`tool-config-roundness-${opt.value}`}
                title={opt.label}
                aria-label={opt.label}
                aria-pressed={roundness === opt.value}
                onClick={() => patchState({ currentItemRoundness: opt.value })}
              >
                {opt.svg}
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {schema.arrowType && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-label">箭头类型</div>
          <div className="dp-tcp-pills">
            {ARROW_TYPE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`dp-tcp-pill${arrowType === opt.value ? ' is-active' : ''}`}
                data-testid={`tool-config-arrow-type-${opt.value}`}
                title={opt.label}
                aria-label={opt.label}
                aria-pressed={arrowType === opt.value}
                onClick={() => patchState({ currentItemArrowType: opt.value })}
              >
                {opt.svg}
              </button>
            ))}
          </div>
        </div>
      )}

      {schema.arrowheads && (
        <div className="dp-tcp-grid-two">
          <div className="dp-tcp-section">
            <div className="dp-tcp-label">起点端点</div>
            <div className="dp-tcp-pills">
              {ARROWHEAD_OPTIONS.map((opt) => (
                <button
                  key={`start-${String(opt.value)}`}
                  type="button"
                  className={`dp-tcp-pill${startArrowhead === opt.value ? ' is-active' : ''}`}
                  title={`起点 ${opt.label}`}
                  aria-label={`起点 ${opt.label}`}
                  aria-pressed={startArrowhead === opt.value}
                  onClick={() => patchState({ currentItemStartArrowhead: opt.value })}
                >
                  {renderArrowheadPreview(opt.value, 'start')}
                </button>
              ))}
            </div>
          </div>

          <div className="dp-tcp-section">
            <div className="dp-tcp-label">终点端点</div>
            <div className="dp-tcp-pills">
              {ARROWHEAD_OPTIONS.map((opt) => (
                <button
                  key={`end-${String(opt.value)}`}
                  type="button"
                  className={`dp-tcp-pill${endArrowhead === opt.value ? ' is-active' : ''}`}
                  title={`终点 ${opt.label}`}
                  aria-label={`终点 ${opt.label}`}
                  aria-pressed={endArrowhead === opt.value}
                  onClick={() => patchState({ currentItemEndArrowhead: opt.value })}
                >
                  {renderArrowheadPreview(opt.value, 'end')}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {schema.text && (
        <>
          <div className="dp-tcp-section">
            <div className="dp-tcp-label">字体</div>
            <div className="dp-tcp-pills">
              {FONT_FAMILY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`dp-tcp-pill${fontFamily === opt.value ? ' is-active' : ''}`}
                  data-testid={`tool-config-font-${opt.value}`}
                  aria-pressed={fontFamily === opt.value}
                  onClick={() => patchState({ currentItemFontFamily: opt.value })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="dp-tcp-grid-two">
            <div className="dp-tcp-section">
              <div className="dp-tcp-label">字号</div>
              <div className="dp-tcp-pills">
                {FONT_SIZE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${fontSize === opt.value ? ' is-active' : ''}`}
                    data-testid={`tool-config-fontsize-${opt.value}`}
                    aria-pressed={fontSize === opt.value}
                    onClick={() => patchState({ currentItemFontSize: opt.value })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="dp-tcp-section">
              <div className="dp-tcp-label">对齐</div>
              <div className="dp-tcp-pills">
                {TEXT_ALIGN_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`dp-tcp-pill${textAlign === opt.value ? ' is-active' : ''}`}
                    title={opt.label}
                    aria-label={opt.label}
                    aria-pressed={textAlign === opt.value}
                    onClick={() => patchState({ currentItemTextAlign: opt.value })}
                  >
                    {opt.svg}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </>
      )}

      {schema.smartSnap && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-section-row">
            <span className="dp-tcp-label">智能边界吸附</span>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(smartSnapEnabled)}
              aria-label="智能边界吸附"
              data-testid="tool-config-smart-snap"
              className={`dp-tcp-switch${smartSnapEnabled ? ' is-on' : ''}`}
              onClick={() => onToggleSmartSnap?.(!smartSnapEnabled)}
            >
              <span className="dp-tcp-switch-thumb" />
            </button>
          </div>
        </div>
      )}

      {schema.opacity && (
        <div className="dp-tcp-section">
          <div className="dp-tcp-section-row">
            <span className="dp-tcp-label">透明度</span>
            <span className="dp-tcp-value">{opacity}</span>
          </div>
          <input
            type="range"
            className="dp-tcp-slider"
            min="0"
            max="100"
            step="5"
            value={opacity}
            data-testid="tool-config-opacity"
            aria-label="透明度"
            onChange={(e) => patchState({ currentItemOpacity: Number(e.target.value) })}
          />
        </div>
      )}
    </div>
  );
}
