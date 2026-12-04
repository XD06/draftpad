/**
 * Stage 0 移动端 / 平板端拟真文具笔盒（Module C）单测：
 * 校验 15 种离线文具 SVG、墨水遮罩、明暗高对比配色、零外链/桌面零入侵作用域及 CSS 括号配平。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function stripCssNoise(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(["'])(?:\\.|(?!\1)[\s\S])*?\1/g, '""');
}

function assertBalancedBraces(css, label) {
  const clean = stripCssNoise(css);
  const open = (clean.match(/\{/g) || []).length;
  const close = (clean.match(/\}/g) || []).length;
  assert.equal(open, close, `${label} braces mismatch: ${open}/${close}`);
  assert.ok(open > 0, `${label} must define CSS rules`);
}

function hasExternalUrl(text) {
  const withoutXmlns = String(text || '').replace(/https?:\/\/www\.w3\.org\/2000\/svg/gi, '');
  return /https?:\/\/|esm\.sh/i.test(withoutXmlns);
}

async function main() {
  const mod = await import('../scripts/excalidraw/touch-pen-case.js');
  const {
    PEN_CASE_TOOL_KEYS,
    PEN_CASE_GROUP_OVERRIDES,
    encodeSvgDataUri,
    buildPenCaseIconSvg,
    buildPenCaseInkMaskSvg,
    resolveEffectiveInkColor,
    resolveEffectiveFillColor,
    resolveEffectiveStickyColor,
    buildPenCaseStylesheet,
  } = mod;

  assert.equal(PEN_CASE_TOOL_KEYS.length, 15, 'expected 15 mapped pen-case tools');

  const inkTools = new Set([
    'freedraw',
    'autoshape',
    'rectangle',
    'diamond',
    'ellipse',
    'arrow',
    'line',
    'text',
    'stickynote',
  ]);

  // 1. All 15 tool SVGs across light & dark themes
  for (const key of PEN_CASE_TOOL_KEYS) {
    const lightSvg = buildPenCaseIconSvg(key, 'light');
    const darkSvg = buildPenCaseIconSvg(key, 'dark');
    for (const [theme, svg] of [['light', lightSvg], ['dark', darkSvg]]) {
      assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'), `${key} ${theme} malformed svg`);
      assert.match(svg, /viewBox=['"]0 0 36 48['"]/, `${key} ${theme} missing viewBox="0 0 36 48"`);
      assert.equal(hasExternalUrl(svg), false, `${key} ${theme} must contain zero external URLs`);
      const uri = encodeSvgDataUri(svg);
      assert.ok(uri.startsWith('data:image/svg+xml,'), `${key} ${theme} uri prefix`);
      const payload = uri.slice('data:image/svg+xml,'.length);
      assert.equal(/[#"<>{}]/.test(payload), false, `${key} ${theme} encoded uri leaked raw special chars`);
    }
    const maskSvg = buildPenCaseInkMaskSvg(key);
    if (inkTools.has(key)) {
      assert.ok(maskSvg && maskSvg.startsWith('<svg ') && maskSvg.endsWith('</svg>'), `${key} expected mask svg`);
      assert.match(maskSvg, /viewBox=['"]0 0 36 48['"]/);
    } else {
      assert.equal(maskSvg, null, `${key} fixed material tool must return null mask`);
    }
  }
  assert.notEqual(buildPenCaseIconSvg('freedraw', 'light'), buildPenCaseIconSvg('freedraw', 'dark'), 'freedraw barrel must differ across light/dark');
  assert.notEqual(buildPenCaseIconSvg('eraser', 'light'), buildPenCaseIconSvg('eraser', 'dark'), 'eraser sleeve must differ across light/dark');
  assert.notEqual(buildPenCaseIconSvg('freedraw', 'light'), buildPenCaseIconSvg('autoshape', 'light'), 'freedraw vs autoshape icons must be distinct');

  // 2. High-contrast ink color helpers
  assert.equal(resolveEffectiveInkColor({ currentItemStrokeColor: '#e03131' }, 'freedraw', 'light'), '#e03131');
  assert.equal(resolveEffectiveInkColor({ currentItemStrokeColor: '#e03131' }, 'freedraw', 'dark'), '#e03131');
  assert.equal(resolveEffectiveInkColor({ currentItemStrokeColor: '#1e1e1e' }, 'freedraw', 'dark'), '#d8dae8');
  assert.equal(resolveEffectiveInkColor({ currentItemStrokeColor: '#ffffff' }, 'freedraw', 'light'), '#495057');
  assert.equal(resolveEffectiveInkColor({ currentItemStrokeColor: 'transparent' }, 'rectangle', 'light'), '#1e1e1e');
  assert.equal(resolveEffectiveStickyColor({ currentItemStickynoteBackgroundColor: '#ffc9c9' }, 'light'), '#ffc9c9');
  assert.equal(resolveEffectiveFillColor({ currentItemBackgroundColor: '#a5d8ff' }, 'rectangle'), '#a5d8ff');

  // 3. Generated stylesheet scoping & sub-tool overrides
  const sheet = buildPenCaseStylesheet();
  assertBalancedBraces(sheet, 'buildPenCaseStylesheet()');
  assert.equal(hasExternalUrl(sheet), false, 'generated CSS must have zero external URLs');
  assert.equal(sheet.includes('extra-tools-dropdown'), false, 'must never touch dropdown menu rows');
  assert.equal(/data-dp-touch-surface=["'](?:none|desktop)/.test(sheet), false, 'must never target desktop/none');

  for (const line of sheet.split('\n').filter((l) => l.trim())) {
    const selector = line.slice(0, line.indexOf('{'));
    assert.ok(
      selector.includes('[data-dp-touch-surface="phone"]') || selector.includes('[data-dp-touch-surface="tablet"]'),
      `every generated rule must be touch-scoped, got selector: ${selector}`,
    );
  }

  for (const ov of PEN_CASE_GROUP_OVERRIDES) {
    assert.ok(
      sheet.includes(`[${ov.attr}="${ov.value}"]`) && sheet.includes(`.dumbpad-tool-group-trigger.ToolIcon[data-testid="${ov.testid}"]`),
      `missing group override CSS for ${ov.attr}=${ov.value}`,
    );
  }

  // 4. Static CSS integrity & mobile min-width preservation
  const penCaseCss = fs.readFileSync(path.join(ROOT, 'scripts/excalidraw/touch-pen-case.css'), 'utf8');
  const toolPanelCss = fs.readFileSync(path.join(ROOT, 'scripts/excalidraw/touch-tool-panel.css'), 'utf8');
  assertBalancedBraces(penCaseCss, 'touch-pen-case.css');
  assertBalancedBraces(toolPanelCss, 'touch-tool-panel.css');
  assert.equal(/data-dp-touch-surface=["'](?:none|desktop)/.test(penCaseCss), false, 'touch-pen-case.css must never target desktop');
  assert.equal(/\.mobile-toolbar\s+\.ToolIcon\s*\{[^}]*min-width/s.test(penCaseCss), false, 'must not override .mobile-toolbar .ToolIcon min-width');
  assert.equal(/\.dp-tool-config-popover\[data-form-factor="tablet"\]\s*\{[^}]*top:\s*7[2-9]px/s.test(toolPanelCss), true, 'tablet config popover must clear tablet toolbar height');

  console.log('Excalidraw pen-case Module C unit tests passed.');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
