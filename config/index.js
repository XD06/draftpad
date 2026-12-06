/**
 * Configuration module for DumbPad
 * Centralizes environment variable access and configuration settings
 */

const TRUST_PROXY = process.env.TRUST_PROXY === 'true' || false;
const TRUSTED_PROXY_IPS = process.env.TRUSTED_PROXY_IPS || '';

// 悬浮功能按钮的隐藏名单（黑名单）：列出的按钮不显示，但 DOM 与事件绑定原样保留，
// 改回配置就能放出来，不需要动代码。当前默认收起「快速记录（剪贴板）」入口，
// 让「反思」「计划」按钮显示出来（两个页面都还没实现，点击只会提示开发中）。
// 显式设置 DUMBPAD_HIDDEN_FLOATING_ACTIONS 会整体替换默认值；设置成空字符串表示
// 「什么都不隐藏」（两个按钮都显示）。
const DEFAULT_HIDDEN_FLOATING_ACTIONS = 'clipboard-import-trigger';

/**
 * 只做语法层面的解析（拆分 / 去空白 / 转小写 / 去重）。按钮 id 是否合法不在这里判断：
 * 哪些是功能入口、哪些是壳子必需的按钮只有前端知道（见
 * public/managers/floating-actions-config.js 的清单），服务端不重复维护一份。
 */
function parseHiddenFloatingActions(value) {
    const raw = value === undefined || value === null
        ? DEFAULT_HIDDEN_FLOATING_ACTIONS
        : String(value);
    return [...new Set(raw
        .split(',')
        .map(item => item.trim().toLowerCase())
        .filter(Boolean))];
}

const HIDDEN_FLOATING_ACTIONS = parseHiddenFloatingActions(process.env.DUMBPAD_HIDDEN_FLOATING_ACTIONS);

const ALLOWED_AGENT_WRITE_POLICIES = new Set(['proposal', 'direct']);
const MIN_AGENT_SECRET_LENGTH = 24;

/**
 * Parse DUMBPAD_AGENT_TOKENS ("name:policy:secret,name2:policy:secret2").
 * Entries with secret length < 24 or unknown policy are skipped with a warning.
 */
function parseAgentTokens(value) {
    const raw = String(value || '').trim();
    if (!raw) return [];
    const tokens = [];
    const seenNames = new Set();
    for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const firstColon = trimmed.indexOf(':');
        const secondColon = firstColon >= 0 ? trimmed.indexOf(':', firstColon + 1) : -1;
        if (firstColon <= 0 || secondColon <= firstColon + 1) {
            console.warn('[config] Ignoring malformed DUMBPAD_AGENT_TOKENS entry (expected name:policy:secret)');
            continue;
        }
        const name = trimmed.slice(0, firstColon).trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
        const writePolicy = trimmed.slice(firstColon + 1, secondColon).trim().toLowerCase();
        const secret = trimmed.slice(secondColon + 1).trim();
        if (!name || seenNames.has(name.toLowerCase())) {
            console.warn('[config] Ignoring DUMBPAD_AGENT_TOKENS entry with invalid or duplicate name');
            continue;
        }
        if (!ALLOWED_AGENT_WRITE_POLICIES.has(writePolicy)) {
            console.warn(`[config] Ignoring agent token "${name}": policy must be "proposal" or "direct"`);
            continue;
        }
        if (secret.length < MIN_AGENT_SECRET_LENGTH) {
            console.warn(`[config] Ignoring agent token "${name}": secret must be at least ${MIN_AGENT_SECRET_LENGTH} characters`);
            continue;
        }
        seenNames.add(name.toLowerCase());
        tokens.push({ name, writePolicy, secret });
    }
    return tokens;
}

const AGENT_TOKENS = parseAgentTokens(process.env.DUMBPAD_AGENT_TOKENS);

module.exports = {
    TRUST_PROXY,
    TRUSTED_PROXY_IPS,
    DEFAULT_HIDDEN_FLOATING_ACTIONS,
    parseHiddenFloatingActions,
    HIDDEN_FLOATING_ACTIONS,
    MIN_AGENT_SECRET_LENGTH,
    parseAgentTokens,
    AGENT_TOKENS,
};
