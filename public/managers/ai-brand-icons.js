/**
 * 基于 @lobehub/icons-static-svg 的本地离线 AI 品牌/模型/Agent/服务图标智能识别模块。
 * 按模型 ID、Agent 标识或服务商名称自动匹配官方彩色/单色 SVG（暗色模式自动反色单色图标），
 * 未命中时优雅降级为 ✦ 图标，供共维胶囊、变更账本、提案抽屉与后续 AI 面板复用。
 */

const ICON_BASE = '/Assets/ai-icons';

// Ordered from most specific (agent/product) to broader brand/model family
const BRAND_RULES = [
    { id: 'claudecode', label: 'Claude Code', file: 'claudecode-color.svg', mono: false, pattern: /claude[-_\s]?code/i },
    { id: 'claude', label: 'Claude', file: 'claude-color.svg', mono: false, pattern: /\bclaude\b|claude[-_]/i },
    { id: 'anthropic', label: 'Anthropic', file: 'anthropic.svg', mono: true, pattern: /anthropic/i },
    { id: 'antigravity', label: 'Antigravity', file: 'antigravity-color.svg', mono: false, pattern: /antigravity|\bagy\b/i },
    { id: 'geminicli', label: 'Gemini CLI', file: 'geminicli-color.svg', mono: false, pattern: /gemini[-_\s]?cli/i },
    { id: 'gemini', label: 'Gemini', file: 'gemini-color.svg', mono: false, pattern: /gemini|gemma/i },
    { id: 'openai', label: 'OpenAI', file: 'openai.svg', mono: true, pattern: /codex|openai|chatgpt|\bgpt[-_.\d]?|\bo[134](?:[-_]|$)|dall[-_]?e|whisper/i },
    { id: 'deepseek', label: 'DeepSeek', file: 'deepseek-color.svg', mono: false, pattern: /deepseek/i },
    { id: 'qwen', label: 'Qwen', file: 'qwen-color.svg', mono: false, pattern: /qwen|qwq|tongyi|dashscope/i },
    { id: 'kimi', label: 'Kimi', file: 'kimi-color.svg', mono: false, pattern: /\bkimi\b|kimi[-_]/i },
    { id: 'moonshot', label: 'Moonshot', file: 'moonshot.svg', mono: true, pattern: /moonshot/i },
    { id: 'cursor', label: 'Cursor', file: 'cursor.svg', mono: true, pattern: /\bcursor\b/i },
    { id: 'githubcopilot', label: 'GitHub Copilot', file: 'githubcopilot.svg', mono: true, pattern: /github[-_\s]?copilot/i },
    { id: 'copilot', label: 'Copilot', file: 'copilot-color.svg', mono: false, pattern: /\bcopilot\b/i },
    { id: 'cline', label: 'Cline', file: 'cline.svg', mono: true, pattern: /\bcline\b/i },
    { id: 'windsurf', label: 'Windsurf', file: 'windsurf.svg', mono: true, pattern: /windsurf|codeium/i },
    { id: 'devin', label: 'Devin', file: 'devin-color.svg', mono: false, pattern: /\bdevin\b/i },
    { id: 'mistral', label: 'Mistral', file: 'mistral-color.svg', mono: false, pattern: /mistral|mixtral|codestral|pixtral/i },
    { id: 'meta', label: 'Meta Llama', file: 'meta-color.svg', mono: false, pattern: /\bllama\b|llama[-_\d]|\bmeta\b/i },
    { id: 'ollama', label: 'Ollama', file: 'ollama.svg', mono: true, pattern: /ollama/i },
    { id: 'zhipu', label: 'Zhipu GLM', file: 'zhipu-color.svg', mono: false, pattern: /zhipu|chatglm|\bglm[-_\d]?/i },
    { id: 'doubao', label: 'Doubao', file: 'doubao-color.svg', mono: false, pattern: /doubao/i },
    { id: 'bytedance', label: 'ByteDance', file: 'bytedance-color.svg', mono: false, pattern: /bytedance|volcengine|seed[-_]/i },
    { id: 'minimax', label: 'MiniMax', file: 'minimax-color.svg', mono: false, pattern: /minimax|abab/i },
    { id: 'grok', label: 'Grok', file: 'grok.svg', mono: true, pattern: /\bgrok\b|grok[-_\d]/i },
    { id: 'xai', label: 'xAI', file: 'xai.svg', mono: true, pattern: /\bxai\b|x\.ai/i },
    { id: 'perplexity', label: 'Perplexity', file: 'perplexity-color.svg', mono: false, pattern: /perplexity|\bsonar\b/i },
    { id: 'cohere', label: 'Cohere', file: 'cohere-color.svg', mono: false, pattern: /cohere|command[-_]?r/i },
    { id: 'openrouter', label: 'OpenRouter', file: 'openrouter-color.svg', mono: false, pattern: /openrouter/i },
    { id: 'siliconcloud', label: 'SiliconCloud', file: 'siliconcloud-color.svg', mono: false, pattern: /silicon(?:flow|cloud)/i },
    { id: 'huggingface', label: 'HuggingFace', file: 'huggingface-color.svg', mono: false, pattern: /hugging\s?face/i },
    { id: 'groq', label: 'Groq', file: 'groq.svg', mono: true, pattern: /\bgroq\b/i },
    { id: 'baai', label: 'BAAI BGE', file: 'baai.svg', mono: true, pattern: /\bbge[-_]|baai/i },
    { id: 'dify', label: 'Dify', file: 'dify-color.svg', mono: false, pattern: /\bdify\b/i },
    { id: 'github', label: 'GitHub', file: 'github.svg', mono: true, pattern: /\bgithub\b/i },
    { id: 'google', label: 'Google', file: 'google-color.svg', mono: false, pattern: /\bgoogle\b/i },
    { id: 'microsoft', label: 'Microsoft', file: 'microsoft-color.svg', mono: false, pattern: /microsoft|\bazure\b/i },
    { id: 'notion', label: 'Notion', file: 'notion.svg', mono: true, pattern: /\bnotion\b/i },
    { id: 'mcp', label: 'MCP', file: 'mcp.svg', mono: true, pattern: /\bmcp\b/i }
];

function escapeAttr(value = '') {
    return String(value).replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[ch]);
}

/**
 * Resolve an AI brand/model/agent/service identifier to a local LobeHub SVG icon descriptor.
 * Accepts strings like "claude", "agent:codex", "deepseek-v4.1-flash", "gpt-6.2-sol-a", etc.
 */
export function resolveAiBrandIcon(...candidates) {
    const raw = candidates
        .filter(Boolean)
        .map(v => String(v).replace(/^agent:/i, '').trim())
        .filter(Boolean)
        .join(' ');
    if (!raw) return null;

    for (const rule of BRAND_RULES) {
        if (rule.pattern.test(raw)) {
            return {
                id: rule.id,
                label: rule.label,
                src: `${ICON_BASE}/${rule.file}`,
                mono: rule.mono
            };
        }
    }
    return null;
}

export function renderAiBrandIconHtml(candidates, { size = 13, fallback = '✦' } = {}) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    const icon = resolveAiBrandIcon(...list);
    if (!icon) {
        return `<span class="ai-brand-fallback" aria-hidden="true">${escapeAttr(fallback)}</span>`;
    }
    const px = Math.max(10, Math.min(32, Number(size) || 13));
    return `<img class="ai-brand-icon ${icon.mono ? 'is-mono' : ''}" src="${escapeAttr(icon.src)}" width="${px}" height="${px}" alt="" aria-hidden="true" decoding="async" />`;
}

export function createAiBrandIconElement(candidates, { size = 13, fallback = '✦' } = {}) {
    const list = Array.isArray(candidates) ? candidates : [candidates];
    const icon = resolveAiBrandIcon(...list);
    if (!icon) {
        const span = document.createElement('span');
        span.className = 'ai-brand-fallback';
        span.setAttribute('aria-hidden', 'true');
        span.textContent = fallback;
        return span;
    }
    const img = document.createElement('img');
    const px = Math.max(10, Math.min(32, Number(size) || 13));
    img.className = `ai-brand-icon ${icon.mono ? 'is-mono' : ''}`;
    img.src = icon.src;
    img.width = px;
    img.height = px;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.decoding = 'async';
    return img;
}
