const crypto = require('crypto');
const express = require('express');
const { renderSharePage, sanitizeShareTheme } = require('../scripts/share-renderer');

function escapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Strip dangerous HTML from marked output. marked v15 does not sanitize raw
// HTML, so user-supplied <script>/<iframe>/on* handlers or javascript: URLs
// would otherwise execute on the public (unauthenticated) share page. This is
// defense-in-depth alongside CSP.
//
// Two hardenings over a naive single-pass blacklist:
//   1. The tag/attribute strippers run to a fixpoint, so a payload cannot
//      smuggle a tag through a single pass (e.g. "<scr<script>ipt>" collapsing
//      into a fresh "<script>" that a one-shot replace would leave behind).
//   2. URL-bearing attributes are scheme-checked AFTER decoding HTML entities
//      and removing whitespace/control chars, so obfuscations such as
//      "javascript&#58;alert(1)" or "jav\tascript:alert(1)" are still caught.
const DANGEROUS_TAGS = /<\/?(script|iframe|object|embed|form|input|button|textarea|select|option|link|meta|style|base|svg|math)\b[^>]*>/gi;
const ON_ATTRS = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const DANGEROUS_ATTRS = /\s+(?:srcdoc|formaction|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const URL_ATTRS = /\b(href|src|action|poster|background|data)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi;

function decodeForSchemeCheck(value) {
    return String(value == null ? '' : value)
        .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => { try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; } })
        .replace(/&#(\d+);?/g, (_, dec) => { try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; } })
        .replace(/&colon;/gi, ':')
        .replace(/&(?:tab|newline);/gi, '')
        .replace(/[\u0000-\u0020\u00a0\u2028\u2029]+/g, '')
        .toLowerCase();
}

function isDangerousUrl(value) {
    const normalized = decodeForSchemeCheck(value);
    // Inline raster data images are safe (cannot execute); everything else on
    // the data:/blob:/file:/script scheme list is rejected.
    if (/^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);/.test(normalized)) return false;
    return /^(?:javascript|vbscript|data|file|blob):/.test(normalized);
}

function stripDangerousMarkup(html) {
    let current = html;
    let previous;
    let guard = 0;
    do {
        previous = current;
        current = current
            .replace(DANGEROUS_TAGS, '')
            .replace(ON_ATTRS, '')
            .replace(DANGEROUS_ATTRS, '');
        guard += 1;
    } while (current !== previous && guard < 30);
    return current;
}

function neutralizeUrls(html) {
    return html.replace(URL_ATTRS, (match, attr, _value, doubleQuoted, singleQuoted, unquoted) => {
        const raw = doubleQuoted != null ? doubleQuoted : (singleQuoted != null ? singleQuoted : (unquoted != null ? unquoted : ''));
        return isDangerousUrl(raw) ? `${attr}="#"` : match;
    });
}

function sanitizeHtml(html) {
    let out = stripDangerousMarkup(String(html == null ? '' : html));
    out = neutralizeUrls(out);
    // Re-run the tag strippers in case neutralization exposed a new boundary.
    return stripDangerousMarkup(out);
}

function renderShareErrorPage({ title, detail }) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} - DumbPad</title>
<script>
(function () {
    try {
        var t = localStorage.getItem('dumbpad_share_theme') || localStorage.getItem('dumbpad_theme');
        if (t && t.charAt(0) === '"') t = JSON.parse(t);
        if (t === 'dark' || t === 'light') document.documentElement.setAttribute('data-theme', t);
    } catch (_e) {}
})();
</script>
<style>
:root { --bg: #f6f6f4; --card: #ffffff; --text: #1c1917; --muted: #6b7280; --border: rgba(0,0,0,0.08); --accent: #b45309; }
@media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) { --bg: #111110; --card: #1c1b19; --text: #f3f1ed; --muted: #9ca3af; --border: rgba(255,255,255,0.1); --accent: #f59e0b; }
}
html[data-theme="dark"] { --bg: #111110; --card: #1c1b19; --text: #f3f1ed; --muted: #9ca3af; --border: rgba(255,255,255,0.1); --accent: #f59e0b; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.share-err-card { max-width: 420px; width: 100%; background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 28px 24px; text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.06); }
.share-err-badge { display: inline-grid; place-items: center; width: 40px; height: 40px; border-radius: 11px; background: var(--accent); color: #fff; font-weight: 700; font-size: 18px; margin-bottom: 14px; }
h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
p { margin: 0 0 20px; font-size: 14px; line-height: 1.6; color: var(--muted); }
a.share-err-btn { display: inline-flex; align-items: center; justify-content: center; height: 36px; padding: 0 16px; border-radius: 10px; border: 1px solid var(--border); color: var(--text); text-decoration: none; font-size: 13.5px; font-weight: 500; transition: transform 120ms ease, opacity 120ms ease; }
a.share-err-btn:hover { opacity: 0.85; }
a.share-err-btn:active { transform: scale(0.97); }
@media (prefers-reduced-motion: reduce) {
    a.share-err-btn { transition: none; }
    a.share-err-btn:active { transform: none; }
}
</style>
</head>
<body>
<main class="share-err-card" role="main">
    <div class="share-err-badge">D</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    <a class="share-err-btn" href="/">打开 DumbPad</a>
</main>
</body>
</html>`;
}

function registerShareRoutes(app, context) {
    const { storage, marked, baseUrl, getShareToken } = context;

    // Sync non-sensitive theme & appearance presets from the authenticated app so
    // shared links reflect the owner's configured palette across browsers/devices.
    app.put('/api/share/theme', express.json({ limit: '16kb' }), async (req, res) => {
        try {
            const shareTheme = sanitizeShareTheme(req.body);
            const payload = { ...shareTheme, updatedAt: Date.now() };
            if (typeof storage?.writeShareTheme === 'function') {
                await storage.writeShareTheme(payload);
            }
            res.json({ ok: true, shareTheme: payload });
        } catch (err) {
            console.error('Failed to persist share theme:', err);
            res.status(500).json({ error: 'Failed to save share theme' });
        }
    });

    // Secure Sharing API
    app.get('/api/share/:id', (req, res) => {
        const { id } = req.params;
        const token = getShareToken(id);
        const shareUrl = `${baseUrl}/s/${id}?t=${token}`;
        res.json({ shareUrl });
    });

    // Public Share Route (Read-only)
    app.get('/s/:id', async (req, res) => {
        const { id } = req.params;
        const { t } = req.query;

        // Constant-time compare: the share token is the only thing guarding
        // this unauthenticated page, so it must not leak through a timing
        // side channel. Length differs only for malformed links.
        const expected = getShareToken(id);
        const provided = Array.isArray(t) ? String(t[0] || '') : String(t || '');
        const tokenValid = provided.length === expected.length
            && crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));

        if (!tokenValid) {
            res.setHeader('Cache-Control', 'no-store');
            return res.status(403).type('html').send(renderShareErrorPage({
                title: '分享链接无效或已失效',
                detail: '当前分享链接可能已过期、被撤销或拼写不完整，请联系分享者重新获取。'
            }));
        }

        try {
            const [data, shareTheme] = await Promise.all([
                storage.readNotepadsMeta(),
                typeof storage?.readShareTheme === 'function'
                    ? storage.readShareTheme().catch(() => null)
                    : Promise.resolve(null),
            ]);
            const notepad = data.notepads.find(n => n.id === id);
            if (!notepad) {
                res.setHeader('Cache-Control', 'no-store');
                return res.status(404).type('html').send(renderShareErrorPage({
                    title: '未找到该分享文章',
                    detail: '这篇文章可能已被作者删除，请确认分享链接是否最新。'
                }));
            }

            const content = await storage.readNoteContent(notepad);
            const htmlContent = renderSharePage({ notepad, content, marked, sanitizeHtml, shareTheme });
            res.setHeader('Cache-Control', 'no-store');
            res.send(htmlContent);
        } catch (err) {
            console.error('Share rendering error:', err);
            res.setHeader('Cache-Control', 'no-store');
            res.status(500).type('html').send(renderShareErrorPage({
                title: '无法加载分享内容',
                detail: '渲染页面时出现异常，请稍后刷新重试。'
            }));
        }
    });
    
}

module.exports = { registerShareRoutes, sanitizeHtml, escapeHtml, renderShareErrorPage };
