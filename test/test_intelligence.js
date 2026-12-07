/**
 * Stage 3C 回归测试：计划（Plan）与反思收件箱整理（Reflections）服务与 HTTP 路由。
 * 覆盖：文章待办/进行中任务提取（跳过代码块与已完成项）、侧车 todo/decision 关键点、
 * 离线规则聚类（共享标签 + 关键词重叠）、收件箱一键归类/移入活跃/归档，以及 HTTP 鉴权与降级。
 */
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 19063;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PIN = '654321';

async function request(route, options = {}, cookie = '') {
    const headers = {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(options.headers || {})
    };
    const response = await fetch(`${BASE_URL}${route}`, { ...options, headers });
    const body = await response.json().catch(() => null);
    return { response, body };
}

async function waitForServer(child) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`Server exited early: ${child.exitCode}`);
        try {
            const { response } = await request('/health');
            if (response.ok) return;
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Timed out waiting for intelligence test server');
}

async function runUnitChecks() {
    const { extractArticleTasks } = require(path.join(ROOT, 'scripts', 'coauthor', 'intelligence-service.js'));

    const md = [
        '# 发布清单',
        '- [ ] 完成灰度发布文档',
        '- [/] 核对监控告警阈值',
        '- [x] 已完成的历史项',
        '```markdown',
        '- [ ] 代码块内的示例不算待办',
        '```',
        '## 回滚预案',
        '1. [ ] 准备数据库降级脚本'
    ].join('\n');

    const tasks = extractArticleTasks(md);
    assert.strictEqual(tasks.length, 3, 'should extract open & in-progress tasks outside fences');
    assert.strictEqual(tasks[0].state, 'open');
    assert.strictEqual(tasks[0].sectionTitle, '发布清单');
    assert.strictEqual(tasks[1].state, 'in_progress');
    assert.strictEqual(tasks[2].sectionTitle, '回滚预案');
    assert.ok(tasks[2].text.includes('数据库降级脚本'));
}

async function runHttpChecks() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dumbpad-intel-'));
    const oldTs = Date.now() - 5 * 24 * 60 * 60 * 1000;

    // Seed workspace data before booting server
    fs.writeFileSync(path.join(dataDir, 'notepads.json'), JSON.stringify({
        notepads: [
            {
                id: 'note-alpha',
                name: 'Alpha 架构方案',
                file: 'note-alpha.txt',
                type: 'project',
                status: 'active',
                projects: ['alpha'],
                tags: ['arch'],
                createdAt: oldTs,
                updatedAt: Date.now(),
                version: 2
            },
            {
                id: 'note-inbox-1',
                name: '网关限流调研笔记',
                file: 'note-inbox-1.txt',
                type: 'scratch',
                status: 'inbox',
                projects: [],
                tags: ['gateway'],
                createdAt: oldTs,
                updatedAt: oldTs,
                version: 1
            },
            {
                id: 'note-archived',
                name: '历史归档文档',
                file: 'note-archived.txt',
                type: 'reference',
                status: 'archived',
                projects: ['alpha'],
                tags: [],
                createdAt: oldTs,
                updatedAt: oldTs,
                version: 1
            }
        ],
        currentNotepadId: 'note-alpha'
    }));
    fs.writeFileSync(path.join(dataDir, 'note-alpha.txt'), '# 架构\n- [ ] 补全压测报告\n- [/] 切换连接池配置\n- [x] 已完成');
    fs.writeFileSync(path.join(dataDir, 'note-inbox-1.txt'), '# 调研\n- [ ] 对比令牌桶与漏桶算法');
    fs.writeFileSync(path.join(dataDir, 'note-archived.txt'), '# 归档\n- [ ] 归档待办不应出现在计划中');

    fs.mkdirSync(path.join(dataDir, 'keypoints'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'keypoints', 'note-alpha.json'), JSON.stringify({
        schemaVersion: 1,
        keypoints: [
            { id: 'kp1', role: 'todo', label: '确认限流阈值', quote: '确认限流阈值', sectionSlug: '架构', createdAt: Date.now() },
            { id: 'kp2', role: 'decision', label: '采用本地优先存储', quote: '采用本地优先存储', sectionSlug: '架构', createdAt: Date.now() }
        ]
    }));

    fs.writeFileSync(path.join(dataDir, 'thoughts.json'), JSON.stringify([
        {
            id: 'th-1',
            text: '网关限流配置需要补充降级白名单',
            subItems: [{ id: 's1', text: '核对白名单接口', completed: false }],
            tags: ['gateway'],
            projects: [],
            status: 'inbox',
            completed: false,
            pinned: false,
            createdAt: oldTs,
            updatedAt: oldTs,
            version: 1
        },
        {
            id: 'th-2',
            text: 'Alpha 指标大盘已完成',
            subItems: [],
            tags: [],
            projects: ['alpha'],
            status: 'active',
            completed: true,
            pinned: false,
            createdAt: oldTs,
            updatedAt: oldTs,
            version: 1
        }
    ]));

    fs.writeFileSync(path.join(dataDir, 'today-drafts.json'), JSON.stringify([
        { id: 'dr-1', day: '2026-12-07', text: '临时记一条下午同步议题', updatedAt: Date.now() }
    ]));

    const child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            PORT: String(PORT),
            BASE_URL,
            DATA_DIR: dataDir,
            STORAGE_BACKEND: 'local',
            DUMBPAD_PIN: PIN,
            AI_BASE_URL: '',
            AI_AGENT_BASE_URL: '',
            AI_API_KEY: '',
            AI_AGENT_API_KEY: ''
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        await waitForServer(child);

        // 1. Auth gate
        const unauth = await request('/api/intelligence/plan');
        assert.strictEqual(unauth.response.status, 401);

        // Login
        const loginRes = await fetch(`${BASE_URL}/api/verify-pin`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: BASE_URL },
            body: JSON.stringify({ pin: PIN })
        });
        assert.strictEqual(loginRes.status, 200);
        const setCookies = typeof loginRes.headers.getSetCookie === 'function'
            ? loginRes.headers.getSetCookie()
            : [loginRes.headers.get('set-cookie')].filter(Boolean);
        const cookie = setCookies.map(c => c.split(';')[0]).join('; ');

        // 2. Plan aggregation
        const plan = await request('/api/intelligence/plan', {}, cookie);
        assert.strictEqual(plan.response.status, 200);
        assert.strictEqual(plan.body.stats.openArticleTodos, 3, 'active + inbox articles todos counted; archived excluded');
        assert.strictEqual(plan.body.stats.inProgressArticleTodos, 1);
        assert.strictEqual(plan.body.stats.keypointTodos, 1);
        assert.strictEqual(plan.body.stats.openThoughts, 1);
        assert.strictEqual(plan.body.stats.todayDrafts, 1);

        // Project filter
        const planAlpha = await request('/api/intelligence/plan?project=alpha', {}, cookie);
        assert.strictEqual(planAlpha.response.status, 200);
        assert.strictEqual(planAlpha.body.stats.openArticleTodos, 2);
        assert.strictEqual(planAlpha.body.stats.keypointTodos, 1);
        assert.strictEqual(planAlpha.body.stats.openThoughts, 0);

        // 3. Reflections: inbox + stale reminder + rule cluster (shared #gateway tag) + decisions
        const refl = await request('/api/intelligence/reflections?days=14', {}, cookie);
        assert.strictEqual(refl.response.status, 200);
        assert.strictEqual(refl.body.stats.inboxCount, 2, 'inbox article + inbox thought');
        assert.strictEqual(refl.body.stats.staleInboxCount, 2, 'both older than 3 days');
        assert.ok(refl.body.clusters.length >= 1, 'should discover shared #gateway rule cluster');
        assert.strictEqual(refl.body.clusters[0].suggestedProject.toLowerCase(), 'gateway');
        assert.strictEqual(refl.body.clusters[0].items.length, 2);
        assert.strictEqual(refl.body.decisions.length, 1);
        assert.strictEqual(refl.body.decisions[0].label, '采用本地优先存储');
        assert.strictEqual(refl.body.aiAvailable, false);

        // 4. AI summarize gracefully returns 503 when unconfigured
        const aiRes = await request('/api/intelligence/reflections/summarize', {
            method: 'POST',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({ days: 14 })
        }, cookie);
        assert.strictEqual(aiRes.response.status, 503);

        // 5. Batch triage: assign cluster items to #gateway & promote out of inbox
        const triage = await request('/api/intelligence/triage', {
            method: 'POST',
            headers: { Origin: BASE_URL },
            body: JSON.stringify({
                action: 'assign_project',
                project: 'gateway',
                items: [
                    { domain: 'notepad', id: 'note-inbox-1' },
                    { domain: 'thought', id: 'th-1' }
                ]
            })
        }, cookie);
        assert.strictEqual(triage.response.status, 200);
        assert.strictEqual(triage.body.count, 2);

        // Verify inbox is now empty & #gateway appears in available projects
        const reflAfter = await request('/api/intelligence/reflections?days=14', {}, cookie);
        assert.strictEqual(reflAfter.body.stats.inboxCount, 0, 'inbox should be cleared after triage');
        assert.ok(reflAfter.body.availableProjects.some(p => p.name === 'gateway'));

        // 6. Frontend entry decoupling: hosted on dedicated #toggle-reminders, leaving #toggle-plan/#toggle-reflections untouched
        const htmlSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
        const wbSrc = fs.readFileSync(path.join(ROOT, 'public', 'managers', 'desktop-workbench.js'), 'utf8');
        const appSrc = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
        assert.ok(htmlSrc.includes('id="toggle-reminders"'), 'index.html must expose #toggle-reminders button');
        assert.ok(wbSrc.includes("moveElementToSlot('toggle-reminders', railBottom)"), 'desktop railBottom must host #toggle-reminders');
        assert.ok(appSrc.includes("getElementById('toggle-reminders')") && appSrc.includes("panel.open('notifications')"),
            'app.js must wire #toggle-reminders to open intelligence notifications panel');

        console.log('test_intelligence: PASS');
    } finally {
        child.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 250));
        if (child.exitCode === null) child.kill('SIGKILL');
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

async function run() {
    await runUnitChecks();
    await runHttpChecks();
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
