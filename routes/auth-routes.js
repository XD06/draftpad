const crypto = require('crypto');
const path = require('path');
const {
    SESSION_MS,
    TRUSTED_DEVICE_MS,
    generateTotpSecret
} = require('../scripts/security/auth-service');
const { parseAgentTokens } = require('../config');

// Module-level so server.js can reuse the exact format rule for its
// fail-fast startup check (a set-but-invalid PIN must never boot into the
// legacy fail-open path below).
function isValidPin(pin) {
    return typeof pin === 'string' && /^\d{4,10}$/.test(pin);
}

function registerAuthRoutes(app, context) {
    const {
        originValidationMiddleware,
        getClientIp,
        publicDir,
        pin: PIN,
        cookieName: COOKIE_NAME,
        cookieMaxAge,
        baseUrl: BASE_URL,
        nodeEnv: NODE_ENV,
        siteTitle: SITE_TITLE,
        buildVersion: BUILD_VERSION,
        assetVersioning = null,
        highlightLanguages: HIGHLIGHT_LANGUAGES,
        assetMaxFileBytes: ASSET_MAX_FILE_BYTES = 20 * 1024 * 1024,
        hiddenFloatingActions: HIDDEN_FLOATING_ACTIONS = [],
        agentTokens: configuredAgentTokens = null,
        authService = null,
        auditLogger = null
    } = context;
    const agentTokens = Array.isArray(configuredAgentTokens)
        ? configuredAgentTokens
        : parseAgentTokens(process.env.DUMBPAD_AGENT_TOKENS);
    const v2Enabled = Boolean(authService);
    const sessionCookieName = `${COOKIE_NAME}_session`;
    const deviceCookieName = `${COOKIE_NAME}_device`;
    const loginAttempts = new Map();
    const pendingSetups = new Map();
    const pendingRecoveries = new Map();
    const maxAttempts = Number(process.env.MAX_ATTEMPTS || 5);
    const lockoutMs = Number(process.env.LOCKOUT_TIME || 15) * 60 * 1000;
    const bootstrapToken = String(process.env.AUTH_BOOTSTRAP_TOKEN || '');
    // Hard cap on distinct rate-limit keys (see recordAttempt).
    const MAX_LOGIN_ATTEMPT_IPS = 10000;

    function secureCompare(left, right) {
        if (typeof left !== 'string' || typeof right !== 'string') return false;
        try {
            return crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));
        } catch {
            return false;
        }
    }

    function isLockedOut(ip) {
        const attempts = loginAttempts.get(ip);
        if (!attempts) return false;
        if (attempts.count < maxAttempts) return false;
        if (Date.now() - attempts.lastAttempt < lockoutMs) return true;
        loginAttempts.delete(ip);
        return false;
    }

    function recordAttempt(ip) {
        // Bound the table: a flood of distinct keys must not pin memory. The
        // Map keeps insertion order, so evicting the oldest key on overflow
        // keeps the newest (most relevant) attempt counters.
        if (!loginAttempts.has(ip) && loginAttempts.size >= MAX_LOGIN_ATTEMPT_IPS) {
            loginAttempts.delete(loginAttempts.keys().next().value);
        }
        const attempts = loginAttempts.get(ip) || { count: 0, lastAttempt: 0 };
        attempts.count += 1;
        attempts.lastAttempt = Date.now();
        loginAttempts.set(ip, attempts);
    }

    function resetAttempts(ip) {
        loginAttempts.delete(ip);
    }

    function validRedirect(value) {
        if (!value || typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false;
        return !value.includes('\\') && !/%2f|%5c/i.test(value);
    }

    function redirectTarget(req) {
        const requested = req.query?.redirect ? decodeURIComponent(req.query.redirect) : '/';
        return validRedirect(requested) ? requested : '/';
    }

    function cookieOptions(maxAge) {
        return {
            httpOnly: true,
            secure: Boolean(NODE_ENV === 'production' && String(BASE_URL || '').startsWith('https')),
            // 'lax' (not 'strict'): launching an installed PWA from the home
            // screen can arrive without a same-site initiator on some mobile
            // browsers, and 'strict' then drops the auth cookie on that first
            // navigation — the user is asked to re-enter the PIN/password on
            // every cold start. 'lax' still withholds the cookie from
            // cross-site POSTs, which is the CSRF-relevant part here.
            sameSite: 'lax',
            maxAge
        };
    }

    function sendAuthError(res, error) {
        const status = error?.status || 500;
        if (status >= 500) console.error('Authentication error:', error);
        res.status(status).json({ error: error?.message || 'Authentication failed', code: error?.code || 'AUTH_ERROR' });
    }

    function audit(type, req, outcome = 'success', details = {}) {
        if (!auditLogger) return;
        auditLogger.append({ type, actor: req.auth?.session?.sessionId || null, ip: getClientIp(req), outcome, details }).catch(error => {
            console.warn('Audit logging failed:', error.message);
        });
    }

    async function browserSession(req, { requireElevation = false } = {}) {
        if (!v2Enabled) return null;
        const token = req.cookies?.[sessionCookieName];
        const session = await authService.authorizeSession(token, { requireElevation });
        return { ...session, token };
    }

    async function authorizeRequest(req) {
        if (!v2Enabled) return { kind: 'legacy' };
        const authorization = String(req.headers.authorization || '');
        if (authorization.startsWith('Bearer ')) {
            const token = authorization.slice(7);
            const apiToken = await authService.authorizeApiToken(token);
            const needsWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
            const accepted = needsWrite
                ? apiToken.scopes.some(scope => scope === 'content:write' || scope === 'thoughts:write')
                : apiToken.scopes.some(scope => scope === 'content:read' || scope === 'thoughts:read');
            if (!accepted) {
                const error = new Error('API token does not include the required content scope');
                error.code = 'INSUFFICIENT_API_TOKEN_SCOPE';
                error.status = 403;
                throw error;
            }
            return { kind: 'api-token', apiToken };
        }
        return { kind: 'session', session: await browserSession(req) };
    }

    function setV2Cookies(res, result) {
        res.cookie(sessionCookieName, result.sessionToken, cookieOptions(SESSION_MS));
        if (result.deviceToken) res.cookie(deviceCookieName, result.deviceToken, cookieOptions(TRUSTED_DEVICE_MS));
    }

    function clearV2Cookies(res) {
        res.clearCookie(sessionCookieName, cookieOptions(0));
        res.clearCookie(deviceCookieName, cookieOptions(0));
    }

    function validateRateLimit(req, res) {
        const ip = getClientIp(req);
        if (!ip) {
            res.status(500).json({ error: 'Unable to determine client IP address' });
            return null;
        }
        if (isLockedOut(ip)) {
            res.status(429).json({ error: 'Too many attempts. Please try again later.' });
            return null;
        }
        return ip;
    }

    setInterval(() => {
        const now = Date.now();
        for (const [ip, attempts] of loginAttempts.entries()) {
            if (now - attempts.lastAttempt >= lockoutMs) loginAttempts.delete(ip);
        }
        for (const [id, setup] of pendingSetups.entries()) {
            if (setup.expiresAt <= now) pendingSetups.delete(id);
        }
        for (const [id, recovery] of pendingRecoveries.entries()) {
            if (recovery.expiresAt <= now) pendingRecoveries.delete(id);
        }
    }, 60000).unref();

    function sendAppShellHtml(res) {
        res.setHeader('Cache-Control', 'no-cache');
        if (assetVersioning) {
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.send(assetVersioning.renderIndexHtml());
        }
        return res.sendFile(path.join(publicDir, 'index.html'));
    }

    async function serveProtectedAppShell(req, res) {
        if (v2Enabled) {
            try {
                await browserSession(req);
                return sendAppShellHtml(res);
            } catch {
                return res.redirect(`/login?redirect=${encodeURIComponent(req.originalUrl)}`);
            }
        }
        if (!PIN || !isValidPin(PIN)) return sendAppShellHtml(res);
        if (!secureCompare(req.cookies?.[COOKIE_NAME], PIN)) {
            return res.redirect(`/login?redirect=${encodeURIComponent(req.originalUrl)}`);
        }
        return sendAppShellHtml(res);
    }

    app.get('/', originValidationMiddleware, serveProtectedAppShell);
    app.get('/index.html', originValidationMiddleware, serveProtectedAppShell);

    app.get('/login', async (req, res) => {
        if (v2Enabled) {
            try {
                await browserSession(req);
                return res.redirect(redirectTarget(req));
            } catch {}
            return res.sendFile(path.join(publicDir, 'login.html'));
        }
        if (!PIN || !isValidPin(PIN) || secureCompare(req.cookies?.[COOKIE_NAME], PIN)) {
            return res.redirect(redirectTarget(req));
        }
        return res.sendFile(path.join(publicDir, 'login.html'));
    });

    app.post('/api/verify-pin', (req, res) => {
        if (v2Enabled) return res.status(410).json({ error: 'PIN login has been replaced by the configured authentication flow' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        const pin = req.body?.pin;
        if (!PIN) return res.json({ success: true });
        if (!isValidPin(pin) || !secureCompare(pin, PIN)) {
            recordAttempt(ip);
            return res.status(401).json({ success: false, error: 'Invalid PIN', attemptsLeft: Math.max(0, maxAttempts - (loginAttempts.get(ip)?.count || 0)) });
        }
        resetAttempts(ip);
        res.cookie(COOKIE_NAME, pin, cookieOptions(cookieMaxAge));
        return res.json({ success: true });
    });

    app.get('/api/pin-required', (req, res) => {
        if (v2Enabled) return res.json({ required: false, mode: 'v2', locked: false });
        const ip = getClientIp(req);
        // No PIN length here: the endpoint is unauthenticated and a precise
        // length would shrink a brute-force search space before any attempt.
        return res.json({ required: Boolean(PIN && isValidPin(PIN)), locked: ip ? isLockedOut(ip) : true });
    });

    app.get('/api/auth/status', async (req, res) => {
        if (!v2Enabled) return res.json({ mode: 'legacy', initialized: false, siteTitle: SITE_TITLE });
        const status = await authService.status();
        return res.json({ mode: status.initialized ? 'login' : 'setup', initialized: status.initialized, siteTitle: SITE_TITLE });
    });

    app.post('/api/auth/setup/start', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        try {
            const status = await authService.status();
            if (status.initialized) return res.status(409).json({ error: 'Authentication is already initialized' });
            const validLegacyPin = PIN && secureCompare(String(req.body?.legacyPin || ''), PIN);
            const validBootstrap = bootstrapToken && secureCompare(String(req.body?.bootstrapToken || ''), bootstrapToken);
            if (!validLegacyPin && !validBootstrap) {
                recordAttempt(ip);
                return res.status(401).json({ error: 'Legacy PIN or bootstrap token is required' });
            }
            const secret = generateTotpSecret();
            const id = crypto.randomUUID();
            pendingSetups.set(id, {
                password: req.body?.password,
                totpSecret: secret,
                deviceLabel: req.body?.deviceLabel,
                expiresAt: Date.now() + 10 * 60 * 1000
            });
            resetAttempts(ip);
            return res.json({
                setupId: id,
                totpSecret: secret,
                otpAuthUri: `otpauth://totp/${encodeURIComponent(SITE_TITLE)}:administrator?secret=${secret}&issuer=${encodeURIComponent(SITE_TITLE)}&algorithm=SHA1&digits=6&period=30`
            });
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.post('/api/auth/setup/confirm', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        const setup = pendingSetups.get(String(req.body?.setupId || ''));
        if (!setup || setup.expiresAt <= Date.now()) return res.status(400).json({ error: 'Authentication setup has expired' });
        try {
            const initialized = await authService.initialize({ password: setup.password, totpSecret: setup.totpSecret, totpCode: req.body?.totpCode });
            const login = await authService.authenticate({
                password: setup.password,
                totpCode: req.body?.totpCode,
                deviceLabel: setup.deviceLabel
            });
            pendingSetups.delete(String(req.body?.setupId || ''));
            setV2Cookies(res, login);
            resetAttempts(ip);
            audit('auth.setup', req);
            return res.json({
                success: true,
                recoveryCodes: initialized.recoveryCodes,
                expiresAt: login.expiresAt,
                deviceTrustLimited: login.deviceTrustLimited
            });
        } catch (error) {
            recordAttempt(ip);
            return sendAuthError(res, error);
        }
    });

    app.post('/api/auth/login', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        try {
            const login = await authService.authenticate({
                password: req.body?.password,
                totpCode: req.body?.totpCode,
                trustedDeviceToken: req.cookies?.[deviceCookieName],
                trustDevice: req.body?.trustDevice !== false,
                deviceLabel: req.body?.deviceLabel
            });
            resetAttempts(ip);
            setV2Cookies(res, login);
            audit('auth.login', req);
            return res.json({
                success: true,
                expiresAt: login.expiresAt,
                deviceExpiresAt: login.deviceExpiresAt,
                deviceTrustLimited: login.deviceTrustLimited
            });
        } catch (error) {
            recordAttempt(ip);
            return sendAuthError(res, error);
        }
    });

    app.post('/api/auth/recovery/start', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        try {
            await authService.validateRecovery({ password: req.body?.password, recoveryCode: req.body?.recoveryCode });
            const id = crypto.randomUUID();
            const secret = generateTotpSecret();
            pendingRecoveries.set(id, {
                password: req.body?.password,
                recoveryCode: req.body?.recoveryCode,
                totpSecret: secret,
                deviceLabel: req.body?.deviceLabel,
                expiresAt: Date.now() + 10 * 60 * 1000
            });
            resetAttempts(ip);
            return res.json({
                recoveryId: id,
                totpSecret: secret,
                otpAuthUri: `otpauth://totp/${encodeURIComponent(SITE_TITLE)}:administrator?secret=${secret}&issuer=${encodeURIComponent(SITE_TITLE)}&algorithm=SHA1&digits=6&period=30`
            });
        } catch (error) {
            recordAttempt(ip);
            return sendAuthError(res, error);
        }
    });

    app.post('/api/auth/recovery/confirm', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        const recovery = pendingRecoveries.get(String(req.body?.recoveryId || ''));
        if (!recovery || recovery.expiresAt <= Date.now()) return res.status(400).json({ error: 'Recovery setup has expired' });
        try {
            const login = await authService.recover({
                password: recovery.password,
                recoveryCode: recovery.recoveryCode,
                totpSecret: recovery.totpSecret,
                totpCode: req.body?.totpCode,
                deviceLabel: recovery.deviceLabel
            });
            pendingRecoveries.delete(String(req.body?.recoveryId || ''));
            setV2Cookies(res, login);
            resetAttempts(ip);
            audit('auth.recovery', req);
            return res.json({ success: true, expiresAt: login.expiresAt, deviceTrustLimited: login.deviceTrustLimited });
        } catch (error) {
            recordAttempt(ip);
            return sendAuthError(res, error);
        }
    });

    // Rate-limited like login: with a hijacked session cookie this endpoint is
    // the only thing standing between an attacker and the destructive
    // data-management operations, so its TOTP check must not be enumerable.
    app.post('/api/auth/elevate', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        const ip = validateRateLimit(req, res);
        if (!ip) return;
        try {
            const result = await authService.elevate(req.cookies?.[sessionCookieName], req.body?.totpCode);
            resetAttempts(ip);
            audit('auth.elevate', req);
            return res.json({ success: true, ...result });
        } catch (error) {
            recordAttempt(ip);
            return sendAuthError(res, error);
        }
    });

    app.post('/api/auth/logout', (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        authService.revokeSession(req.cookies?.[sessionCookieName]).catch(error => console.warn('Authentication logout cleanup failed:', error.message));
        audit('auth.logout', req);
        clearV2Cookies(res);
        return res.json({ success: true });
    });

    app.post('/api/auth/api-tokens', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        try {
            const result = await authService.createApiToken(req.cookies?.[sessionCookieName], req.body || {});
            audit('auth.api-token.create', req, 'success', { tokenId: result.id });
            return res.status(201).json(result);
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.get('/api/auth/api-tokens', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        try {
            return res.json({ tokens: await authService.listApiTokens(req.cookies?.[sessionCookieName]) });
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.delete('/api/auth/api-tokens/:tokenId', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        try {
            const result = await authService.revokeApiToken(req.cookies?.[sessionCookieName], req.params.tokenId);
            audit('auth.api-token.revoke', req, 'success', { tokenId: req.params.tokenId });
            return res.json(result);
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.get('/api/auth/devices', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        try {
            return res.json({ devices: await authService.listDevices(req.cookies?.[sessionCookieName]) });
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.delete('/api/auth/devices/:deviceId', async (req, res) => {
        if (!v2Enabled) return res.status(404).json({ error: 'Authentication V2 is disabled' });
        try {
            const result = await authService.revokeDevice(req.cookies?.[sessionCookieName], req.params.deviceId);
            audit('auth.device.revoke', req, 'success', { deviceId: req.params.deviceId });
            return res.json(result);
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.get('/api/config', (req, res) => {
        res.json({
            siteTitle: SITE_TITLE,
            baseUrl: process.env.BASE_URL,
            version: BUILD_VERSION,
            highlightLanguages: HIGHLIGHT_LANGUAGES,
            assetMaxFileBytes: ASSET_MAX_FILE_BYTES,
            hiddenFloatingActions: HIDDEN_FLOATING_ACTIONS,
            authMode: v2Enabled ? 'v2' : 'legacy'
        });
    });

    function matchLegacyAgentToken(bearer) {
        if (!bearer || agentTokens.length === 0) return null;
        for (const entry of agentTokens) {
            if (secureCompare(bearer, entry.secret)) return entry;
        }
        return null;
    }

    function defaultHumanActor() {
        return { kind: 'human', id: 'human', label: 'Owner', writePolicy: 'direct' };
    }

    app.use('/api', async (req, res, next) => {
        if (req.path === '/verify-pin' || req.path === '/pin-required' || req.path === '/config' || req.path === '/meta') {
            return next();
        }
        if (req.path.startsWith('/auth/')) {
            // Explicitly block agent Bearer tokens from accessing /api/auth/*
            const authHeader = String(req.headers.authorization || '');
            if (authHeader.startsWith('Bearer ')) {
                const bearer = authHeader.slice(7);
                if (!v2Enabled && matchLegacyAgentToken(bearer)) {
                    return res.status(403).json({ error: 'Agent tokens cannot access authentication management endpoints', code: 'AGENT_FORBIDDEN' });
                }
                if (v2Enabled) {
                    try {
                        const apiToken = await authService.authorizeApiToken(bearer);
                        if (apiToken?.role === 'agent') {
                            return res.status(403).json({ error: 'Agent tokens cannot access authentication management endpoints', code: 'AGENT_FORBIDDEN' });
                        }
                    } catch {}
                }
            }
            return next();
        }
        try {
            if (!v2Enabled) {
                const authorization = String(req.headers.authorization || '');
                const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
                const matchedAgent = matchLegacyAgentToken(bearer);
                if (matchedAgent) {
                    req.auth = { kind: 'agent-token', agentName: matchedAgent.name };
                    req.actor = {
                        kind: 'agent',
                        id: `agent:${matchedAgent.name}`,
                        label: matchedAgent.name,
                        writePolicy: matchedAgent.writePolicy
                    };
                } else {
                    if (PIN && isValidPin(PIN)) {
                        const bearerOk = secureCompare(bearer, PIN);
                        const cookieOk = secureCompare(req.cookies?.[COOKIE_NAME], PIN);
                        if (!bearerOk && !cookieOk) {
                            return res.status(401).json({ error: 'Unauthorized' });
                        }
                        // Sliding renewal: refresh the browser cookie on authenticated
                        // activity so an active session never expires mid-use. Bearer/API
                        // token clients are stateless and intentionally excluded.
                        if (cookieOk) {
                            res.cookie(COOKIE_NAME, PIN, cookieOptions(cookieMaxAge));
                        }
                    }
                    req.auth = { kind: 'legacy' };
                    req.actor = defaultHumanActor();
                }
            } else {
                req.auth = await authorizeRequest(req);
                if (req.auth.kind === 'api-token' && req.auth.apiToken?.role === 'agent') {
                    const label = req.auth.apiToken.name || req.auth.apiToken.id;
                    req.actor = {
                        kind: 'agent',
                        id: `agent:${label}`,
                        label,
                        writePolicy: req.auth.apiToken.writePolicy || 'proposal'
                    };
                } else {
                    req.actor = defaultHumanActor();
                }
                // Sliding renewal for browser sessions: re-issue the session
                // cookie with its remaining (absolute) lifetime on
                // authenticated activity, at most once per hour, so an
                // actively used device is not bounced back to the login
                // screen once the original 30-day cookie maxAge lapses.
                // Mirrors the legacy PIN cookie sliding renewal below.
                if (req.auth.kind === 'session' && req.auth.session?.token) {
                    const remaining = Number(req.auth.session.expiresAt) - Date.now();
                    const renewWindowMs = SESSION_MS - 60 * 60 * 1000;
                    if (remaining > 0 && remaining < renewWindowMs) {
                        res.cookie(sessionCookieName, req.auth.session.token, cookieOptions(remaining));
                    }
                }
            }

            // Hard Agent guardrails: never allow agents to permanently delete
            // trash or access destructive data-management routes.
            if (req.actor?.kind === 'agent') {
                if (req.path.startsWith('/data-management')) {
                    return res.status(403).json({
                        error: 'Agents cannot access data management endpoints',
                        code: 'AGENT_FORBIDDEN'
                    });
                }
                if (req.method === 'DELETE' && (req.path === '/trash' || req.path.startsWith('/trash/'))) {
                    return res.status(403).json({
                        error: 'Agents cannot permanently delete or empty trash',
                        code: 'AGENT_FORBIDDEN'
                    });
                }
            }

            return next();
        } catch (error) {
            return sendAuthError(res, error);
        }
    });

    app.use('/api/data-management', async (req, res, next) => {
        if (!v2Enabled) return next();
        if (req.auth?.kind !== 'session') return res.status(403).json({ error: 'A browser session with recent verification is required' });
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
        try {
            await browserSession(req, { requireElevation: true });
            return next();
        } catch (error) {
            return sendAuthError(res, error);
        }
    });
}

module.exports = { registerAuthRoutes, isValidPin };
