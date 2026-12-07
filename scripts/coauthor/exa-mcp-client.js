/**
 * Exa MCP 联网搜索与网页抓取客户端（默认直连官方托管 https://mcp.exa.ai/mcp）。
 * 无 Key 时默认可用免费额度；在 .env 中配置可选 EXA_API_KEY 后自动携带鉴权以获得更高额度与检索质量。
 * 兼容 Streamable HTTP (text/event-stream) 与 application/json 两种 JSON-RPC 2.0 响应。
 */
'use strict';

const DEFAULT_EXA_MCP_URL = 'https://mcp.exa.ai/mcp';
const DEFAULT_EXA_TIMEOUT_MS = 20000;
const MAX_EXA_RESULT_CHARS = 6500;

function getExaConfig(env = process.env) {
    const rawUrl = String(env.EXA_MCP_URL || DEFAULT_EXA_MCP_URL).trim();
    const apiKey = String(env.EXA_API_KEY || '').trim();
    return {
        url: rawUrl || DEFAULT_EXA_MCP_URL,
        apiKey,
        hasApiKey: Boolean(apiKey)
    };
}

function buildExaEndpointUrl(cfg) {
    try {
        const parsed = new URL(cfg.url);
        if (!parsed.searchParams.has('dynamicHighlights')) {
            parsed.searchParams.set('dynamicHighlights', 'true');
        }
        if (cfg.apiKey && !parsed.searchParams.has('exaApiKey')) {
            parsed.searchParams.set('exaApiKey', cfg.apiKey);
        }
        return parsed.toString();
    } catch {
        return cfg.url;
    }
}

function parseExaRpcResponseText(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;

    // Direct JSON payload
    if (text.startsWith('{')) {
        try { return JSON.parse(text); } catch { /* fall through to SSE parse */ }
    }

    // Streamable HTTP SSE blocks: `event: message\ndata: {...}`
    let lastJson = null;
    for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
            lastJson = JSON.parse(payload);
        } catch {
            // Ignore partial or non-JSON comment lines
        }
    }
    return lastJson;
}

function extractMcpTextContent(rpcPayload) {
    if (!rpcPayload || typeof rpcPayload !== 'object') return '';
    if (rpcPayload.error) {
        const err = new Error(rpcPayload.error.message || 'Exa MCP returned an error');
        err.code = 'EXA_RPC_ERROR';
        throw err;
    }
    const contentList = Array.isArray(rpcPayload.result?.content) ? rpcPayload.result.content : [];
    const textParts = contentList
        .filter(item => item && typeof item.text === 'string')
        .map(item => item.text);
    const joined = textParts.join('\n\n').trim();
    if (rpcPayload.result?.isError) {
        const err = new Error(joined || 'Exa tool execution failed');
        err.code = 'EXA_TOOL_ERROR';
        throw err;
    }
    return joined;
}

async function callExaMcpTool({
    toolName,
    args,
    env = process.env,
    signal = null,
    fetchImpl = global.fetch,
    timeoutMs = DEFAULT_EXA_TIMEOUT_MS
}) {
    const cfg = getExaConfig(env);
    const endpoint = buildExaEndpointUrl(cfg);
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
    };
    if (cfg.apiKey) {
        headers['x-api-key'] = cfg.apiKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onOuterAbort, { once: true });

    try {
        const resp = await fetchImpl(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: Date.now(),
                method: 'tools/call',
                params: {
                    name: toolName,
                    arguments: args
                }
            }),
            signal: controller.signal
        });
        const rawText = await resp.text();
        if (!resp.ok) {
            return {
                ok: false,
                error: `Exa MCP HTTP ${resp.status}: ${rawText.slice(0, 180)}`
            };
        }
        const parsed = parseExaRpcResponseText(rawText);
        const text = extractMcpTextContent(parsed);
        const truncated = text.length > MAX_EXA_RESULT_CHARS;
        return {
            ok: true,
            provider: 'exa',
            hasApiKey: cfg.hasApiKey,
            content: truncated ? `${text.slice(0, MAX_EXA_RESULT_CHARS)}\n\n[...内容已截断]` : text,
            truncated
        };
    } catch (err) {
        if (err?.name === 'AbortError') {
            if (signal?.aborted) throw err;
            return { ok: false, error: 'Exa 联网搜索超时，请稍后重试' };
        }
        return { ok: false, error: err?.message || 'Exa 联网调用失败' };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onOuterAbort);
    }
}

async function callExaWebSearch({
    query,
    objective = '',
    numResults = 5,
    env = process.env,
    signal = null,
    fetchImpl = global.fetch
}) {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) return { ok: false, error: 'query is required' };
    const cleanObjective = String(objective || '').trim() || `Find accurate, up-to-date information about: ${cleanQuery}`;
    const safeNum = Math.max(1, Math.min(8, Number(numResults) || 5));
    return callExaMcpTool({
        toolName: 'web_search_exa',
        args: {
            query: cleanQuery,
            objective: cleanObjective,
            numResults: safeNum
        },
        env,
        signal,
        fetchImpl
    });
}

async function callExaWebFetch({
    urls,
    maxCharacters = 3000,
    env = process.env,
    signal = null,
    fetchImpl = global.fetch
}) {
    const cleanUrls = (Array.isArray(urls) ? urls : [urls])
        .map(u => String(u || '').trim())
        .filter(u => /^https?:\/\//i.test(u))
        .slice(0, 3);
    if (!cleanUrls.length) return { ok: false, error: 'At least one http(s) URL is required' };
    const safeChars = Math.max(500, Math.min(6000, Number(maxCharacters) || 3000));
    return callExaMcpTool({
        toolName: 'web_fetch_exa',
        args: {
            urls: cleanUrls,
            maxCharacters: safeChars
        },
        env,
        signal,
        fetchImpl
    });
}

module.exports = {
    DEFAULT_EXA_MCP_URL,
    getExaConfig,
    buildExaEndpointUrl,
    parseExaRpcResponseText,
    callExaWebSearch,
    callExaWebFetch
};
