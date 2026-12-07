/*
 * Express HTTP route handlers for Stage 3C Plan & Reflections workspaces:
 * rule-first todo aggregation, inbox periodic clustering/review, 1-click triage
 * mutations, and optional AI periodic summary generation.
 */
'use strict';

const {
    buildPlanSnapshot,
    buildReflectionsSnapshot,
    applyTriageAction,
    generateReflectionAiSummary
} = require('../scripts/coauthor/intelligence-service');

function registerIntelligenceRoutes(app, context) {
    const {
        storage,
        broadcastWebSocketMessage = () => {}
    } = context;

    app.get('/api/intelligence/plan', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const project = String(req.query.project || '').trim();
            const snapshot = await buildPlanSnapshot({ storage, project });
            res.json(snapshot);
        } catch (err) {
            console.error('[intelligence] error building plan snapshot:', err);
            res.status(500).json({ error: 'Error building plan snapshot' });
        }
    });

    app.get('/api/intelligence/reflections', async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store, private');
            const days = Number(req.query.days) || 14;
            const project = String(req.query.project || '').trim();
            const snapshot = await buildReflectionsSnapshot({ storage, days, project });
            res.json(snapshot);
        } catch (err) {
            console.error('[intelligence] error building reflections snapshot:', err);
            res.status(500).json({ error: 'Error building reflections snapshot' });
        }
    });

    app.post('/api/intelligence/triage', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const items = Array.isArray(body.items) ? body.items : null;

            if (items && items.length > 0) {
                const results = [];
                for (const entry of items.slice(0, 24)) {
                    const out = await applyTriageAction({
                        storage,
                        domain: entry?.domain,
                        id: entry?.id,
                        action: body.action || entry?.action,
                        project: body.project || entry?.project
                    });
                    results.push(out);
                    broadcastTriageChange(broadcastWebSocketMessage, out);
                }
                return res.json({ ok: true, count: results.length, results });
            }

            const out = await applyTriageAction({
                storage,
                domain: body.domain,
                id: body.id,
                action: body.action,
                project: body.project
            });
            broadcastTriageChange(broadcastWebSocketMessage, out);
            return res.json({ ok: true, ...out });
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'TRIAGE_ERROR' });
            }
            console.error('[intelligence] triage error:', err);
            res.status(500).json({ error: 'Error applying triage action' });
        }
    });

    app.post('/api/intelligence/reflections/summarize', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const result = await generateReflectionAiSummary({
                storage,
                days: Number(body.days) || 14,
                project: String(body.project || '').trim(),
                mode: String(body.mode || 'chat').trim()
            });
            res.json(result);
        } catch (err) {
            if (err.statusCode) {
                return res.status(err.statusCode).json({ error: err.message, code: err.code || 'AI_SUMMARY_ERROR' });
            }
            console.error('[intelligence] AI summary error:', err);
            res.status(500).json({ error: 'Error generating AI reflection summary' });
        }
    });
}

function broadcastTriageChange(broadcast, outcome) {
    if (typeof broadcast !== 'function' || !outcome?.item) return;
    if (outcome.domain === 'notepad') {
        broadcast({
            type: 'notepad_change',
            action: 'update',
            notepadId: outcome.item.id,
            notepadName: outcome.item.name
        });
    } else if (outcome.domain === 'canvas') {
        broadcast({
            type: 'canvas_change',
            action: 'update',
            canvasId: outcome.item.id,
            canvasName: outcome.item.name,
            canvas: outcome.item
        });
    } else if (outcome.domain === 'thought') {
        broadcast({
            type: 'thought_change',
            action: 'update',
            thoughtId: outcome.item.id,
            thought: outcome.item
        });
    }
}

module.exports = { registerIntelligenceRoutes };
