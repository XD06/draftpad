/*
 * Full-bleed Excalidraw canvas editor controller for DumbPad (#canvas/<id>).
 * Coordinates lazy mounting/unmounting, local draft recovery, debounced saves
 * with WebP preview upload, 409 conflict resolution, and WebSocket updates.
 */

import {
    getCanvas,
    saveCanvas,
    patchCanvas
} from './canvas-api-client.js';
import { mountCanvasEditor } from './excalidraw-host.js';

const SAVE_DEBOUNCE_MS = 1200;
const DRAFT_KEY_PREFIX = 'dumbpad_canvas_draft_v1_';

const externalDataUrlCache = new Map();

function escapeCanvasHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Failed to read image blob'));
        reader.readAsDataURL(blob);
    });
}

async function fetchExternalDataUrl(url) {
    if (externalDataUrlCache.has(url)) return externalDataUrlCache.get(url);
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`Failed to fetch canvas image (${res.status})`);
    const blob = await res.blob();
    const dataURL = await blobToDataUrl(blob);
    if (externalDataUrlCache.size >= 64) {
        const oldest = externalDataUrlCache.keys().next().value;
        if (oldest !== undefined) externalDataUrlCache.delete(oldest);
    }
    externalDataUrlCache.set(url, dataURL);
    return dataURL;
}

async function hydrateExternalSceneFiles(scene, knownExternalRefs) {
    if (!scene || !scene.files || typeof scene.files !== 'object') return scene;
    const entries = Object.entries(scene.files);
    if (entries.length === 0) return scene;

    let changed = false;
    const nextFiles = { ...scene.files };
    await Promise.all(entries.map(async ([fileId, entry]) => {
        if (!entry || typeof entry !== 'object') return;
        const url = typeof entry.url === 'string' ? entry.url.trim() : '';
        if (entry.assetId && url.startsWith('/api/assets/')) {
            knownExternalRefs.set(fileId, { assetId: entry.assetId, url });
        }
        if (entry.dataURL || !url.startsWith('/api/assets/')) return;
        try {
            const dataURL = await fetchExternalDataUrl(url);
            if (dataURL) {
                nextFiles[fileId] = { ...entry, dataURL };
                changed = true;
            }
        } catch (err) {
            console.warn('[canvas-manager] Failed to hydrate external image:', fileId, err);
        }
    }));

    return changed ? { ...scene, files: nextFiles } : scene;
}

function compactSceneFilesForPersistence(scene, knownExternalRefs) {
    if (!scene || !scene.files || typeof scene.files !== 'object') return scene;
    const entries = Object.entries(scene.files);
    if (entries.length === 0) return scene;

    let changed = false;
    const nextFiles = {};
    for (const [fileId, entry] of entries) {
        if (!entry || typeof entry !== 'object') {
            nextFiles[fileId] = entry;
            continue;
        }
        const known = knownExternalRefs.get(fileId);
        const assetId = entry.assetId || known?.assetId || '';
        const url = entry.url || known?.url || '';
        if (assetId && url.startsWith('/api/assets/')) {
            const { dataURL: _stripped, ...rest } = entry;
            nextFiles[fileId] = {
                ...rest,
                id: rest.id || fileId,
                assetId,
                url
            };
            changed = true;
        } else {
            nextFiles[fileId] = entry;
        }
    }
    return changed ? { ...scene, files: nextFiles } : scene;
}

function createMutationId() {
    return `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function sceneFingerprint(scene) {
    if (!scene || !Array.isArray(scene.elements)) return 'empty';
    const live = scene.elements.filter(el => el && !el.isDeleted);
    const fileKeys = scene.files && typeof scene.files === 'object' ? Object.keys(scene.files).sort().join(',') : '';
    let hash = `${live.length}|${scene.appState?.viewBackgroundColor || ''}|${fileKeys}`;
    for (let i = 0; i < live.length; i += 1) {
        const el = live[i];
        hash += `|${el.id}:${el.version ?? 0}:${el.versionNonce ?? 0}`;
    }
    return hash;
}

function readLocalDraft(canvasId) {
    try {
        const raw = localStorage.getItem(`${DRAFT_KEY_PREFIX}${canvasId}`);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function writeLocalDraft(canvasId, payload) {
    try {
        localStorage.setItem(`${DRAFT_KEY_PREFIX}${canvasId}`, JSON.stringify(payload));
    } catch {
        // Ignore quota errors on very large scenes
    }
}

function clearLocalDraft(canvasId) {
    try {
        localStorage.removeItem(`${DRAFT_KEY_PREFIX}${canvasId}`);
    } catch {}
}

export function createCanvasManager(options = {}) {
    const {
        container,
        onBack = () => {},
        onCanvasMetaUpdated = () => {},
        onToast = () => {}
    } = options;

    let activeCanvasId = null;
    let activeMeta = null;
    let baseVersion = 1;
    let host = null;
    let lastSavedFingerprint = '';
    let isDirty = false;
    let isSaving = false;
    let saveTimer = null;
    let pendingSaveRequested = false;
    let activeLoadSeq = 0;
    let returnContext = null;
    let conflictServerData = null;
    const recentMutationIds = new Set();
    const knownExternalRefs = new Map();

    let headerEl = null;
    let backBtnEl = null;
    let backLabelEl = null;
    let titleInputEl = null;
    let statusBadgeEl = null;
    let outlineBtnEl = null;
    let fitBtnEl = null;
    let exportBtnEl = null;
    let conflictBannerEl = null;
    let stageEl = null;
    let loadingOverlayEl = null;

    function ensureDom() {
        if (!container || headerEl) return;
        container.innerHTML = `
            <div class="canvas-topbar" role="toolbar" aria-label="画布顶部工具栏">
                <div class="canvas-topbar-left">
                    <button type="button" class="canvas-back-btn" id="canvas-back-btn" aria-label="返回">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <polyline points="15 18 9 12 15 6"></polyline>
                        </svg>
                        <span class="canvas-back-label" id="canvas-back-label">返回</span>
                    </button>
                    <input type="text" class="canvas-title-input" id="canvas-title-input" placeholder="未命名画布" maxlength="120" aria-label="画布名称" />
                </div>
                <div class="canvas-topbar-right">
                    <span class="canvas-sync-badge" id="canvas-sync-badge" data-state="synced">已同步</span>
                    <button type="button" class="canvas-tool-btn" id="canvas-outline-btn" title="思维导图大纲" aria-label="大纲" aria-pressed="false">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <line x1="8" y1="6" x2="21" y2="6"></line>
                            <line x1="8" y1="12" x2="21" y2="12"></line>
                            <line x1="8" y1="18" x2="21" y2="18"></line>
                            <line x1="3" y1="6" x2="3.01" y2="6"></line>
                            <line x1="3" y1="12" x2="3.01" y2="12"></line>
                            <line x1="3" y1="18" x2="3.01" y2="18"></line>
                        </svg>
                        <span>大纲</span>
                    </button>
                    <button type="button" class="canvas-tool-btn" id="canvas-fit-btn" title="适应画布" aria-label="适应画布">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M15 3h6v6"></path>
                            <path d="M9 21H3v-6"></path>
                            <path d="M21 3l-7 7"></path>
                            <path d="M3 21l7-7"></path>
                        </svg>
                    </button>
                    <button type="button" class="canvas-tool-btn" id="canvas-export-btn" title="导出图片" aria-label="导出图片">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                            <polyline points="7 10 12 15 17 10"></polyline>
                            <line x1="12" y1="15" x2="12" y2="3"></line>
                        </svg>
                    </button>
                </div>
            </div>
            <div class="canvas-conflict-banner" id="canvas-conflict-banner" hidden role="alert">
                <span class="canvas-conflict-text">画布已在其他设备更新，请选择处理方式：</span>
                <div class="canvas-conflict-actions">
                    <button type="button" class="canvas-conflict-btn is-primary" data-conflict-action="keep-local">保留我的修改</button>
                    <button type="button" class="canvas-conflict-btn" data-conflict-action="use-server">采用云端最新</button>
                </div>
            </div>
            <div class="canvas-stage" id="canvas-stage">
                <div class="canvas-loading-overlay" id="canvas-loading-overlay">正在加载画布…</div>
            </div>
        `;

        headerEl = container.querySelector('.canvas-topbar');
        backBtnEl = container.querySelector('#canvas-back-btn');
        backLabelEl = container.querySelector('#canvas-back-label');
        titleInputEl = container.querySelector('#canvas-title-input');
        statusBadgeEl = container.querySelector('#canvas-sync-badge');
        outlineBtnEl = container.querySelector('#canvas-outline-btn');
        fitBtnEl = container.querySelector('#canvas-fit-btn');
        exportBtnEl = container.querySelector('#canvas-export-btn');
        conflictBannerEl = container.querySelector('#canvas-conflict-banner');
        stageEl = container.querySelector('#canvas-stage');
        loadingOverlayEl = container.querySelector('#canvas-loading-overlay');

        backBtnEl.addEventListener('click', () => {
            onBack(returnContext);
        });

        let renameInFlight = false;
        const commitTitleRename = async () => {
            if (!activeCanvasId || !activeMeta || renameInFlight) return;
            const nextName = titleInputEl.value.trim();
            if (!nextName || nextName === activeMeta.name) {
                titleInputEl.value = activeMeta.name || '未命名画布';
                return;
            }
            renameInFlight = true;
            try {
                const res = await patchCanvas(activeCanvasId, { name: nextName });
                if (res?.canvas) {
                    activeMeta = res.canvas;
                    baseVersion = res.canvas.version;
                    titleInputEl.value = res.canvas.name;
                    onCanvasMetaUpdated(res.canvas);
                    onToast('画布已重命名', 'success');
                }
            } catch (err) {
                titleInputEl.value = activeMeta.name || '未命名画布';
                onToast(err.message || '重命名失败', 'error');
            } finally {
                renameInFlight = false;
            }
        };

        titleInputEl.addEventListener('blur', commitTitleRename);
        titleInputEl.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                titleInputEl.blur();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                titleInputEl.value = activeMeta?.name || '';
                titleInputEl.blur();
            }
        });

        outlineBtnEl.addEventListener('click', () => {
            const nextOpen = Boolean(host?.toggleOutline?.());
            outlineBtnEl.classList.toggle('is-active', nextOpen);
            outlineBtnEl.setAttribute('aria-pressed', String(nextOpen));
        });

        const retrySyncFromBadge = () => {
            if (!statusBadgeEl) return;
            const st = statusBadgeEl.dataset.state;
            if (st === 'error' || st === 'local') {
                void flushSave({ force: true });
            }
        };
        statusBadgeEl?.addEventListener('click', retrySyncFromBadge);
        statusBadgeEl?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
                const st = statusBadgeEl.dataset.state;
                if (st === 'error' || st === 'local') {
                    event.preventDefault();
                    void flushSave({ force: true });
                }
            }
        });

        fitBtnEl.addEventListener('click', () => {
            host?.fitToContent?.();
        });

        exportBtnEl.addEventListener('click', async () => {
            if (!host || exportBtnEl.disabled) return;
            const liveCount = (host.getSanitizedScene?.()?.elements || []).filter(el => el && !el.isDeleted).length;
            if (liveCount === 0) {
                onToast('画布暂无内容可导出', 'info');
                return;
            }
            exportBtnEl.disabled = true;
            try {
                const dataUrl = await host.exportWebpBase64();
                if (!dataUrl) {
                    onToast('导出图片失败，请重试', 'error');
                    return;
                }
                const a = document.createElement('a');
                a.href = dataUrl.startsWith('data:') ? dataUrl : `data:image/webp;base64,${dataUrl}`;
                const safeName = (activeMeta?.name || 'canvas').replace(/[\\/:*?"<>|]+/g, '_');
                a.download = `${safeName}.webp`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                onToast('已导出画布预览图', 'success');
            } finally {
                exportBtnEl.disabled = false;
            }
        });

        conflictBannerEl.addEventListener('click', async (event) => {
            const btn = event.target.closest('[data-conflict-action]');
            if (!btn || !conflictServerData || !activeCanvasId) return;
            const action = btn.dataset.conflictAction;
            if (action === 'use-server') {
                if (isDirty && typeof window.confirmationManager?.show === 'function') {
                    const ok = await window.confirmationManager.show(
                        '采用云端最新版本？',
                        '当前有尚未同步到云端的本地修改，采用云端版本将覆盖这些修改。',
                        { confirmText: '覆盖本地修改', cancelText: '取消', type: 'danger' }
                    );
                    if (!ok) return;
                }
                baseVersion = conflictServerData.currentVersion;
                activeMeta = conflictServerData.canvas || activeMeta;
                if (titleInputEl && activeMeta?.name) titleInputEl.value = activeMeta.name;
                const hydratedServerScene = await hydrateExternalSceneFiles(conflictServerData.scene, knownExternalRefs);
                host?.updateScene(hydratedServerScene);
                lastSavedFingerprint = sceneFingerprint(hydratedServerScene);
                isDirty = false;
                clearLocalDraft(activeCanvasId);
                hideConflict();
                setStatus('synced', '已同步');
                onCanvasMetaUpdated(activeMeta);
                onToast('已采用云端最新版本', 'success');
            } else if (action === 'keep-local') {
                baseVersion = conflictServerData.currentVersion;
                hideConflict();
                await flushSave({ force: true });
            }
        });
    }

    function setStatus(state, text) {
        if (!statusBadgeEl) return;
        statusBadgeEl.dataset.state = state;
        statusBadgeEl.textContent = text;
        const canRetry = state === 'error' || state === 'local';
        if (canRetry) {
            statusBadgeEl.setAttribute('role', 'button');
            statusBadgeEl.setAttribute('tabindex', '0');
            statusBadgeEl.setAttribute('title', state === 'error' ? '点击重试同步' : '点击立即同步');
        } else {
            statusBadgeEl.removeAttribute('role');
            statusBadgeEl.removeAttribute('tabindex');
            statusBadgeEl.removeAttribute('title');
        }
    }

    function showConflict(serverData) {
        conflictServerData = serverData;
        if (conflictBannerEl) conflictBannerEl.hidden = false;
        setStatus('conflict', '同步冲突');
    }

    function hideConflict() {
        conflictServerData = null;
        if (conflictBannerEl) conflictBannerEl.hidden = true;
    }

    function clearSaveTimer() {
        if (saveTimer) {
            clearTimeout(saveTimer);
            saveTimer = null;
        }
    }

    function scheduleSave() {
        clearSaveTimer();
        saveTimer = setTimeout(() => {
            saveTimer = null;
            flushSave();
        }, SAVE_DEBOUNCE_MS);
    }

    async function flushSave({ force = false, keepalive = false } = {}) {
        clearSaveTimer();
        if (!activeCanvasId || !host) return false;
        if (!isDirty && !force) return true;
        if (conflictServerData && !force) return false;
        if (isSaving) {
            pendingSaveRequested = true;
            return false;
        }

        const targetId = activeCanvasId;
        const rawScene = host.getSanitizedScene();
        const scene = compactSceneFilesForPersistence(rawScene, knownExternalRefs);
        const fp = sceneFingerprint(scene);
        if (!force && fp === lastSavedFingerprint) {
            isDirty = false;
            setStatus('synced', '已同步');
            return true;
        }

        isSaving = true;
        setStatus('saving', '同步中…');
        const mutationId = createMutationId();
        recentMutationIds.add(mutationId);
        if (recentMutationIds.size > 32) {
            const first = recentMutationIds.values().next().value;
            recentMutationIds.delete(first);
        }

        try {
            let previewWebpBase64 = null;
            // Skip async WebP canvas export during synchronous pagehide keepalive
            // so the save PUT fires immediately before the tab unloads.
            if (!keepalive && Array.isArray(scene.elements) && scene.elements.length > 0) {
                previewWebpBase64 = await host.exportWebpBase64();
            }

            const result = await saveCanvas(targetId, {
                baseVersion,
                mutationId,
                scene,
                ...(previewWebpBase64 ? { previewWebpBase64 } : {})
            }, { keepalive });

            if (activeCanvasId !== targetId) {
                // User already navigated away; clear draft if saved ok
                if (result.ok) {
                    clearLocalDraft(targetId);
                    if (result.data?.canvas) onCanvasMetaUpdated(result.data.canvas);
                }
                return result.ok;
            }

            if (result.status === 409 && result.data) {
                showConflict(result.data);
                return false;
            }

            if (!result.ok) {
                setStatus('error', '同步失败 · 点击重试');
                onToast(result.data?.error || '保存画布失败，已暂存本机', 'error');
                return false;
            }

            baseVersion = result.data.version;
            activeMeta = result.data.canvas || activeMeta;
            if (result.data.externalizedFiles && typeof result.data.externalizedFiles === 'object') {
                for (const [fId, ref] of Object.entries(result.data.externalizedFiles)) {
                    if (ref?.assetId && ref?.url) knownExternalRefs.set(fId, ref);
                }
            }
            lastSavedFingerprint = fp;
            isDirty = false;
            clearLocalDraft(targetId);
            hideConflict();
            setStatus('synced', '已同步');
            if (activeMeta) onCanvasMetaUpdated(activeMeta);
            return true;
        } catch (err) {
            console.error('[canvas-manager] save failed:', err);
            if (activeCanvasId === targetId) {
                setStatus('error', '同步失败 · 点击重试');
            }
            return false;
        } finally {
            isSaving = false;
            if (pendingSaveRequested && activeCanvasId === targetId && isDirty) {
                pendingSaveRequested = false;
                scheduleSave();
            }
        }
    }

    function unmountHostOnly() {
        clearSaveTimer();
        if (host) {
            host.unmount();
            host = null;
        }
        if (stageEl) {
            stageEl.innerHTML = '<div class="canvas-loading-overlay" id="canvas-loading-overlay">正在加载画布…</div>';
            loadingOverlayEl = stageEl.querySelector('#canvas-loading-overlay');
        }
    }

    async function open(canvasId, { returnTo = null } = {}) {
        ensureDom();
        const targetId = String(canvasId || '').trim();
        if (!targetId) return false;

        if (activeCanvasId && activeCanvasId !== targetId) {
            await flushSave();
            unmountHostOnly();
        } else if (activeCanvasId === targetId && host) {
            returnContext = returnTo;
            updateBackLabel();
            return true;
        }

        const seq = ++activeLoadSeq;
        activeCanvasId = targetId;
        knownExternalRefs.clear();
        returnContext = returnTo;
        isDirty = false;
        hideConflict();
        updateBackLabel();
        setStatus('loading', '加载中…');
        if (loadingOverlayEl) loadingOverlayEl.hidden = false;

        try {
            const payload = await getCanvas(targetId);
            if (seq !== activeLoadSeq) return false;

            activeMeta = payload.canvas;
            baseVersion = Number(payload.version || payload.canvas?.version || 1);
            if (titleInputEl) titleInputEl.value = activeMeta?.name || '未命名画布';

            let initialScene = payload.scene;
            const draft = readLocalDraft(targetId);
            let restoredFromDraft = false;
            if (draft && draft.scene && Number(draft.updatedAt) > Number(activeMeta?.updatedAt || 0)) {
                initialScene = draft.scene;
                restoredFromDraft = true;
            }
            initialScene = await hydrateExternalSceneFiles(initialScene, knownExternalRefs);

            if (stageEl) {
                stageEl.innerHTML = '<div class="canvas-loading-overlay" id="canvas-loading-overlay">正在加载画布…</div>';
                loadingOverlayEl = stageEl.querySelector('#canvas-loading-overlay');
            }
            const mountEl = document.createElement('div');
            mountEl.className = 'canvas-excalidraw-mount';
            stageEl.appendChild(mountEl);

            lastSavedFingerprint = sceneFingerprint(payload.scene);

            const revealMountedCanvas = () => {
                if (seq !== activeLoadSeq) return;
                const expectCompact = window.innerWidth < 730;
                const startTime = performance.now();
                const settleAndReveal = () => {
                    if (seq !== activeLoadSeq) return;
                    const formFactor = host?.getApi?.()?.getEditorInterface?.()?.formFactor || 'desktop';
                    const elapsed = performance.now() - startTime;
                    if (expectCompact && formFactor === 'desktop' && elapsed < 260) {
                        requestAnimationFrame(settleAndReveal);
                        return;
                    }
                    // Wait one extra frame after formFactor settles so pen-case SVG & scrollToContent paint cleanly
                    requestAnimationFrame(() => {
                        if (seq !== activeLoadSeq) return;
                        mountEl.classList.add('is-ready');
                        if (loadingOverlayEl) loadingOverlayEl.hidden = true;
                    });
                };
                requestAnimationFrame(() => requestAnimationFrame(settleAndReveal));
            };

            host = await mountCanvasEditor(mountEl, {
                initialScene,
                hostRootEl: container,
                onSceneChange: () => {
                    if (seq !== activeLoadSeq || !host) return;
                    const sanitized = host.getSanitizedScene();
                    const nextFp = sceneFingerprint(sanitized);
                    if (nextFp === lastSavedFingerprint) return;
                    isDirty = true;
                    setStatus('local', '等待同步');
                    writeLocalDraft(targetId, {
                        baseVersion,
                        updatedAt: Date.now(),
                        scene: compactSceneFilesForPersistence(sanitized, knownExternalRefs)
                    });
                    scheduleSave();
                },
                onReady: () => {
                    if (seq !== activeLoadSeq) return;
                    revealMountedCanvas();
                    if (outlineBtnEl) {
                        const openNow = Boolean(host?.isOutlineOpen?.());
                        outlineBtnEl.classList.toggle('is-active', openNow);
                        outlineBtnEl.setAttribute('aria-pressed', String(openNow));
                    }
                    if (restoredFromDraft) {
                        isDirty = true;
                        setStatus('local', '已恢复本机草稿');
                        scheduleSave();
                    } else {
                        setStatus('synced', '已同步');
                    }
                }
            });

            if (seq !== activeLoadSeq) {
                host?.unmount?.();
                host = null;
                return false;
            }

            onCanvasMetaUpdated(activeMeta);
            return true;
        } catch (err) {
            if (seq !== activeLoadSeq) return false;
            console.error('[canvas-manager] open failed:', err);
            setStatus('error', '加载失败');
            if (stageEl) {
                const msg = escapeCanvasHtml(err?.message || '未知错误');
                stageEl.innerHTML = `
                    <div class="canvas-loading-overlay">
                        <div class="canvas-loading-error-msg">画布加载失败：${msg}</div>
                        <button type="button" class="btn-secondary canvas-load-retry">重试</button>
                    </div>
                `;
                stageEl.querySelector('.canvas-load-retry')?.addEventListener('click', () => {
                    void open(targetId, { returnTo });
                });
            }
            onToast(err.message || '画布加载失败', 'error');
            return false;
        }
    }

    function updateBackLabel() {
        if (!backLabelEl) return;
        if (returnContext && returnContext.type === 'article') {
            backLabelEl.textContent = '返回文章';
        } else {
            backLabelEl.textContent = '返回';
        }
    }

    async function close({ skipFlush = false } = {}) {
        activeLoadSeq += 1;
        if (!skipFlush && activeCanvasId && isDirty) {
            await flushSave();
        }
        unmountHostOnly();
        activeCanvasId = null;
        activeMeta = null;
        isDirty = false;
        hideConflict();
    }

    async function handleRemoteEvent(message) {
        if (!message || !activeCanvasId) return;
        if (message.canvasId !== activeCanvasId) return;
        if (message.mutationId && recentMutationIds.has(message.mutationId)) return;

        if (message.type === 'canvas_change' && message.action === 'delete') {
            onToast('当前画布已被其他设备删除', 'info');
            await close({ skipFlush: true });
            onBack(returnContext);
            return;
        }

        if (message.type === 'canvas_change' && message.action === 'update' && message.canvas) {
            activeMeta = message.canvas;
            if (titleInputEl && document.activeElement !== titleInputEl) {
                titleInputEl.value = message.canvas.name || '未命名画布';
            }
            if (!isDirty && Number(message.canvas.version) > baseVersion) {
                baseVersion = Number(message.canvas.version);
            }
            return;
        }

        if (message.type === 'canvas_update' && Number(message.version) > baseVersion) {
            try {
                const latest = await getCanvas(activeCanvasId);
                if (isDirty) {
                    showConflict({
                        currentVersion: latest.version,
                        canvas: latest.canvas,
                        scene: latest.scene
                    });
                } else {
                    baseVersion = latest.version;
                    activeMeta = latest.canvas;
                    if (titleInputEl && activeMeta?.name) titleInputEl.value = activeMeta.name;
                    const hydratedRemoteScene = await hydrateExternalSceneFiles(latest.scene, knownExternalRefs);
                    host?.updateScene(hydratedRemoteScene);
                    lastSavedFingerprint = sceneFingerprint(hydratedRemoteScene);
                    setStatus('synced', '已同步');
                }
            } catch (err) {
                console.warn('[canvas-manager] remote refresh failed:', err);
            }
        }
    }

    async function reconcileNow() {
        if (!activeCanvasId || !host) return;
        if (isDirty && navigator.onLine !== false && !conflictServerData) {
            await flushSave();
            return;
        }
        try {
            const latest = await getCanvas(activeCanvasId);
            if (!latest || !activeCanvasId) return;
            if (Number(latest.version) > baseVersion) {
                if (isDirty) {
                    showConflict({
                        currentVersion: latest.version,
                        canvas: latest.canvas,
                        scene: latest.scene
                    });
                } else {
                    baseVersion = latest.version;
                    activeMeta = latest.canvas;
                    if (titleInputEl && activeMeta?.name && document.activeElement !== titleInputEl) {
                        titleInputEl.value = activeMeta.name;
                    }
                    const hydratedLatestScene = await hydrateExternalSceneFiles(latest.scene, knownExternalRefs);
                    host.updateScene(hydratedLatestScene);
                    lastSavedFingerprint = sceneFingerprint(hydratedLatestScene);
                    setStatus('synced', '已同步');
                    onCanvasMetaUpdated(activeMeta);
                }
            }
        } catch (err) {
            console.warn('[canvas-manager] reconcile failed:', err);
        }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('online', () => {
            if (!activeCanvasId || !host) return;
            if (isDirty && !conflictServerData) {
                void flushSave();
            } else {
                void reconcileNow();
            }
        });
    }

    return {
        open,
        close,
        flushSave,
        reconcileNow,
        handleRemoteEvent,
        getActiveCanvasId: () => activeCanvasId,
        getActiveMeta: () => activeMeta,
        isMounted: () => Boolean(host),
        getReturnContext: () => returnContext
    };
}
