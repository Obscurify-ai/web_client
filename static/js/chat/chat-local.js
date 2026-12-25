// chat-local.js — Local mode (BrowserAgentKit WASM). Lazily imports the
// bak_wasm + wasm-adapter modules on first use; manages the enabled-models
// list, active local model selection, cloud↔local mode toggle, local model
// UI wiring (modal, dropdown, add/remove buttons, progress UI), and
// runLocalChatCompletion which streams chunks from the WASM engine through
// the same markdown pipeline as cloud responses.

// BrowserAgentKit is loaded as an ES module from the vendor submodule.
// We lazily import it on first use to avoid blocking page load.
let _bakModule = null;
async function getBak() {
    if (_bakModule) return _bakModule;
    const wasm = await import('/static/vendor/BrowserAgentKit/pkg/bak_wasm.js');
    await wasm.default(); // init Rust WASM (catalog + GPU detection)
    const adapter = await import('/static/vendor/BrowserAgentKit/src/wasm-adapter.js');
    await adapter.init(wasm); // also initializes Emscripten llama.cpp WASM
    _bakModule = adapter;
    return _bakModule;
}

// Thin wrappers that delegate to BrowserAgentKit while preserving the
// function signatures the rest of chat.js relies on.

async function fetchAvailableLocalModels() {
    try {
        const bak = await getBak();
        return await bak.fetchModelCatalog({ cacheKey: 'obscurify_webllm_models_cache' });
    } catch (err) {
        console.warn('Failed to fetch local models:', err.message);
        return { categories: [], allModels: [], totalCount: 0, fetchedAt: Date.now() };
    }
}

function getAvailableLocalModels() {
    // Synchronous access to cached catalog — returns null if not yet fetched
    if (!_bakModule) return null;
    return _bakModule.getCachedCatalog();
}

function findLocalModel(modelId) {
    if (!_bakModule) return null;
    return _bakModule.findModel(modelId);
}

function getLocalModelDisplayName(modelId) {
    if (_bakModule) return _bakModule.getModelDisplayName(modelId);
    // Fallback before library is loaded
    return modelId.replace(/-MLC$/, '').replace(/-q[0-4]f(16|32)_?\d?/gi, '').replace(/-Instruct/gi, '').replace(/[-_]/g, ' ').trim();
}

// Populate the local model select dropdown
async function populateLocalModelSelect(selectEl) {
    if (!selectEl) return;

    selectEl.innerHTML = '<option value="" disabled selected>Loading available models...</option>';

    const modelData = await fetchAvailableLocalModels();

    if (!modelData || modelData.totalCount === 0) {
        selectEl.innerHTML = '<option value="" disabled selected>No models available</option>';
        return;
    }

    let html = '';
    for (const category of modelData.categories) {
        html += `<optgroup label="${escapeAttr(category.label)}">`;
        for (const model of category.models) {
            html += `<option value="${escapeAttr(model.id)}">${escapeHtml(model.name)} (${escapeHtml(model.vram)})</option>`;
        }
        html += '</optgroup>';
    }

    selectEl.innerHTML = html;
    console.log(`Populated local model dropdown with ${modelData.totalCount} models in ${modelData.categories.length} categories`);
}

// Local mode state — WASM engine tracks loaded models internally
function isModelLoaded(modelId) {
    if (!_bakModule) return false;
    const loaded = _bakModule.listLoadedModels();
    return Array.isArray(loaded) && loaded.includes(modelId);
}
let enabledLocalModels = [];  // Array of enabled model IDs
let activeLocalModel = null;  // Currently selected local model
let isLocalMode = false;  // Whether local mode is active
const LOCAL_MODELS_KEY = 'obscurify_enabled_local_models';
const LOCAL_MODE_KEY = 'obscurify_local_mode';

// Load a local model with progress tracking (UI orchestration stays here)
async function loadLocalModel(modelId) {
    if (!modelId || typeof modelId !== 'string') {
        return { success: false, error: 'Invalid model ID' };
    }

    const progressEl = document.getElementById('local-progress');
    const addBtn = document.getElementById('add-local-model-btn');

    if (!progressEl || !addBtn) return { success: false, error: 'UI elements not found' };

    addBtn.disabled = true;
    addBtn.textContent = 'Downloading...';
    progressEl.style.display = 'block';
    progressEl.textContent = 'Initializing...';

    try {
        const bak = await getBak();

        await bak.loadModel(modelId, {
            onProgress: (progress) => {
                const pct = Math.round((progress.progress || 0) * 100);
                progressEl.textContent = progress.text || `Loading: ${pct}%`;
            }
        });

        if (!enabledLocalModels.includes(modelId)) {
            enabledLocalModels.push(modelId);
            localStorage.setItem(LOCAL_MODELS_KEY, JSON.stringify(enabledLocalModels));
        }

        updateLocalModelDropdown();
        updateEnabledModelsList();

        if (enabledLocalModels.length === 1) {
            setMode('local');
        }

        progressEl.textContent = 'Model ready!';
        progressEl.classList.add('status-ok');
        setTimeout(() => {
            progressEl.style.display = 'none';
            progressEl.classList.remove('status-ok');
        }, 2000);

        addBtn.textContent = 'Download & Enable';
        addBtn.disabled = false;

        return { success: true };
    } catch (error) {
        console.error('Local model load error:', error.message);

        progressEl.textContent = sanitizeErrorMessage(error.message);
        progressEl.classList.add('status-error');

        addBtn.textContent = 'Download & Enable';
        addBtn.disabled = false;

        return { success: false, error: error.message };
    }
}

// Update the local model dropdown in sidebar
function updateLocalModelDropdown() {
    const localSelect = document.getElementById('local-model-select');
    if (!localSelect) return;

    localSelect.innerHTML = '<option value="">Use cloud model</option>';

    enabledLocalModels.forEach(modelId => {
        const option = document.createElement('option');
        option.value = modelId;
        const displayName = getLocalModelDisplayName(modelId);
        const isLoaded = isModelLoaded(modelId) ? '' : ' (cached)';
        option.textContent = displayName + isLoaded;
        localSelect.appendChild(option);
    });

    // Restore selection
    if (activeLocalModel && enabledLocalModels.includes(activeLocalModel)) {
        localSelect.value = activeLocalModel;
    }
}

// Update the enabled models list in the modal
function updateEnabledModelsList() {
    const listEl = document.getElementById('local-models-list');
    if (!listEl) return;

    if (enabledLocalModels.length === 0) {
        listEl.innerHTML = '<p class="local-models-empty">No local models enabled yet</p>';
        return;
    }

    listEl.innerHTML = enabledLocalModels.map(modelId => {
        const displayName = getLocalModelDisplayName(modelId);
        const isLoaded = isModelLoaded(modelId) ? '<span class="status-ok">loaded</span>' : '<span class="status-cached">cached</span>';
        return `
            <div class="local-model-item" data-model-id="${escapeAttr(modelId)}">
                <span class="local-model-name">${escapeHtml(displayName)}</span>
                <span class="local-model-info">${isLoaded}</span>
                <button class="local-model-remove" data-model-id="${escapeAttr(modelId)}" title="Remove model">&times;</button>
            </div>
        `;
    }).join('');

    // Add remove handlers
    listEl.querySelectorAll('.local-model-remove').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeLocalModel(btn.dataset.modelId);
        });
    });
}

// Remove a local model
function removeLocalModel(modelId) {
    // Unload from WASM engine and delete the cached download
    if (_bakModule && isModelLoaded(modelId)) {
        _bakModule.unloadModel(modelId);
    }
    getBak()
        .then(bak => bak.deleteCachedModel(modelId))
        .catch(err => console.warn('Failed to delete cached model:', err.message));

    // Remove from enabled list
    enabledLocalModels = enabledLocalModels.filter(id => id !== modelId);
    localStorage.setItem(LOCAL_MODELS_KEY, JSON.stringify(enabledLocalModels));

    // Clear active if it was this model
    if (activeLocalModel === modelId) {
        activeLocalModel = null;
    }

    updateLocalModelDropdown();
    updateEnabledModelsList();

    // Back to cloud if no models are left
    if (enabledLocalModels.length === 0) {
        setMode('cloud');
    }
}

// Switch between local and cloud mode (the sidebar's Local button)
function setMode(mode) {
    isLocalMode = mode === 'local';
    localStorage.setItem(LOCAL_MODE_KEY, isLocalMode ? 'true' : 'false');
    document.getElementById('local-mode-btn')?.setAttribute('aria-pressed', String(isLocalMode));

    const cloudSection = document.getElementById('cloud-model-section');
    const localSection = document.getElementById('local-model-section');

    if (isLocalMode) {
        cloudSection.style.display = 'none';
        localSection.style.display = 'block';

        // Set active local model to first available if none selected
        if (!activeLocalModel && enabledLocalModels.length > 0) {
            const localSelect = document.getElementById('local-model-select');
            if (localSelect && localSelect.options.length > 0) {
                activeLocalModel = localSelect.value || enabledLocalModels[0];
                localSelect.value = activeLocalModel;
            }
        }
    } else {
        cloudSection.style.display = 'block';
        localSection.style.display = 'none';
        activeLocalModel = null;
    }

    // Save conversation state when switching modes to preserve context
    if (messages.length > 0) {
        saveCurrentConversation();
    }

    updateModelDisplayName();
    if (typeof updateToolsStatus === 'function') updateToolsStatus();
}

// The picker's label and the placeholders come from the original (chat-models.js); in Local Mode
// the placeholder names the local model instead. (Replacing the original outright left the
// picker's label on whatever model it showed first, e.g. a plan default the account can't use.)
const originalUpdateModelDisplayName = updateModelDisplayName;
updateModelDisplayName = function() {
    originalUpdateModelDisplayName();
    if (isLocalMode && activeLocalModel) {
        promptInput.setAttribute('data-placeholder', `Chatting anonymously with ${getLocalModelDisplayName(activeLocalModel)} (Local)`);
    }
};

let _localSetupReady = false;
let _localSetupWarming = null;

function warmLocalModeSetup() {
    if (_localSetupReady) return Promise.resolve();
    if (_localSetupWarming) return _localSetupWarming;
    const statusEl = document.getElementById('local-requirements-status');
    const setupEl = document.getElementById('local-model-setup');
    const selectEl = document.getElementById('add-local-model-select');
    if (!statusEl || !setupEl || !selectEl) return Promise.resolve();
    _localSetupWarming = (async () => {
        await getBak();
        await populateLocalModelSelect(selectEl);
        // llama.cpp runs as WebAssembly on the CPU; there is no GPU offload.
        const ok = document.createElement('span');
        ok.className = 'status-ok';
        ok.textContent = '✓ Models run on your CPU, inside this tab. No GPU needed.';
        statusEl.replaceChildren(ok);
        setupEl.style.display = 'block';
        _localSetupReady = true;
    })().finally(() => {
        _localSetupWarming = null;
    });
    return _localSetupWarming;
}

// Open the Local Mode setup modal: already prewarmed after startup when WASM works.
async function openLocalModeSetup() {
    document.getElementById('local-mode-modal').classList.add('open');

    if (_localSetupReady) {
        updateEnabledModelsList();
        return;
    }

    const statusEl = document.getElementById('local-requirements-status');
    const setupEl = document.getElementById('local-model-setup');

    statusEl.textContent = 'Loading local engine...';
    statusEl.className = 'local-requirements-status';

    try {
        await warmLocalModeSetup();
    } catch (err) {
        const loadErr = document.createElement('span');
        loadErr.className = 'status-error';
        loadErr.textContent = '✗ ' + sanitizeErrorMessage(err.message);
        statusEl.replaceChildren(loadErr);
        setupEl.style.display = 'none';
    }

    updateEnabledModelsList();
}

// Initialize local mode UI
function initLocalModeUI() {
    const localModeBtn = document.getElementById('local-mode-btn');
    const localModeModal = document.getElementById('local-mode-modal');
    const localModalClose = document.getElementById('local-modal-close');
    const modalOverlay = localModeModal?.querySelector('.modal-overlay');
    const addModelSelect = document.getElementById('add-local-model-select');
    const addLocalModelBtn = document.getElementById('add-local-model-btn');
    const localModelSelect = document.getElementById('local-model-select');

    // Load saved enabled models
    try {
        const saved = localStorage.getItem(LOCAL_MODELS_KEY);
        if (saved) {
            enabledLocalModels = JSON.parse(saved);
            if (enabledLocalModels.length > 0) {
                updateLocalModelDropdown();
                updateEnabledModelsList();

                // Restore mode preference
                const savedMode = localStorage.getItem(LOCAL_MODE_KEY);
                if (savedMode === 'true') {
                    setMode('local');
                }
            }
        }
    } catch (e) {
        console.error('Failed to load local models:', e);
    }

    // The sidebar's Local button switches to a downloaded model and back; with none
    // downloaded yet it opens setup. "Manage local models" always opens setup.
    localModeBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        if (isLocalMode) setMode('cloud');
        else if (enabledLocalModels.length > 0) setMode('local');
        else openLocalModeSetup();
    });
    document.getElementById('local-manage-btn')?.addEventListener('click', openLocalModeSetup);

    // Close modal
    const closeModal = () => {
        localModeModal?.classList.remove('open');
    };

    localModalClose?.addEventListener('click', closeModal);
    modalOverlay?.addEventListener('click', closeModal);

    // Add model button
    addLocalModelBtn?.addEventListener('click', () => {
        const modelId = addModelSelect?.value;
        if (modelId) {
            loadLocalModel(modelId);
        }
    });

    // Local model dropdown selection
    localModelSelect?.addEventListener('change', async (e) => {
        const selectedModelId = e.target.value || null;

        if (!selectedModelId) {
            activeLocalModel = null;
            updateModelDisplayName();
            return;
        }

        if (!isModelLoaded(selectedModelId)) {
            // Model is cached but not loaded - reload it
            const statusEl = document.getElementById('local-model-status');
            if (statusEl) {
                statusEl.textContent = 'Loading model...';
                statusEl.className = 'local-model-status';
            }

            try {
                const bak = await getBak();

                await bak.loadModel(selectedModelId, {
                    onProgress: (p) => {
                        if (statusEl) {
                            statusEl.textContent = p.text || `Loading: ${Math.round((p.progress || 0) * 100)}%`;
                        }
                    }
                });

                activeLocalModel = selectedModelId;

                if (statusEl) {
                    statusEl.textContent = 'Ready';
                    statusEl.classList.add('status-ok');
                    setTimeout(() => {
                        statusEl.textContent = '';
                        statusEl.classList.remove('status-ok');
                    }, 2000);
                }

                updateLocalModelDropdown();
                updateModelDisplayName();
            } catch (err) {
                if (statusEl) {
                    statusEl.textContent = sanitizeErrorMessage(err.message);
                    statusEl.classList.add('status-error');
                }
                // Reset selection
                e.target.value = activeLocalModel || '';
            }
        } else {
            activeLocalModel = selectedModelId;
            updateModelDisplayName();
        }
    });
    window.__localModalReady = true;
    if (localModeModal?.classList.contains('open')) {
        openLocalModeSetup();
    }
    const warmLocal = () => {
        if (typeof WebAssembly === 'object' && (!window.PrivateSessions || PrivateSessions.wasmWorks())) {
            warmLocalModeSetup().catch(() => {});
        }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(warmLocal, { timeout: 2000 });
    else setTimeout(warmLocal, 400);
}

// BrowserAgentKit WASM runs one inference at a time per tab; queue concurrent local turns so
// multiple local chats can be submitted without aborting or colliding (cloud chats stay parallel).
let localInferenceQueue = Promise.resolve();

// Run local chat completion via BrowserAgentKit
async function runLocalChatCompletion(messages, uniqueId, responseElement, run) {
    const modelId = (run && run.localModel) || activeLocalModel;
    const signal = (run && run.abortController && run.abortController.signal) || currentAbortController?.signal;
    if (!modelId || !isModelLoaded(modelId)) {
        throw new Error('No local model loaded');
    }

    const execute = async () => {
        if (signal && signal.aborted) throw new DOMException('Stopped', 'AbortError');
        const bak = await getBak();
        let assistantResponse = '';
        let rafId = null;
        const paintLocal = (streaming) => {
            rawContentStore[uniqueId] = assistantResponse;
            renderMarkdownIntoElement(responseElement, assistantResponse, { streaming: Boolean(streaming) });
        };
        const scheduleLocal = () => {
            if (rafId !== null) return;
            const tick = () => { rafId = null; paintLocal(true); };
            if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
                rafId = requestAnimationFrame(tick);
            } else {
                rafId = setTimeout(tick, 32);
            }
        };

        try {
            for await (const chunk of bak.streamComplete(modelId, {
                messages: messages,
                signal: signal
            })) {
                if (chunk.done) break;
                assistantResponse += chunk.content;
                scheduleLocal();
            }
        } finally {
            if (rafId !== null) {
                if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
                clearTimeout(rafId);
                rafId = null;
            }
            if (assistantResponse) paintLocal(false);
        }

        return assistantResponse;
    };

    const next = localInferenceQueue.then(execute, execute);
    localInferenceQueue = next.catch(() => {});
    return next;
}

// Initialize local mode on DOM ready
document.addEventListener('DOMContentLoaded', initLocalModeUI);
