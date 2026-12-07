/**
 * Built-in Article AI Assistant unit & HTTP integration tests:
 * Verifies progressive-disclosure system prompt, edit-history view (ledger + rejected proposals),
 * multi-round OpenAI-compatible tool-calling (`read_section`, `get_edit_history`,
 * `propose_article_edit`, `suggest_keypoint`), log append-only guard, and `/api/article-ai/*` routes.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
    createLedgerEntry,
    appendNotepadLedgerEntry,
    buildEditHistoryView
} = require('../scripts/coauthor/edit-ledger');
const {
    buildProposalRecord,
    saveNewProposal,
    rejectProposal
} = require('../scripts/coauthor/proposal-service');
const {
    getPublicArticleAiConfig,
    runArticleAiChat
} = require('../scripts/coauthor/article-ai-service');
const {
    buildExaEndpointUrl,
    getExaConfig,
    parseExaRpcResponseText
} = require('../scripts/coauthor/exa-mcp-client');

function mockSseStreamResponse(sseLines) {
    const encoder = new TextEncoder();
    let index = 0;
    return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
        body: {
            getReader() {
                return {
                    async read() {
                        if (index >= sseLines.length) return { done: true, value: undefined };
                        const chunk = encoder.encode(`${sseLines[index++]}\n\n`);
                        return { done: false, value: chunk };
                    }
                };
            }
        }
    };
}

function mockJsonResponse(payload) {
    const raw = JSON.stringify(payload);
    return {
        ok: true,
        status: 200,
        text: async () => raw,
        json: async () => payload
    };
}

async function testUnitToolCallingAndHistory() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-article-ai-unit-'));
    const prevDataDir = process.env.DATA_DIR;
    const prevBackend = process.env.STORAGE_BACKEND;
    process.env.DATA_DIR = tmpDir;
    process.env.STORAGE_BACKEND = 'local';
    delete require.cache[require.resolve('../scripts/storage')];
    const storage = require('../scripts/storage');
    try {
        // 1. Public config never leaks API key and returns both chat & insight models
        const cfg = getPublicArticleAiConfig({
            AI_BASE_URL: 'https://example.invalid/v1',
            AI_API_KEY: 'sk-super-secret-do-not-leak',
            AI_CHAT_MODEL: 'deepseek-v4.1-flash',
            AI_INSIGHT_MODEL: 'gpt-6.2-sol-a'
        });
        assert.strictEqual(cfg.enabled, true);
        assert.strictEqual(cfg.models.length, 2);
        assert.strictEqual(cfg.models[0].id, 'deepseek-v4.1-flash');
        assert.strictEqual(cfg.models[1].id, 'gpt-6.2-sol-a');
        assert.ok(!JSON.stringify(cfg).includes('sk-super-secret'), 'Public config must never expose apiKey');

        const disabledCfg = getPublicArticleAiConfig({ AI_BASE_URL: '', AI_API_KEY: '' });
        assert.strictEqual(disabledCfg.enabled, false);

        // 2. Seed storage with a project article, a ledger entry, and a rejected proposal
        await storage.init();

        const noteId = 'article-ai-test-1';
        const initialContent = [
            '# 架构决策录',
            '',
            '## 存储方案',
            '这里有一段很长的机密正文SECRET_SECTION_TEXT_DO_NOT_DUMP_UPFRONT，只能按需读取。',
            '',
            '## 共维边界',
            '所有 AI 改写必须走提案队列。'
        ].join('\n');

        const noteObj = {
            id: noteId,
            name: '架构决策录',
            type: 'project',
            status: 'active',
            projects: ['apollo'],
            version: 2,
            createdAt: Date.now() - 10000,
            updatedAt: Date.now()
        };
        const logNoteId = 'article-ai-log-1';
        const logNoteObj = {
            id: logNoteId,
            name: '研发日志',
            type: 'log',
            status: 'active',
            projects: ['apollo'],
            version: 1,
            createdAt: Date.now(),
            updatedAt: Date.now()
        };
        const meta = await storage.readNotepadsMeta();
        meta.notepads.push(noteObj, logNoteObj);
        await storage.saveNotepadsMeta(meta);
        await storage.writeNoteContent(noteObj, initialContent);
        await storage.writeNoteContent(logNoteObj, '# 研发日志\n\n## 今日记录\n已完成测试。');

        const ledgerEntry = createLedgerEntry({
            beforeContent: initialContent.replace('所有 AI 改写必须走提案队列。', 'AI 改写走提案。'),
            afterContent: initialContent,
            edits: [{ action: 'replace_section', section: '共维边界', text: '所有 AI 改写必须走提案队列。' }],
            baseVersion: 1,
            version: 2,
            actor: { type: 'agent', id: 'claude', label: 'claude' },
            summary: '明确 AI 改写必须走提案队列'
        });
        await appendNotepadLedgerEntry(storage, noteId, ledgerEntry);

        const rejectedRecord = buildProposalRecord({
            notepad: noteObj,
            currentContent: initialContent,
            afterContent: initialContent.replace('所有 AI 改写必须走提案队列。', '允许直接覆写。'),
            edits: [{ action: 'replace_section', section: '共维边界', text: '允许直接覆写。' }],
            actor: { type: 'agent', id: 'codex', label: 'codex' },
            summary: '提议改用直接覆写模式'
        });
        await saveNewProposal(storage, rejectedRecord);
        await rejectProposal({
            storage,
            proposalId: rejectedRecord.id,
            actor: { id: 'owner' },
            reason: '安全红线不允许静默直接覆写'
        });

        // 3. Verify buildEditHistoryView returns both ledger & rejected proposals with rejectReason
        const historyView = await buildEditHistoryView(storage, noteId, { limit: 10 });
        assert.strictEqual(historyView.totalEntries, 1);
        assert.strictEqual(historyView.entries[0].summary, '明确 AI 改写必须走提案队列');
        assert.strictEqual(historyView.rejectedProposals.length, 1);
        assert.strictEqual(historyView.rejectedProposals[0].rejectReason, '安全红线不允许静默直接覆写');

        // 4. Multi-round tool-calling loop with mock OpenAI-compatible fetchImpl
        let round = 0;
        const observedRequests = [];
        const mockFetch = async (_url, opts) => {
            round += 1;
            const body = JSON.parse(opts.body);
            observedRequests.push(body);

            if (round === 1) {
                // Verify progressive disclosure: system prompt has outline & context, NOT unread section body!
                const sysMsg = body.messages[0].content;
                assert.ok(sysMsg.includes('存储方案') && sysMsg.includes('共维边界'), 'System prompt must include L0 outline headings');
                assert.ok(sysMsg.includes('当前阅读/光标焦点小节 slug: 共维边界'), 'System prompt must include activeSectionSlug');
                assert.ok(sysMsg.includes('用户当前划选原文片段'), 'System prompt must include selectedText');
                assert.ok(!sysMsg.includes('SECRET_SECTION_TEXT_DO_NOT_DUMP_UPFRONT'), 'System prompt must NOT dump full article body upfront');

                return mockJsonResponse({
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [
                                {
                                    id: 'call_1',
                                    type: 'function',
                                    function: { name: 'read_section', arguments: JSON.stringify({ section: '存储方案' }) }
                                },
                                {
                                    id: 'call_2',
                                    type: 'function',
                                    function: { name: 'get_edit_history', arguments: JSON.stringify({ limit: 5 }) }
                                }
                            ]
                        }
                    }],
                    usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 }
                });
            }

            if (round === 2) {
                // Verify tool outputs were fed back to model
                const toolMsgs = body.messages.filter(m => m.role === 'tool');
                assert.strictEqual(toolMsgs.length, 2);
                assert.ok(toolMsgs[0].content.includes('SECRET_SECTION_TEXT_DO_NOT_DUMP_UPFRONT'));
                assert.ok(toolMsgs[1].content.includes('安全红线不允许静默直接覆写'));

                return mockJsonResponse({
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [
                                {
                                    id: 'call_3',
                                    type: 'function',
                                    function: {
                                        name: 'propose_article_edit',
                                        arguments: JSON.stringify({
                                            summary: '补充拒绝历史与审计说明',
                                            edits: [{
                                                action: 'replace_section',
                                                section: '共维边界',
                                                text: '所有 AI 改写必须走提案队列，且拒绝原因会被保留供后续 AI 参考。'
                                            }],
                                            citations: [{ type: 'note', id: noteId, label: '架构决策录' }]
                                        })
                                    }
                                },
                                {
                                    id: 'call_4',
                                    type: 'function',
                                    function: {
                                        name: 'suggest_keypoint',
                                        arguments: JSON.stringify({
                                            label: '提案队列红线',
                                            role: 'decision',
                                            quote: '所有 AI 改写必须走提案队列。',
                                            sectionSlug: '共维边界'
                                        })
                                    }
                                }
                            ]
                        }
                    }],
                    usage: { prompt_tokens: 210, completion_tokens: 60, total_tokens: 270 }
                });
            }

            return mockJsonResponse({
                choices: [{
                    message: {
                        role: 'assistant',
                        content: '已查阅存储方案与变更账本，并生成了 1 条待确认修改提案和 1 条关键点建议。'
                    }
                }],
                usage: { prompt_tokens: 260, completion_tokens: 30, total_tokens: 290 }
            });
        };

        const findNotepadById = async (id) => {
            const data = await storage.readNotepadsMeta();
            const notepad = (data.notepads || []).find(n => n.id === id) || null;
            return { notepad, data };
        };

        const emittedEvents = [];
        const broadcasts = [];
        const result = await runArticleAiChat({
            storage,
            findNotepadById,
            broadcastWebSocketMessage: (msg) => {
                if (msg?.type === 'proposals_update' && msg.proposal?.id) broadcasts.push(msg.proposal.id);
            },
            noteId,
            message: '结合历史帮我审校共维边界并提炼关键点',
            modelTier: 'chat',
            activeSectionSlug: '共维边界',
            selectedText: '所有 AI 改写必须走提案队列。',
            env: {
                AI_BASE_URL: 'https://example.invalid/v1',
                AI_API_KEY: 'sk-test',
                AI_CHAT_MODEL: 'deepseek-v4.1-flash'
            },
            fetchImpl: mockFetch,
            onEvent: (event, data) => emittedEvents.push({ event, data })
        });

        assert.strictEqual(round, 3);
        assert.ok(result.content.includes('待确认修改提案'));
        assert.strictEqual(result.usage.totalTokens, 160 + 270 + 290);
        assert.strictEqual(broadcasts.length, 1, 'onProposalCreated must fire once');

        const eventNames = emittedEvents.map(e => e.event);
        assert.ok(eventNames.includes('meta'));
        assert.ok(eventNames.includes('tool_start'));
        assert.ok(eventNames.includes('tool_done'));
        assert.ok(eventNames.includes('proposal'));
        assert.ok(eventNames.includes('keypoint_suggestion'));
        assert.ok(eventNames.includes('message'));
        assert.ok(eventNames.includes('usage'));

        // Verify original article prose was NOT mutated directly, while proposal IS persisted as pending!
        const noteAfter = await storage.readNoteContent(noteObj);
        assert.strictEqual(noteAfter, initialContent, 'Article AI must NEVER directly mutate article prose');
        const allProposals = await storage.listProposals({ targetId: noteId, limit: 20 });
        const createdProp = allProposals.find(p => p.id === broadcasts[0]);
        assert.ok(createdProp && createdProp.status === 'pending');
        assert.strictEqual(createdProp.actorLabel, 'deepseek-v4.1-flash');
        assert.strictEqual(createdProp.citations.length, 1);

        // 5. Verify log-type document rejects replace_section inside propose_article_edit
        let logRound = 0;
        const logMockFetch = async () => {
            logRound += 1;
            if (logRound === 1) {
                return mockJsonResponse({
                    choices: [{
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [{
                                id: 'call_log_1',
                                type: 'function',
                                function: {
                                    name: 'propose_article_edit',
                                    arguments: JSON.stringify({
                                        summary: '试图覆写日志',
                                        edits: [{
                                            action: 'replace_section',
                                            section: '今日记录',
                                            text: '篡改历史。'
                                        }]
                                    })
                                }
                            }]
                        }
                    }]
                });
            }
            return mockJsonResponse({
                choices: [{ message: { role: 'assistant', content: '日志类型只支持追加。' } }]
            });
        };

        const logEvents = [];
        await runArticleAiChat({
            storage,
            findNotepadById,
            noteId: logNoteId,
            message: '改写历史日志',
            env: { AI_BASE_URL: 'https://example.invalid/v1', AI_API_KEY: 'sk-test', AI_CHAT_MODEL: 'deepseek-v4.1-flash' },
            fetchImpl: logMockFetch,
            onEvent: (event, data) => logEvents.push({ event, data })
        });
        const logToolDone = logEvents.find(e => e.event === 'tool_done' && e.data.name === 'propose_article_edit');
        assert.ok(logToolDone && logToolDone.data.ok === false, 'Log-type note must block replace_section proposals');

        // 6. Verify true SSE streaming (`delta` chunks) + Exa MCP web search tool gating
        const exaFreeCfg = getExaConfig({});
        assert.strictEqual(exaFreeCfg.hasApiKey, false);
        assert.ok(buildExaEndpointUrl(exaFreeCfg).includes('dynamicHighlights=true'));
        const exaKeyCfg = getExaConfig({ EXA_API_KEY: 'exa-secret-123' });
        assert.strictEqual(exaKeyCfg.hasApiKey, true);
        assert.ok(buildExaEndpointUrl(exaKeyCfg).includes('exaApiKey=exa-secret-123'));
        const parsedExa = parseExaRpcResponseText('event: message\ndata: {"result":{"content":[{"type":"text","text":"Exa hello"}]}}\n\n');
        assert.strictEqual(parsedExa.result.content[0].text, 'Exa hello');

        let streamRound = 0;
        const streamingMockFetch = async (_url, opts) => {
            streamRound += 1;
            const reqBody = JSON.parse(opts.body);
            assert.strictEqual(reqBody.stream, true, 'Upstream chat/completions must request stream: true');
            const toolNames = (reqBody.tools || []).map(t => t.function.name);
            assert.ok(toolNames.includes('web_search_exa') && toolNames.includes('web_fetch_exa'), 'allowWebSearch=true must expose Exa tools');

            if (streamRound === 1) {
                return mockSseStreamResponse([
                    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_exa_1', type: 'function', function: { name: 'web_search_exa', arguments: '{"query":"Exa MCP",' } }] } }] })}`,
                    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"objective":"verify free hosted endpoint"}' } }] } }] })}`,
                    'data: [DONE]'
                ]);
            }
            return mockSseStreamResponse([
                `data: ${JSON.stringify({ choices: [{ delta: { content: '根据 [Exa 文档](https://exa.ai)：\n> 免费托管 MCP 地址为 ' } }] })}`,
                `data: ${JSON.stringify({ choices: [{ delta: { content: '`https://mcp.exa.ai/mcp`' } }] })}`,
                `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 90, completion_tokens: 25, total_tokens: 115 } })}`,
                'data: [DONE]'
            ]);
        };

        const mockExaFetch = async () => ({
            ok: true,
            status: 200,
            text: async () => 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Hosted Exa MCP URL: https://mcp.exa.ai/mcp"}]}}\n\n'
        });

        const streamEvents = [];
        const streamRes = await runArticleAiChat({
            storage,
            findNotepadById,
            noteId,
            message: '联网查一下 Exa MCP 免费地址',
            allowWebSearch: true,
            env: { AI_BASE_URL: 'https://example.invalid/v1', AI_API_KEY: 'sk-test', AI_CHAT_MODEL: 'deepseek-v4.1-flash' },
            fetchImpl: streamingMockFetch,
            exaFetchImpl: mockExaFetch,
            onEvent: (event, data) => streamEvents.push({ event, data })
        });
        const deltas = streamEvents.filter(e => e.event === 'delta').map(e => e.data.delta);
        assert.strictEqual(deltas.length, 2, 'Streaming response must emit incremental delta events');
        assert.ok(streamRes.content.includes('https://mcp.exa.ai/mcp'));
        assert.strictEqual(streamRes.usage.totalTokens, 115);

        // 7. Verify frontend safe Markdown renderer handles quotes, code blocks, lists, links, and escapes XSS
        const { renderArticleAiMarkdown } = await import('../public/managers/article-ai-panel.js');
        const rendered = renderArticleAiMarkdown([
            '> 引用第一行',
            '> 引用第二行',
            '',
            '```js',
            'const x = "<script>alert(1)</script>";',
            '```',
            '',
            '1. 查阅 [Exa](https://exa.ai/docs/get-started/exa-mcp)',
            '---'
        ].join('\n'));
        assert.ok(rendered.includes('<blockquote class="ai-md-quote">'), 'Must render > as blockquote');
        assert.ok(rendered.includes('<div class="ai-md-code-lang">js</div>') && rendered.includes('<pre class="ai-md-pre">'), 'Must render fenced code blocks');
        assert.ok(!rendered.includes('<script>'), 'Must escape raw script tags inside Markdown');
        assert.ok(rendered.includes('<a class="ai-md-link" href="https://exa.ai/docs/get-started/exa-mcp"'), 'Must render safe https links');
        assert.ok(rendered.includes('<hr class="ai-md-hr" />'), 'Must render horizontal rule');

        // 8. Verify get_canvas_projection executes projectCanvasToTopology without error
        const { buildStarterCanvasScene } = require('../scripts/canvas-projection');
        const canvasId = 'cv_article_ai_test';
        await storage.writeCanvasScene(canvasId, buildStarterCanvasScene('flowchart', '架构图'));
        let canvasRound = 0;
        const canvasEvents = [];
        await runArticleAiChat({
            storage,
            findNotepadById,
            noteId,
            message: `请解析画布 ${canvasId}`,
            allowCrossProject: true,
            env: { AI_BASE_URL: 'https://example.invalid/v1', AI_API_KEY: 'sk-test', AI_CHAT_MODEL: 'deepseek-v4.1-flash' },
            fetchImpl: async () => {
                canvasRound += 1;
                if (canvasRound === 1) {
                    return mockJsonResponse({
                        choices: [{
                            message: {
                                role: 'assistant',
                                content: null,
                                tool_calls: [{
                                    id: 'call_cv_1',
                                    type: 'function',
                                    function: { name: 'get_canvas_projection', arguments: JSON.stringify({ canvasId }) }
                                }]
                            }
                        }]
                    });
                }
                return mockJsonResponse({
                    choices: [{ message: { role: 'assistant', content: '画布拓扑解析完成。' } }]
                });
            },
            onEvent: (event, data) => canvasEvents.push({ event, data })
        });
        const cvDone = canvasEvents.find(e => e.event === 'tool_done' && e.data.name === 'get_canvas_projection');
        assert.ok(cvDone && cvDone.data.ok === true, `get_canvas_projection must succeed (got: ${JSON.stringify(cvDone)})`);
    } finally {
        if (prevDataDir === undefined) delete process.env.DATA_DIR;
        else process.env.DATA_DIR = prevDataDir;
        if (prevBackend === undefined) delete process.env.STORAGE_BACKEND;
        else process.env.STORAGE_BACKEND = prevBackend;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function testHttpRoutes() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-article-ai-http-'));
    const port = 19051;
    const baseUrl = `http://127.0.0.1:${port}`;
    const pin = '654321';
    const child = spawn(process.execPath, ['server.js'], {
        cwd: path.resolve(__dirname, '..'),
        env: {
            ...process.env,
            PORT: String(port),
            BASE_URL: baseUrl,
            DATA_DIR: tmpDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: pin,
            AI_BASE_URL: 'https://example.invalid/v1',
            AI_API_KEY: 'sk-http-test-secret',
            AI_CHAT_MODEL: 'deepseek-v4.1-flash',
            AI_INSIGHT_MODEL: 'gpt-6.2-sol-a'
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        const deadline = Date.now() + 15000;
        let ready = false;
        while (Date.now() < deadline) {
            try {
                const r = await fetch(`${baseUrl}/health`);
                if (r.ok) { ready = true; break; }
            } catch {}
            await new Promise(r => setTimeout(r, 150));
        }
        assert.strictEqual(ready, true, 'HTTP test server failed to start');

        const authHeaders = { Authorization: `Bearer ${pin}`, Origin: baseUrl, 'Content-Type': 'application/json' };

        const cfgRes = await fetch(`${baseUrl}/api/article-ai/config`, { headers: authHeaders });
        assert.strictEqual(cfgRes.status, 200);
        const cfg = await cfgRes.json();
        assert.strictEqual(cfg.enabled, true);
        assert.strictEqual(cfg.models.length, 2);
        assert.ok(!JSON.stringify(cfg).includes('sk-http-test-secret'));

        const badRes = await fetch(`${baseUrl}/api/article-ai/chat`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ noteId: '', message: '' })
        });
        assert.strictEqual(badRes.status, 400);

        const missingNoteRes = await fetch(`${baseUrl}/api/article-ai/chat`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ noteId: 'nonexistent-note-id', message: 'hi' })
        });
        assert.strictEqual(missingNoteRes.status, 200);
        const sseText = await missingNoteRes.text();
        assert.ok(sseText.includes('event: error') && sseText.includes('NOTEPAD_NOT_FOUND'),
            `Missing note must emit SSE NOTEPAD_NOT_FOUND error (got: ${sseText})`);
    } finally {
        child.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

async function run() {
    await testUnitToolCallingAndHistory();
    await testHttpRoutes();
    console.log('test_article_ai: PASS');
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
