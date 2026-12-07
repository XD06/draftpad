/**
 * 内置文章 AI 助手 HTTP/SSE 路由（GET /api/article-ai/config 与 POST /api/article-ai/chat）。
 * 提供流式工具调用进度、内嵌待确认提案卡与关键点建议卡，严格遵循鉴权与单向无环写锁约束。
 */
'use strict';

const {
    getPublicArticleAiConfig,
    runArticleAiChat
} = require('../scripts/coauthor/article-ai-service');

function writeSseEvent(res, eventName, payload) {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function registerArticleAiRoutes(app, context) {
    const {
        storage,
        findNotepadById,
        searchRegistry,
        broadcastWebSocketMessage
    } = context;

    app.get('/api/article-ai/config', (_req, res) => {
        res.set('Cache-Control', 'no-store, private');
        res.json(getPublicArticleAiConfig(process.env));
    });

    app.post('/api/article-ai/chat', async (req, res) => {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const noteId = String(body.noteId || '').trim();
        const message = String(body.message || '').trim();
        if (!noteId || !message) {
            return res.status(400).json({ error: 'noteId and message are required', code: 'INVALID_REQUEST' });
        }

        const cfg = getPublicArticleAiConfig(process.env);
        if (!cfg.enabled) {
            return res.status(503).json({
                error: '未配置 AI 模型（请检查 AI_BASE_URL / AI_API_KEY / AI_CHAT_MODEL）',
                code: 'AI_NOT_CONFIGURED'
            });
        }

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        const abortController = new AbortController();
        res.on('close', () => {
            if (!res.writableEnded) abortController.abort();
        });

        try {
            await runArticleAiChat({
                storage,
                findNotepadById,
                searchRegistry,
                broadcastWebSocketMessage,
                noteId,
                message,
                history: Array.isArray(body.history) ? body.history : [],
                modelTier: body.modelTier || 'chat',
                activeSectionSlug: body.activeSectionSlug || '',
                selectedText: body.selectedText || '',
                allowCrossProject: body.allowCrossProject !== false,
                allowWebSearch: body.allowWebSearch === true,
                signal: abortController.signal,
                onEvent: (eventName, payload) => writeSseEvent(res, eventName, payload)
            });
        } catch (err) {
            if (err?.name !== 'AbortError') {
                writeSseEvent(res, 'error', {
                    code: err?.code || 'ARTICLE_AI_FAILED',
                    error: err?.message || 'AI 分析失败，请稍后重试'
                });
            }
        } finally {
            if (!res.writableEnded) res.end();
        }
    });
}

module.exports = { registerArticleAiRoutes };
