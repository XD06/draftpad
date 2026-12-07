require('dotenv').config();
const express = require('express');
const compression = require('compression');
const { marked } = require('marked');
const cors = require('cors');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const { generatePWAManifest } = require("./scripts/pwa-manifest-generator")
const { getBuildVersion } = require('./scripts/build-version')
const { createAssetVersioning } = require('./scripts/asset-versioning')
const { originValidationMiddleware, getCorsOptions, validateOrigin } = require('./scripts/cors');
const { 
    sanitizeFilename, 
    getNotepadFilePath, 
    migrateAllNotepadsToNameBasedFiles, 
    migrateDefaultNotepad 
} = require('./scripts/notepad-migration');
const { TRUST_PROXY, TRUSTED_PROXY_IPS, HIDDEN_FLOATING_ACTIONS, AGENT_TOKENS } = require('./config');
const { getClientIp } = require('./utils/ipExtractor');
const { createSearchIndex } = require('./server/indexing');
const { createSearchRegistry } = require('./server/search/registry');
const { createNotepadSearchProvider } = require('./server/search/providers/notepad-provider');
const { createThoughtSearchProvider } = require('./server/search/providers/thought-provider');
const { createInstantDraftSearchProvider } = require('./server/search/providers/today-draft-provider');
const { createCanvasSearchProvider } = require('./server/search/providers/canvas-provider');
const { createWebSocketHub } = require('./server/websocket');
const storage = require('./scripts/storage');
const aiQueue = require('./scripts/ai-queue');
const s3PrefixTools = require('./scripts/s3-prefix-tools');
const localToS3Migration = require('./scripts/migrate-local-to-s3');
const s3Service = require('./scripts/s3-service');
const { registerAuthRoutes, isValidPin } = require('./routes/auth-routes');
const { createAuthServiceFromEnv } = require('./scripts/security/auth-service');
const { AuditLogger } = require('./scripts/security/audit-log');
const { registerAssetRoutes } = require('./routes/asset-routes');
const { registerAgentRoutes } = require('./routes/agent-routes');
const { registerCanvasRoutes } = require('./routes/canvas-routes');
const { registerMcpRoutes } = require('./routes/mcp-routes');
const { registerProposalRoutes } = require('./routes/proposal-routes');
const { registerArticleAiRoutes } = require('./routes/article-ai-routes');
const { registerIntelligenceRoutes } = require('./routes/intelligence-routes');
const { createIdempotencyStore } = require('./scripts/coauthor/idempotency-store');
const { registerDataManagementRoutes } = require('./routes/data-management-routes');
const { registerNoteRoutes } = require('./routes/note-routes');
const { registerNotepadRoutes } = require('./routes/notepad-routes');
const { registerMetaRoutes } = require('./routes/meta-routes');
const { registerSearchRoutes } = require('./routes/search-routes');
const { registerShareRoutes } = require('./routes/share-routes');
const { registerStaticRoutes } = require('./routes/static-routes');
const { registerThoughtRoutes } = require('./routes/thought-routes');
const { registerInstantDraftRoutes } = require('./routes/today-drafts-routes');
const { registerTrashRoutes } = require('./routes/trash-routes');
const { createAgentContextService } = require('./scripts/agent/agent-context-service');
const { createAgentModelClient } = require('./scripts/agent/agent-model-client');
const { createAgentRunService } = require('./scripts/agent/agent-run-service');
const { createAgentToolRegistry } = require('./scripts/agent/agent-tool-registry');
const { createAgentWorkflowRegistry } = require('./scripts/agent/agent-workflow-registry');
const { getMaxFileBytes } = require('./scripts/file-asset-policy');
const ipaddr = require('ipaddr.js');

function getAvailableHighlightLanguages() {
    const languagesDir = path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/languages');
    try {
        return fsSync.readdirSync(languagesDir)
            .filter(file => file.endsWith('.min.js'))
            .map(file => file.replace(/\.min\.js$/, ''))
            .filter(Boolean)
            .sort();
    } catch (err) {
        console.warn('Unable to read highlight.js language directory:', err.message);
        return ['javascript', 'json', 'markdown', 'plaintext'];
    }
}

const HIGHLIGHT_LANGUAGES = process.env.HIGHLIGHT_LANGUAGES
    ? process.env.HIGHLIGHT_LANGUAGES.split(',').map(lang => lang.trim())
    : getAvailableHighlightLanguages();

const app = express();
const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development'
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, "public");
const ASSETS_DIR = path.join(PUBLIC_DIR, "Assets");
const assetVersioning = createAssetVersioning({
    rootDir: __dirname,
    publicDir: PUBLIC_DIR,
    nodeEnv: NODE_ENV
});
const NOTEPADS_FILE = path.join(DATA_DIR, 'notepads.json');
const THOUGHTS_FILE = path.join(DATA_DIR, 'thoughts.json');
const SITE_TITLE = process.env.SITE_TITLE || 'DumbPad';
const PIN = process.env.DUMBPAD_PIN;
// Fail closed on a set-but-invalid PIN: the request-time auth gate treats an
// invalid PIN as "not configured" (legacy fail-open), so refusing to boot is
// the only way a format typo cannot silently disable authentication.
if (PIN && !isValidPin(PIN)) {
    console.error('FATAL: DUMBPAD_PIN is set but invalid. It must be 4-10 digits; refusing to start with authentication silently disabled.');
    process.exit(1);
}
const ASSET_MAX_FILE_BYTES = getMaxFileBytes();

const COOKIE_NAME = 'dumbpad_auth';
const COOKIE_MAX_AGE = process.env.COOKIE_MAX_AGE || 720; // default 720 hours (30 days); the legacy PIN cookie is sliding-renewed on activity
const cookieMaxAge = COOKIE_MAX_AGE * 60 * 60 * 1000; // hours -> ms
const authService = createAuthServiceFromEnv();
const auditLogger = authService
    ? new AuditLogger({ directory: process.env.AUTH_AUDIT_DIR || path.join(process.env.AUTH_STATE_DIR, 'audit'), key: authService.masterKey })
    : null;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const PAGE_HISTORY_COOKIE = 'dumbpad_page_history';
const PAGE_HISTORY_COOKIE_AGE = process.env.PAGE_HISTORY_COOKIE_AGE || 365; // defaults to 1 Year in days
const pageHistoryCookieAge = PAGE_HISTORY_COOKIE_AGE * 24 * 60 * 60 * 1000;
const MAX_FILENAME_COLLISION_ATTEMPTS = 100; // Maximum attempts to resolve filename collisions
const DEBUG_WS = process.env.DEBUG_WS === 'true';
// Never fall back to a world-known constant: a hardcoded default lets anyone
// who has read the source forge valid share tokens for any notepad id. When no
// dedicated secret and no PIN are configured we generate a random per-boot
// secret instead. Share links are only guaranteed stable when SHARE_SECRET is
// set (see .env.example), so this is a strict security improvement.
const SHARE_SECRET = process.env.SHARE_SECRET || PIN || crypto.randomBytes(32).toString('hex');
if (!process.env.SHARE_SECRET) {
    console.warn(PIN
        ? 'SECURITY: SHARE_SECRET is not set — deriving share tokens from DUMBPAD_PIN. Set a dedicated high-entropy SHARE_SECRET so tokens cannot be derived from the PIN.'
        : 'SECURITY: SHARE_SECRET is not set — using a random per-boot secret, so existing share links will break on restart. Set a stable SHARE_SECRET if you rely on shared links.');
}

function getShareToken(id) {
    return crypto.createHmac('sha256', SHARE_SECRET).update(id).digest('hex').substring(0, 16);
}

const packageJson = require('./package.json');
const VERSION = packageJson.version || '1.0.0';
let BUILD_VERSION = VERSION;

const server = app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
    console.log(`Base URL: ${BASE_URL}`);
    console.log(`Environment: ${NODE_ENV}`);
    console.log(`Version: ${VERSION}`);
});

// Configure proxy trust for secure IP extraction and cookie handling
// Only enable trust proxy when TRUSTED_PROXY_IPS is properly configured
if (TRUST_PROXY) {
    if (!TRUSTED_PROXY_IPS || TRUSTED_PROXY_IPS.trim() === '') {
        // Critical security issue: TRUST_PROXY enabled without specifying trusted proxy IPs
        app.set('trust proxy', false);
        console.error('CRITICAL WARNING: TRUST_PROXY=true but TRUSTED_PROXY_IPS is not set or empty.');
        console.error('Trust proxy is disabled for security. Set TRUSTED_PROXY_IPS to enable proxy trust.');
        console.error('Example: TRUSTED_PROXY_IPS="127.0.0.1 # localhost, ::1 # IPv6 localhost, 10.0.0.0/8 # internal"');
    } else {
        // Parse and validate TRUSTED_PROXY_IPS (comma-separated list with optional inline comments)
        // Supports shell-style inline comments: "172.17.0.1 # Docker gateway, 10.0.0.0/8 # Internal"
        const trustedProxies = TRUSTED_PROXY_IPS
            .split(',')
            .map(entry => {
                // Strip inline comments (anything after '#')
                const withoutComment = entry.split('#')[0];
                return withoutComment.trim();
            })
            .filter(ip => ip.length > 0)
            .filter(ip => {
                // Validate IP/CIDR using ipaddr.js for proper format checking
                // This prevents malformed IPs like 999.999.999.999 or :::::::: from being accepted
                // Also accepts 'loopback', 'linklocal', 'uniquelocal' keywords supported by Express
                const keywordPattern = /^(loopback|linklocal|uniquelocal)$/i;
                
                // Check if it's a valid Express keyword
                if (keywordPattern.test(ip)) {
                    return true;
                }
                
                try {
                    // Check if it contains CIDR notation
                    if (ip.includes('/')) {
                        const [addr, prefix] = ip.split('/');
                        const prefixNum = parseInt(prefix, 10);
                        
                        // Validate the address part
                        const parsed = ipaddr.process(addr);
                        
                        // Validate prefix length based on IP version
                        if (parsed.kind() === 'ipv4') {
                            if (isNaN(prefixNum) || prefixNum < 0 || prefixNum > 32) {
                                throw new Error('Invalid IPv4 prefix length');
                            }
                        } else if (parsed.kind() === 'ipv6') {
                            if (isNaN(prefixNum) || prefixNum < 0 || prefixNum > 128) {
                                throw new Error('Invalid IPv6 prefix length');
                            }
                        }
                        
                        return true;
                    } else {
                        // Validate as individual IP address
                        ipaddr.process(ip);
                        return true;
                    }
                } catch (e) {
                    console.warn(`Ignoring invalid proxy IP/CIDR entry: "${ip}" - ${e.message}`);
                    return false;
                }
            });
        
        if (trustedProxies.length === 0) {
            app.set('trust proxy', false);
            console.error('CRITICAL WARNING: TRUSTED_PROXY_IPS provided but contains no valid entries after parsing.');
            console.error('Trust proxy is disabled for security.');
        } else {
            // Configure Express to trust only specified proxy IPs
            app.set('trust proxy', trustedProxies);
            console.log('Proxy trust enabled for the following IPs/CIDRs:');
            trustedProxies.forEach(ip => console.log(`  - ${ip}`));
        }
    }
} else {
    app.set('trust proxy', false);
    console.log('Proxy trust disabled (secure default)');
}

// CORS setup
const corsOptions = getCorsOptions(BASE_URL);

// Middleware setup
app.use(cors(corsOptions));
app.use(compression({ threshold: 1024 }));
// Large JSON bodies are only legitimate on the content routes that carry
// whole documents; every other route — including the unauthenticated auth
// endpoints — is capped at 1MB so anonymous requests cannot force 50MB JSON
// parses. body-parser instances skip requests an earlier instance parsed.
for (const prefix of ['/api/notes', '/api/thoughts', '/api/notepads', '/api/instant-drafts', '/api/today-drafts']) {
    app.use(prefix, express.json({ limit: '50mb' }));
}
app.use('/api/canvases', express.json({ limit: '6mb' }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));
app.use(cookieParser());

// Serve static files (content-hashed ?v=<hash> matches get long-lived immutable caching)
app.use(assetVersioning.immutableStaticMiddleware);
app.use('/js/marked', express.static(
    path.join(__dirname, 'node_modules/marked/lib')
));
app.use('/js/marked-extended-tables', express.static(
    path.join(__dirname, 'node_modules/marked-extended-tables/src')
));
app.use('/js/marked-alert', express.static(
    path.join(__dirname, 'node_modules/marked-alert/dist')
));
app.use('/js/marked-highlight', express.static(
    path.join(__dirname, 'node_modules/marked-highlight/src')
));
app.use('/js/@highlightjs/highlight.min.js', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/highlight.min.js')
));
app.use('/vendor/vditor', express.static(
    path.join(__dirname, 'node_modules/vditor/dist')
));
app.use('/vendor/vditor-package', express.static(
    path.join(__dirname, 'node_modules/vditor')
));
app.use('/font', express.static(
    path.join(__dirname, 'font'),
    { maxAge: '30d', immutable: true }
));
// Dynamically serve highlight.js languages
HIGHLIGHT_LANGUAGES.forEach(lang => {
    if (lang) {
        app.use(`/js/@highlightjs/languages/${lang}.min.js`, express.static(
            path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/es/languages', `${lang}.min.js`)
        ));
    }
});
app.use('/css/@highlightjs/github-dark.min.css', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css')
));
app.use('/css/@highlightjs/github.min.css', express.static(
    path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles/github.min.css')
));

// Future enhancement: Support for all highlight.js themes
// Currently only serving light/dark GitHub themes for consistency
// To enable all themes, uncomment the following line and update theme selection logic:
// app.use('/css/@highlightjs', express.static(
//     path.join(__dirname, 'node_modules/@highlightjs/cdn-assets/styles')
// ));


generatePWAManifest(SITE_TITLE);
BUILD_VERSION = getBuildVersion(PUBLIC_DIR, VERSION);

// Security headers (lightweight helmet replacement — no extra dependency).
// Applied before any route so static, API, and share pages all get them.
// CSP allows unsafe-inline for scripts/styles to stay compatible with the
// existing inline scripts in the share page and login page; XSS is mitigated
// at the source (escapeHtml + sanitizeHtml) rather than relying on CSP alone.
// 应用自身不用摄像头/麦克风/定位/支付（全仓无 getUserMedia / MediaRecorder /
// geolocation 调用），默认一律关掉，需要时再按 origin 放开。
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:;");
    next();
});

registerStaticRoutes(app, {
    publicDir: PUBLIC_DIR,
    assetsDir: ASSETS_DIR,
    buildVersion: BUILD_VERSION,
    assetVersioning
});

app.use(express.static(path.join(__dirname, 'public'), {
    index: false
}));

const { broadcastWebSocketMessage, broadcastUpdate } = createWebSocketHub({
    server,
    validateOrigin,
    pin: PIN,
    cookieName: COOKIE_NAME,
    authService,
    authSessionCookieName: `${COOKIE_NAME}_session`,
    debug: DEBUG_WS
});

aiQueue.init({ storage, broadcast: broadcastWebSocketMessage });
setTimeout(() => {
    aiQueue.recoverStalePendingMeta()
        .catch(error => console.warn('[thought-ai] pending recovery failed:', error.message));
}, 1000);

registerAuthRoutes(app, {
    originValidationMiddleware,
    getClientIp,
    publicDir: PUBLIC_DIR,
    pin: PIN,
    cookieName: COOKIE_NAME,
    authService,
    auditLogger,
    cookieMaxAge,
    baseUrl: BASE_URL,
    nodeEnv: NODE_ENV,
    siteTitle: SITE_TITLE,
    buildVersion: BUILD_VERSION,
    assetVersioning,
    highlightLanguages: HIGHLIGHT_LANGUAGES,
    assetMaxFileBytes: ASSET_MAX_FILE_BYTES,
    hiddenFloatingActions: HIDDEN_FLOATING_ACTIONS,
    agentTokens: AGENT_TOKENS
});

registerShareRoutes(app, {
    storage,
    marked,
    baseUrl: BASE_URL,
    getShareToken
});

// Ensure data directory exists
async function ensureDataDir() {
    try {
        // Create data directory if it doesn't exist
        await fs.mkdir(DATA_DIR, { recursive: true });
        
        // Create notepads.json if it doesn't exist
        try {
            await fs.access(NOTEPADS_FILE);
            // If file exists, validate its structure
            const content = await fs.readFile(NOTEPADS_FILE, 'utf8');
            try {
                const data = JSON.parse(content);
                if (!data.notepads || !Array.isArray(data.notepads)) {
                    throw new Error('Invalid notepads structure');
                }
            } catch (err) {
                console.error('Invalid notepads.json detected. Backing up and rebuilding:', err);
                
                // 1) Backup the corrupted file to avoid silent data loss
                try {
                    const backupPath = path.join(DATA_DIR, `notepads.json.bak-${Date.now()}`);
                    await fs.rename(NOTEPADS_FILE, backupPath);
                    console.log(`Backed up corrupted notepads.json -> ${backupPath}`);
                } catch (backupErr) {
                    console.warn('Failed to backup corrupted notepads.json:', backupErr);
                }
                
                // 2) Best-effort rebuild from existing .txt files
                const notepads = [];
                const now = Date.now();
                notepads.push({ id: 'default', name: 'Default Notepad', createdAt: now, updatedAt: now });
                try {
                    const dataFiles = await fs.readdir(DATA_DIR);
                    const txtFiles = dataFiles
                        .filter(f => f.endsWith('.txt'))
                        .map(f => path.parse(f).name);
                    
                    for (const base of txtFiles) {
                        if (!base || base === 'default') continue;
                        let stats;
                        try {
                            stats = await fs.stat(path.join(DATA_DIR, `${base}.txt`));
                        } catch {
                            stats = { birthtimeMs: now, mtimeMs: now };
                        }
                        notepads.push({
                            id: base,
                            name: base,
                            createdAt: Math.floor(stats.birthtimeMs || now),
                            updatedAt: Math.floor(stats.mtimeMs || now),
                        });
                    }
                } catch (rebuildErr) {
                    console.warn('Failed to rebuild notepads list from data directory:', rebuildErr);
                }
                
                await fs.writeFile(NOTEPADS_FILE, JSON.stringify({ notepads }, null, 2), 'utf8');
            }
        } catch (err) {
            // File doesn't exist or can't be accessed, create it
            console.log('Creating new notepads.json');
            await fs.writeFile(NOTEPADS_FILE, JSON.stringify({
                notepads: [{ id: 'default', name: 'Default Notepad', createdAt: Date.now(), updatedAt: Date.now() }]
            }, null, 2), 'utf8');
        }

        // Ensure default notepad file exists
        await migrateDefaultNotepad(DATA_DIR);
    } catch (err) {
        console.error('Error initializing data directory:', err);
        throw err;
    }
}

async function loadNotepadsList() {
    const notepadsList = await getNotepadsFromDir();
    return notepadsList || [];
}

async function getNotepadsFromDir() {
    if (storage.backend === 's3') {
        const data = await storage.readNotepadsMeta();
        return data.notepads || [];
    }

    await ensureDataDir();
    let notepadsData = { notepads: [] };
    try {
        const fileContent = await fs.readFile(NOTEPADS_FILE, 'utf8');
        notepadsData = JSON.parse(fileContent);
    } catch (readError) {
        // If notepads.json doesn't exist or is invalid, start with an empty array
        if (readError.code !== 'ENOENT') {
            console.error('Error reading notepads.json:', readError);
        }
    }

    const notepads = notepadsData.notepads || [];

    const dataFiles = await fs.readdir(DATA_DIR);
    const txtFiles = dataFiles
        .filter(file => file.endsWith('.txt'))
        .map(file => path.parse(file).name); // Extract filename without extension

    // Find new files that don't match existing notepad IDs or sanitized names
    const newNotepads = [];
    for (const txtFile of txtFiles) {
        const matchesId = notepads.some(notepad => notepad.id === txtFile);
        const matchesSanitizedName = notepads.some(notepad => {
            const sanitizedName = sanitizeFilename(notepad.name);
            return sanitizedName === txtFile;
        });
        
        if (!matchesId && !matchesSanitizedName) {
            const uniqueName = generateUniqueName(txtFile, notepads);
            let stats;
            try {
                stats = await fs.stat(path.join(DATA_DIR, `${txtFile}.txt`));
            } catch (e) {
                stats = { birthtimeMs: Date.now(), mtimeMs: Date.now() };
            }
            newNotepads.push({ 
                id: txtFile, 
                name: uniqueName, 
                createdAt: Math.floor(stats.birthtimeMs || Date.now()), 
                updatedAt: Math.floor(stats.mtimeMs || Date.now())
            });
        }
    }

    // Self-heal (orphan .txt files + missing timestamps) inside the notepad
    // write lock with atomic write. The lock prevents a race with concurrent
    // DELETE (which removes meta then deletes the .txt file): without it, this
    // self-heal could re-add a notepad mid-deletion, resurrecting it as an
    // orphan meta entry pointing at a deleted file. We re-read the latest meta
    // inside the lock and re-check orphans against it.
    let resultNotepads = notepadsData.notepads;
    if (newNotepads.length > 0 || notepads.some(n => !n.createdAt || !n.updatedAt)) {
        resultNotepads = await storage.withNotepadWriteLock(async () => {
            const latest = await storage.readNotepadsMeta();
            const list = latest.notepads || [];
            const existingIds = new Set(list.map(n => n.id));
            const existingNames = new Set(list.map(n => sanitizeFilename(n.name)));
            const trulyOrphan = newNotepads.filter(n =>
                !existingIds.has(n.id) && !existingNames.has(n.id)
            );

            let changed = false;
            for (const notepad of list) {
                if (!notepad.createdAt || !notepad.updatedAt) {
                    try {
                        const filePath = await getNotepadFilePath(notepad, DATA_DIR);
                        const stats = await fs.stat(filePath);
                        notepad.createdAt = notepad.createdAt || Math.floor(stats.birthtimeMs || Date.now());
                        notepad.updatedAt = notepad.updatedAt || Math.floor(stats.mtimeMs || Date.now());
                    } catch (e) {
                        notepad.createdAt = notepad.createdAt || Date.now();
                        notepad.updatedAt = notepad.updatedAt || Date.now();
                    }
                    changed = true;
                }
            }

            if (trulyOrphan.length > 0) {
                console.log(`Added orphan notepads: ${trulyOrphan.map(n => n.id).join(', ')}`);
                latest.notepads = [...list, ...trulyOrphan];
                changed = true;
            }

            if (changed) {
                await storage.saveNotepadsMeta(latest);
            }
            return latest.notepads;
        });
    }

    return resultNotepads;
}

// Helper function to generate unique notepad name
function generateUniqueName(desiredName, existingNotepads) {
    const baseName = sanitizeFilename(String(desiredName || '')).length > 0
        ? String(desiredName)
        : 'Untitled';
    let uniqueName = baseName;
    let counter = 1;

    const hasCollision = (candidate) => {
        const candidateSanitized = sanitizeFilename(candidate).toLowerCase();
        if (!candidateSanitized || candidateSanitized === 'default') return true;
        return existingNotepads.some(notepad => (
            notepad.name === candidate
            || sanitizeFilename(String(notepad.name || '')).toLowerCase() === candidateSanitized
        ));
    };

    // Check both display-name equality and sanitized filename collisions so two
    // distinct titles (e.g. "A:B" vs "A/B") never map to the same storage file.
    while (hasCollision(uniqueName)) {
        uniqueName = `${baseName}-${counter}`;
        counter++;
    }

    return uniqueName;
}

const {
    indexNotepads,
    scheduleIndexNotepads,
    searchNotepads,
    searchNotepadsIfReady,
    getSearchCorpus,
    watchSearchDocuments
} = createSearchIndex({
    storage,
    dataDir: DATA_DIR,
    notepadsFile: NOTEPADS_FILE
});

// Global search: domain providers compose on the shared corpus / storage.
// Adding a data domain means appending one provider — route, response
// contract and the frontend result-type registry need no other changes.
const searchRegistry = createSearchRegistry({
    providers: [
        createNotepadSearchProvider({ getCorpus: getSearchCorpus, storage }),
        createThoughtSearchProvider({ storage }),
        createInstantDraftSearchProvider({ storage }),
        createCanvasSearchProvider({ storage })
    ]
});

// Interactive Agent runs deliberately live beside, not inside, the existing
// background aiQueue. They use only read-only context tools in phase A and
// persist derived run state through storage without touching Thought content.
const agentContextService = createAgentContextService({
    storage,
    // Agent candidate retrieval must never trigger the search index's lazy
    // full-content bootstrap. If indexing is not ready yet, context service
    // simply keeps relation/Thought candidates and marks search unavailable.
    searchNotepads: searchNotepadsIfReady
});
const agentToolRegistry = createAgentToolRegistry({
    contextService: agentContextService
});
const agentWorkflowRegistry = createAgentWorkflowRegistry();
const agentModelClient = createAgentModelClient();
const agentRunService = createAgentRunService({
    storage,
    contextService: agentContextService,
    toolRegistry: agentToolRegistry,
    workflowRegistry: agentWorkflowRegistry,
    modelClient: agentModelClient
});
agentRunService.init();

// Migrate existing ID-based files to name-based files
(async () => {
    console.log('Checking for notepad files to migrate...');
    const notepads = await loadNotepadsList();
    await migrateAllNotepadsToNameBasedFiles(notepads, DATA_DIR);
    
    // Initial indexing after migration is complete
    indexNotepads();
    watchSearchDocuments();
})();

/* API Endpoints */
registerDataManagementRoutes(app, {
    storage,
    s3PrefixTools,
    localToS3Migration,
    s3Service,
    auditLogger
});

registerAssetRoutes(app, {
    storage,
    originValidationMiddleware,
    maxFileBytes: ASSET_MAX_FILE_BYTES,
    broadcastUpdate,
    broadcastWebSocketMessage,
    scheduleIndexNotepads
});

registerThoughtRoutes(app, {
    storage,
    aiQueue,
    scheduleIndexNotepads,
    broadcastWebSocketMessage
});

registerInstantDraftRoutes(app, {
    storage,
    broadcastWebSocketMessage
});

registerAgentRoutes(app, {
    agentRunService
});

registerCanvasRoutes(app, {
    storage,
    broadcastWebSocketMessage
});

registerTrashRoutes(app, {
    storage,
    scheduleIndexNotepads,
    broadcastWebSocketMessage,
    withRelationWriteLock: aiQueue._private?.withRelationWriteLock
});

const idempotencyStore = createIdempotencyStore();

registerNoteRoutes(app, {
    storage,
    dataDir: DATA_DIR,
    baseUrl: BASE_URL,
    nodeEnv: NODE_ENV,
    pageHistoryCookie: PAGE_HISTORY_COOKIE,
    pageHistoryCookieAge,
    findNotepadById,
    broadcastUpdate,
    broadcastWebSocketMessage,
    scheduleIndexNotepads,
    idempotencyStore
});

registerProposalRoutes(app, {
    storage,
    findNotepadById,
    broadcastUpdate,
    broadcastWebSocketMessage,
    scheduleIndexNotepads,
    idempotencyStore
});

registerMcpRoutes(app, {
    storage,
    searchRegistry,
    findNotepadById,
    generateUniqueName,
    broadcastUpdate,
    broadcastWebSocketMessage,
    scheduleIndexNotepads,
    idempotencyStore
});

registerArticleAiRoutes(app, {
    storage,
    findNotepadById,
    searchRegistry,
    broadcastWebSocketMessage
});

registerIntelligenceRoutes(app, {
    storage,
    broadcastWebSocketMessage
});

registerNotepadRoutes(app, {
    storage,
    baseUrl: BASE_URL,
    nodeEnv: NODE_ENV,
    pageHistoryCookie: PAGE_HISTORY_COOKIE,
    pageHistoryCookieAge,
    loadNotepadsList,
    generateUniqueName,
    findNotepadById,
    broadcastUpdate,
    scheduleIndexNotepads
});

registerSearchRoutes(app, {
    searchRegistry
});

registerMetaRoutes(app, {
    storage,
    authService,
    aiQueue,
    agentModelClient,
    buildVersion: BUILD_VERSION,
    assetMaxFileBytes: ASSET_MAX_FILE_BYTES
});

// Helper function to find a notepad by ID
async function findNotepadById(id) {
    try {
        const data = await storage.readNotepadsMeta();
        const notepad = data.notepads.find(n => n.id === id);
        return { data, notepad };
    } catch (err) {
        throw new Error(`Error reading notepads file: ${err.message}`);
    }
}
