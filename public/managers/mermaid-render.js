/**
 * Mermaid 运行时加载与渲染助手（Tiptap 编辑器专用）。
 * 1) bundle 只在文章出现 ```mermaid 时才按需注入；2) 使用与当前明暗模式与
 * 主题强调色联动的 `theme: 'base'` 自定义柔和配色，并串行化 initialize/render；
 * 3) 只返回带完整内联 <style> 的 svg 字符串，缓存键包含主题与主色签名。
 */

const MERMAID_BUNDLE_SRC = '/vendor/tiptap/tiptap-mermaid.bundle.js';
const MAX_MERMAID_SVG_CACHE = 32;
const MERMAID_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

let runtimePromise = null;
let renderSeq = 0;
let renderQueue = Promise.resolve();
const mermaidSvgCache = new Map();

function clampChannel(value) {
    return Math.max(0, Math.min(255, Math.round(value)));
}

function parseColorToRgb(color, fallback) {
    const raw = String(color || '').trim();
    if (!raw) return fallback;
    const hexMatch = raw.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hexMatch) {
        const hex = hexMatch[1];
        if (hex.length === 3) {
            return {
                r: parseInt(hex[0] + hex[0], 16),
                g: parseInt(hex[1] + hex[1], 16),
                b: parseInt(hex[2] + hex[2], 16),
            };
        }
        return {
            r: parseInt(hex.slice(0, 2), 16),
            g: parseInt(hex.slice(2, 4), 16),
            b: parseInt(hex.slice(4, 6), 16),
        };
    }
    const rgbMatch = raw.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        return {
            r: clampChannel(Number(rgbMatch[1])),
            g: clampChannel(Number(rgbMatch[2])),
            b: clampChannel(Number(rgbMatch[3])),
        };
    }
    return fallback;
}

function rgbToHex({ r, g, b }) {
    return '#' + [r, g, b].map((v) => clampChannel(v).toString(16).padStart(2, '0')).join('');
}

function mixRgb(baseRgb, mixInRgb, weight) {
    const t = Math.max(0, Math.min(1, weight));
    return {
        r: baseRgb.r + (mixInRgb.r - baseRgb.r) * t,
        g: baseRgb.g + (mixInRgb.g - baseRgb.g) * t,
        b: baseRgb.b + (mixInRgb.b - baseRgb.b) * t,
    };
}

function readRootAppearanceTokens() {
    const dark = isDarkTheme();
    const defaultPrimary = dark ? { r: 255, g: 214, b: 10 } : { r: 229, g: 161, b: 0 };
    const defaultCard = dark ? { r: 34, g: 37, b: 43 } : { r: 255, g: 255, b: 255 };
    const defaultInk = dark ? { r: 231, g: 234, b: 240 } : { r: 28, g: 28, b: 30 };
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    if (!root || typeof getComputedStyle !== 'function') {
        return { dark, primaryRgb: defaultPrimary, cardRgb: defaultCard, inkRgb: defaultInk };
    }
    try {
        const computed = getComputedStyle(root);
        const inlinePrimary = root.style?.getPropertyValue?.('--primary-color') || '';
        const primaryStr = inlinePrimary.trim() || computed.getPropertyValue('--primary-color');
        const primaryRgb = parseColorToRgb(primaryStr, defaultPrimary);
        const cardRgb = parseColorToRgb(computed.getPropertyValue('--textarea-bg'), defaultCard);
        const inkRgb = parseColorToRgb(computed.getPropertyValue('--text-color'), defaultInk);
        return { dark, primaryRgb, cardRgb, inkRgb };
    } catch (_error) {
        return { dark, primaryRgb: defaultPrimary, cardRgb: defaultCard, inkRgb: defaultInk };
    }
}

export function getMermaidThemeKey() {
    const { dark, primaryRgb } = readRootAppearanceTokens();
    return `${dark ? 'dark' : 'light'}:${rgbToHex(primaryRgb)}`;
}

export function buildMermaidThemeConfig() {
    const { dark, primaryRgb, cardRgb, inkRgb } = readRootAppearanceTokens();
    const primaryHex = rgbToHex(primaryRgb);
    const inkHex = rgbToHex(inkRgb);

    const nodeFill = rgbToHex(mixRgb(cardRgb, primaryRgb, dark ? 0.19 : 0.10));
    const nodeBorder = rgbToHex(mixRgb(cardRgb, primaryRgb, dark ? 0.56 : 0.50));
    const secondaryFill = dark
        ? rgbToHex(mixRgb(cardRgb, { r: 255, g: 255, b: 255 }, 0.05))
        : '#f4f6f9';
    const secondaryBorder = dark ? '#3d4554' : '#d2dae6';
    const clusterFill = dark
        ? rgbToHex(mixRgb(cardRgb, { r: 0, g: 0, b: 0 }, 0.22))
        : rgbToHex(mixRgb({ r: 247, g: 248, b: 251 }, primaryRgb, 0.03));
    const clusterBorder = dark ? '#363e4d' : '#cfd7e3';
    const lineColor = dark ? '#98a2b3' : '#64748b';
    const edgeLabelBg = dark ? rgbToHex(cardRgb) : '#ffffff';
    const noteBg = dark
        ? rgbToHex(mixRgb(cardRgb, primaryRgb, 0.24))
        : rgbToHex(mixRgb({ r: 255, g: 255, b: 255 }, primaryRgb, 0.16));

    return {
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: MERMAID_FONT_FAMILY,
        flowchart: {
            curve: 'basis',
            nodeSpacing: 36,
            rankSpacing: 44,
            padding: 14,
            htmlLabels: true,
        },
        sequence: {
            actorMargin: 44,
            boxMargin: 8,
            messageMargin: 34,
            useMaxWidth: true,
        },
        themeVariables: {
            darkMode: dark,
            background: 'transparent',
            fontFamily: MERMAID_FONT_FAMILY,
            fontSize: '13.5px',
            primaryColor: nodeFill,
            primaryBorderColor: nodeBorder,
            primaryTextColor: inkHex,
            secondaryColor: secondaryFill,
            secondaryBorderColor: secondaryBorder,
            secondaryTextColor: inkHex,
            tertiaryColor: clusterFill,
            tertiaryBorderColor: clusterBorder,
            tertiaryTextColor: inkHex,
            mainBkg: nodeFill,
            nodeBkg: nodeFill,
            nodeBorder,
            clusterBkg: clusterFill,
            clusterBorder,
            lineColor,
            textColor: inkHex,
            titleColor: inkHex,
            edgeLabelBackground: edgeLabelBg,
            actorBkg: nodeFill,
            actorBorder: nodeBorder,
            actorTextColor: inkHex,
            actorLineColor: lineColor,
            signalColor: lineColor,
            signalTextColor: inkHex,
            labelBoxBkgColor: secondaryFill,
            labelBoxBorderColor: secondaryBorder,
            labelTextColor: inkHex,
            noteBkgColor: noteBg,
            noteBorderColor: nodeBorder,
            noteTextColor: inkHex,
            activationBkgColor: secondaryFill,
            activationBorderColor: nodeBorder,
            attributeBackgroundColorOdd: dark ? '#22262e' : '#ffffff',
            attributeBackgroundColorEven: secondaryFill,
            pie1: primaryHex,
            pie2: dark ? '#60a5fa' : '#3b82f6',
            pie3: dark ? '#34d399' : '#10b981',
            pie4: dark ? '#fb7185' : '#f43f5e',
            pie5: dark ? '#a78bfa' : '#8b5cf6',
            pie6: dark ? '#94a3b8' : '#64748b',
            pieStrokeColor: edgeLabelBg,
            pieStrokeWidth: '1.5px',
            pieOuterStrokeWidth: '1.5px',
            pieSectionTextColor: dark ? '#111827' : '#ffffff',
            pieTitleTextColor: inkHex,
            pieLegendTextColor: inkHex,
        },
        themeCSS: [
            '.node rect, .node circle, .node ellipse, .node polygon, .node path { stroke-width: 1.25px; }',
            '.node rect { rx: 7px; ry: 7px; }',
            '.edgePath .path, .flowchart-link, .transition { fill: none !important; stroke-width: 1.35px; }',
            '.cluster rect { rx: 9px; ry: 9px; stroke-width: 1.15px; stroke-dasharray: 4 3; }',
            '.edgeLabel rect, .labelBkg { rx: 4px; ry: 4px; }',
            '.edgeLabel { font-size: 12px; }',
        ].join(' '),
    };
}

function buildSvgCacheKey(source, themeKey) {
    const resolvedKey = themeKey || getMermaidThemeKey();
    return `${resolvedKey}::${String(source ?? '')}`;
}

function retargetMermaidSvgId(svg, nextId) {
    const raw = String(svg || '');
    const idMatch = raw.match(/<svg\b[^>]*\bid=["'](dumbpad-mermaid-\d+)["']/i);
    if (!idMatch || !idMatch[1] || idMatch[1] === nextId) return raw;
    return raw.split(idMatch[1]).join(nextId);
}

export function getCachedMermaidSvg(source, themeKey) {
    const key = buildSvgCacheKey(source, themeKey);
    if (!mermaidSvgCache.has(key)) return null;
    const cached = mermaidSvgCache.get(key);
    mermaidSvgCache.delete(key);
    mermaidSvgCache.set(key, cached);
    const nextId = `dumbpad-mermaid-${(renderSeq += 1)}`;
    return retargetMermaidSvgId(cached, nextId);
}

export function seedMermaidSvgCache(source, svg, themeKey) {
    const rawSvg = String(svg || '').trim();
    if (!rawSvg || !/<svg\b/i.test(rawSvg) || !/<style\b/i.test(rawSvg)) return;
    if (/class="error-message"|>Syntax error|No "graph types" were found/i.test(rawSvg)) return;
    const key = buildSvgCacheKey(source, themeKey);
    if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
    mermaidSvgCache.set(key, rawSvg);
    while (mermaidSvgCache.size > MAX_MERMAID_SVG_CACHE) {
        const oldestKey = mermaidSvgCache.keys().next().value;
        if (oldestKey === undefined) break;
        mermaidSvgCache.delete(oldestKey);
    }
}

export function loadMermaidRuntime() {
    if (globalThis.DumbPadMermaid) return Promise.resolve(globalThis.DumbPadMermaid);
    if (!runtimePromise) {
        runtimePromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = MERMAID_BUNDLE_SRC;
            script.async = true;
            script.onload = () => {
                if (globalThis.DumbPadMermaid) resolve(globalThis.DumbPadMermaid);
                else reject(new Error('Mermaid bundle loaded without DumbPadMermaid global.'));
            };
            script.onerror = () => {
                script.remove();
                runtimePromise = null;
                reject(new Error('Mermaid runtime failed to load.'));
            };
            document.head.appendChild(script);
        });
    }
    return runtimePromise;
}

export function isDarkTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
}

async function resolveRuntime() {
    const runtime = await loadMermaidRuntime();
    const mermaid = runtime && (runtime.default || runtime);
    if (!mermaid || typeof mermaid.render !== 'function') {
        throw new Error('Mermaid runtime is missing render().');
    }
    return mermaid;
}

function enqueueRender(task) {
    const run = renderQueue.then(task, task);
    renderQueue = run.catch(() => {});
    return run;
}

/**
 * 把 mermaid 源码渲染成 svg 字符串。语法错误会 reject（调用方保留源码不丢内容），
 * 无论成功失败都清掉 mermaid 自己塞进 body 的临时测量节点。
 */
export async function renderMermaidSvg(source) {
    const normalizedSource = String(source ?? '');
    const activeThemeKey = getMermaidThemeKey();
    const cached = getCachedMermaidSvg(normalizedSource, activeThemeKey);
    if (cached) return cached;

    return enqueueRender(async () => {
        const currentThemeKey = getMermaidThemeKey();
        const queuedHit = getCachedMermaidSvg(normalizedSource, currentThemeKey);
        if (queuedHit) return queuedHit;

        const mermaid = await resolveRuntime();
        mermaid.initialize(buildMermaidThemeConfig());
        const renderId = `dumbpad-mermaid-${(renderSeq += 1)}`;
        try {
            const result = await mermaid.render(renderId, normalizedSource);
            const svg = result && (result.svg || result.svgCode);
            if (typeof svg !== 'string' || !svg.trim()) throw new Error('Mermaid render returned no svg.');
            seedMermaidSvgCache(normalizedSource, svg, currentThemeKey);
            return svg;
        } finally {
            document.getElementById(renderId)?.remove();
        }
    });
}
