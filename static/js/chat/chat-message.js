// chat-message.js — Message bubble lifecycle: addResponse creates a message
// DOM node, toggleRawContent flips between rendered markdown and raw source,
// copyAnswer puts the answer's markdown (no reasoning) on the clipboard,
// loader empties the placeholder, and setErrorForResponse renders an
// inline error with a retry button. Also owns rawContentStore (shared cache
// of raw markdown per message, keyed by unique id).

function generateUniqueId() {
    const timestamp = Date.now();
    const randomNumber = Math.random();
    const hexadecimalString = randomNumber.toString(16);
    return 'id-' + timestamp + '-' + hexadecimalString;
}

// Store raw content for each response (for raw toggle)
const rawContentStore = {};
// The answer alone, where the raw content also holds the work (tool calls, code) that led to it.
const answerTextStore = {};

function isSafeImageDataUrl(url) {
    return /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(String(url || ''));
}

function updateResponseModelHeader(responseElement, modelId, providerName) {
    if (!responseElement || !responseElement.closest) {
        return;
    }
    const msgEl = responseElement.closest('.assistant-message');
    const strong = msgEl ? msgEl.querySelector('.message-header > strong') : null;
    if (!strong) {
        return;
    }
    const shortModel = modelId && modelId.includes('/') ? modelId.split('/').pop() : (modelId || 'Assistant');
    strong.textContent = (providerName ? `${shortModel} (${providerName})` : shortModel) + ':';
}

function addResponse(selfFlag, prompt, images, modelLabel, docs, targetContainer) {
    const uniqueId = generateUniqueId();
    const role = selfFlag ? 'user-message' : 'assistant-message';
    let label;
    if (selfFlag) {
        // Use username if logged in, otherwise "User"
        label = (typeof currentUsername !== 'undefined' && currentUsername) ? currentUsername : 'User';
    } else if (modelLabel) {
        // Use provided model label (e.g., when loading saved conversations)
        label = modelLabel;
    } else {
        // Use local model name if in local mode, otherwise cloud model name
        if (typeof isLocalMode !== 'undefined' && isLocalMode && typeof activeLocalModel !== 'undefined' && activeLocalModel && typeof getLocalModelDisplayName === 'function') {
            label = getLocalModelDisplayName(activeLocalModel) + ' (Local)';
        } else {
            // Use model name (after the /) for assistant
            const modelId = modelSelect?.value || 'Assistant';
            label = modelId && modelId.includes('/') ? modelId.split('/').pop() : modelId;
        }
    }

    const messageEl = document.createElement('div');
    messageEl.className = 'message ' + role;
    const headerEl = document.createElement('div');
    headerEl.className = 'message-header';
    const labelEl = document.createElement('strong');
    labelEl.textContent = label + ':';
    headerEl.appendChild(labelEl);

    if (!selfFlag) {
        const headerActions = document.createElement('div');
        headerActions.className = 'message-header-actions';

        const copyBtn = document.createElement('button');
        copyBtn.className = 'copy-answer-btn';
        copyBtn.title = 'Copy answer';
        copyBtn.setAttribute('aria-label', 'Copy answer');
        copyBtn.innerHTML = COPY_ICON;
        copyBtn.addEventListener('click', () => copyAnswer(uniqueId, copyBtn));
        headerActions.appendChild(copyBtn);

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'raw-toggle-btn';
        toggleBtn.dataset.target = uniqueId;
        toggleBtn.title = 'Toggle raw markdown';
        toggleBtn.innerHTML =
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
            '<path d="M16 18l6-6-6-6"></path><path d="M8 6l-6 6 6 6"></path>' +
            '</svg>';
        toggleBtn.addEventListener('click', () => toggleRawContent(uniqueId));
        headerActions.appendChild(toggleBtn);

        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'delete-retry-btn';
        deleteBtn.title = 'Delete this response and edit your prompt';
        deleteBtn.innerHTML =
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
            '<polyline points="3 6 5 6 21 6"></polyline>' +
            '<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>' +
            '</svg>';
        deleteBtn.addEventListener('click', () => {
            const msgEl = deleteBtn.closest('.message');
            if (msgEl) deleteAssistantAndRestorePrompt(msgEl);
        });
        headerActions.appendChild(deleteBtn);

        headerEl.appendChild(headerActions);
    }

    const promptEl = document.createElement('div');
    promptEl.className = 'prompt-content';
    promptEl.id = uniqueId;
    promptEl.textContent = prompt || '';

    messageEl.appendChild(headerEl);
    messageEl.appendChild(promptEl);

    if (selfFlag && images && images.length > 0) {
        const imagesEl = document.createElement('div');
        imagesEl.className = 'message-images';
        images.forEach((img) => {
            if (!isSafeImageDataUrl(img)) return;
            const imageEl = document.createElement('img');
            imageEl.src = img;
            imageEl.className = 'message-image';
            imageEl.alt = 'Attached image';
            imagesEl.appendChild(imageEl);
        });
        if (imagesEl.childNodes.length > 0) {
            messageEl.appendChild(imagesEl);
        }
    }
    if (selfFlag && typeof renderMessageDocs === 'function') renderMessageDocs(messageEl, docs);

    (targetContainer || responseList).appendChild(messageEl);
    return uniqueId;
}

function toggleRawContent(uniqueId) {
    const element = document.getElementById(uniqueId);
    const toggleBtn = document.querySelector('.raw-toggle-btn[data-target="' + uniqueId + '"]');
    if (!element || !rawContentStore[uniqueId]) return;

    const isRaw = element.classList.toggle('raw-mode');
    if (isRaw) {
        // Show raw markdown
        delete element._turnView;
        element.textContent = rawContentStore[uniqueId];
        toggleBtn.classList.add('active');
        toggleBtn.title = 'Show rendered';
    } else {
        // Show rendered HTML (including Code Mode fold, charts and interactive pages)
        const bubbles = typeof messages !== 'undefined' ? [...document.querySelectorAll('#response-list .message')] : [];
        const idx = bubbles.indexOf(element.closest('.message'));
        const msg = idx !== -1 ? messages[idx] : null;
        if (msg && Array.isArray(msg.work) && typeof renderSavedCodeTurn === 'function') {
            renderSavedCodeTurn(element, msg);
        } else {
            if (msg && typeof setWebSearchRegistry === 'function') setWebSearchRegistry(msg.searches);
            renderMarkdownIntoElement(element, rawContentStore[uniqueId]);
        }
        if (typeof attachHtmlPreviews === 'function') attachHtmlPreviews(element, element._turnView && element._turnView.pages);
        if (msg && msg.interrupted && idx === messages.length - 1 && typeof showInterrupted === 'function') {
            element.classList.add('code-turn');
            showInterrupted(element, msg.interrupted);
        }
        toggleBtn.classList.remove('active');
        toggleBtn.title = 'Show raw markdown';
    }
}

const COPY_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
    '<rect x="9" y="9" width="13" height="13" rx="2"></rect>' +
    '<path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>' +
    '</svg>';
const COPIED_ICON =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
    '<polyline points="20 6 9 17 4 12"></polyline>' +
    '</svg>';

// The answer as markdown, without the reasoning or the search chips: what someone pastes elsewhere.
function answerTextForCopy(raw) {
    return String(raw || '')
        .replace(/<think(?:\s+[^>]*)?>[\s\S]*?(<\/think\s*>|$)/gi, '')
        .replace(/@@OBSCURIFYWEBSEARCH\d+@@/g, '')
        .trim();
}

// navigator.clipboard needs a secure context; the .onion site is plain http, so fall back.
async function writeClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
        try { await navigator.clipboard.writeText(text); return true; } catch (_e) { /* fall back */ }
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_e) { ok = false; }
    area.remove();
    return ok;
}

async function copyAnswer(uniqueId, btn) {
    const el = document.getElementById(uniqueId);
    const source = answerTextStore[uniqueId] !== undefined ? answerTextStore[uniqueId] : rawContentStore[uniqueId];
    const text = answerTextForCopy(source || (el ? el.innerText : ''));
    if (!text) return;
    const ok = await writeClipboard(text);
    btn.innerHTML = ok ? COPIED_ICON : COPY_ICON;
    btn.classList.toggle('copied', ok);
    btn.title = ok ? 'Copied' : 'Copy failed';
    clearTimeout(btn._copyTimer);
    btn._copyTimer = setTimeout(() => {
        btn.innerHTML = COPY_ICON;
        btn.classList.remove('copied');
        btn.title = 'Copy answer';
    }, 1500);
}

// The placeholder stays empty: chat-pad.js puts the cipher tail under the reply while it arrives.
function loader(element) {
    element.textContent = '';
}

// Sanitize error messages before displaying to users
function sanitizeErrorMessage(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'string') return 'An unexpected error occurred. Please try again.';
    const msg = rawMessage.toLowerCase();
    if (msg.includes('llmchatpipeline') || msg.includes('pipeline')) {
        return 'This model is not compatible with chat. Please select a different model.';
    }
    if (msg.includes('gpudevicelostinfo') || msg.includes('device was lost') || msg.includes('out of memory')) {
        return 'Insufficient GPU memory. Try a smaller model.';
    }
    if (msg.includes('webgpu') || msg.includes('navigator.gpu')) {
        return 'GPU acceleration is not available on this device. Models will run on CPU.';
    }
    if (msg.includes('network') || msg.includes('failed to fetch') || msg.includes('networkerror')) {
        return 'Network error while loading model. Please check your connection and try again.';
    }
    if (msg.includes('aborted') || msg.includes('abort')) {
        return 'Request was cancelled.';
    }
    if (msg.includes('not loaded') || msg.includes('not fully loaded')) {
        return rawMessage; // These are already user-friendly
    }
    // Generic fallback - don't expose raw internals
    if (msg.includes('error') || msg.length > 200) {
        return 'An error occurred. Please try a different model or refresh the page.';
    }
    return rawMessage;
}

function setErrorForResponse(element, message, prompt, uniqueId) {
    const errorText = document.createElement('span');
    errorText.textContent = sanitizeErrorMessage(message);
    errorText.style.color = 'rgb(255, 84, 84)';
    element.replaceChildren(errorText);

    // Add inline retry icon button if prompt context is available
    if (prompt && uniqueId) {
        const retryBtn = document.createElement('button');
        retryBtn.className = 'retry-btn';
        retryBtn.title = 'Retry';
        retryBtn.innerHTML =
            '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
            '<path d="M23 4v6h-6"></path><path d="M1 20v-6h6"></path>' +
            '<path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>' +
            '</svg>';
        retryBtn.addEventListener('click', async () => {
            retryBtn.disabled = true;
            retryBtn.style.opacity = '0.4';
            try {
                await getGPTResult(prompt, uniqueId);
            } finally {
                retryBtn.disabled = false;
                retryBtn.style.opacity = '';
            }
        });
        element.appendChild(retryBtn);
    }
}

// Claude refused this user twice today (services/refusals.rs): one button under the reply
// that asks an uncensored model the same thing, or opens the plans when it needs Pro.
function showRefusalSuggestion(element, suggestion, prompt) {
    if (!element || !suggestion || typeof suggestion.model !== 'string') return;
    const holder = element.parentElement || element;
    const old = holder.querySelector('.refusal-suggestion');
    if (old) old.remove();
    const bar = document.createElement('div');
    bar.className = 'refusal-suggestion';
    const name = typeof suggestion.name === 'string' && suggestion.name ? suggestion.name : suggestion.model;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'refusal-suggestion-btn';
    // A private session doesn't tell the server the account's plan (`private`): this page
    // knows what the plan has.
    const locked = suggestion.private
        ? !(typeof canAccessUncensored !== 'undefined' && canAccessUncensored)
        : !!suggestion.locked;
    if (locked) {
        btn.textContent = 'Uncensored models need Pro';
        btn.addEventListener('click', () => { if (typeof window.openPlans === 'function') window.openPlans(); });
    } else {
        btn.textContent = `Ask ${name} instead`;
        btn.addEventListener('click', async () => {
            const text = prompt || lastUserPromptText();
            if (typeof selectModelFromPicker === 'function') selectModelFromPicker(suggestion.model);
            bar.remove();
            // The same question again, as a new message to the new model.
            if (text && typeof getGPTResult === 'function') await getGPTResult(text);
        });
    }
    bar.appendChild(btn);
    holder.appendChild(bar);
}

// The text of the newest user message in the conversation.
function lastUserPromptText() {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m.role !== 'user') continue;
        if (typeof m.content === 'string') return m.content;
        const part = Array.isArray(m.content) ? m.content.find((p) => p && p.type === 'text') : null;
        return part ? part.text : '';
    }
    return '';
}

// Delete an assistant message + the user prompt that produced it + every
// message below, then load the user's prompt back into the input box so
// they can edit and resend it.
async function deleteAssistantAndRestorePrompt(assistantMessageEl) {
    if (!assistantMessageEl || !assistantMessageEl.classList.contains('assistant-message')) {
        return;
    }

    // Find the user message that prompted this assistant response.
    let userEl = assistantMessageEl.previousElementSibling;
    while (userEl && !userEl.classList.contains('user-message')) {
        userEl = userEl.previousElementSibling;
    }
    if (!userEl) return;

    const promptDiv = userEl.querySelector('.prompt-content');
    const prompt = promptDiv ? promptDiv.textContent : '';

    // The msgIdx dataset attribute is set when the user message is pushed to
    // the messages array. It survives DOM reordering and abort/error cases
    // where the messages array and DOM can diverge.
    const msgIdxRaw = userEl.dataset.msgIdx;
    const msgIdx = msgIdxRaw !== undefined ? parseInt(msgIdxRaw, 10) : NaN;
    // Its files come back to the composer with the text.
    const userMsg = typeof messages !== 'undefined' && Number.isFinite(msgIdx) ? messages[msgIdx] : null;
    const docs = userMsg && userMsg.role === 'user' && Array.isArray(userMsg.files) ? userMsg.files.slice() : [];
    if (!prompt && docs.length === 0) return;

    // If this chat has a stream in progress, abort only this chat before mutating state.
    const openRun = (typeof activeRuns !== 'undefined' && typeof currentConversationId !== 'undefined' && currentConversationId)
        ? activeRuns.get(currentConversationId)
        : null;
    if (openRun && openRun.abortController) {
        try { openRun.abortController.abort(); } catch (_e) { /* noop */ }
        const start = Date.now();
        while (activeRuns.has(currentConversationId) && Date.now() - start < 2000) {
            await new Promise(r => setTimeout(r, 20));
        }
    }

    // Trim the messages array using the stored index. If the index is not
    // available (older saved conversations), fall back to counting user
    // bubbles before this one — works because each fresh getGPTResult pushes
    // exactly one user entry.
    if (typeof messages !== 'undefined' && Array.isArray(messages)) {
        if (Number.isFinite(msgIdx) && msgIdx >= 0 && msgIdx <= messages.length) {
            messages.length = msgIdx;
        } else {
            let userCount = 0;
            let sib = userEl.previousElementSibling;
            while (sib) {
                if (sib.classList.contains('user-message')) userCount++;
                sib = sib.previousElementSibling;
            }
            const maxLen = Math.min(messages.length, userCount * 2);
            messages.length = maxLen;
        }
    }

    // The summary covers what was just removed: the message at `through` and the work after it
    // are in it too. The older messages still hold what was sent before the compaction.
    if (typeof conversationCompaction !== 'undefined' && conversationCompaction && messages.length <= conversationCompaction.through) {
        conversationCompaction = null;
    }

    // Remove the user message and every sibling after it from the DOM.
    let cur = userEl;
    while (cur) {
        const next = cur.nextElementSibling;
        cur.remove();
        cur = next;
    }

    // Persist the trimmed conversation now (the auto-save hook only fires
    // after getGPTResult; without it, the deletion would be lost on refresh).
    if (typeof saveCurrentConversation === 'function') {
        try { saveCurrentConversation(); } catch (_e) { /* noop */ }
    }

    // If we deleted everything, return to the landing UI.
    const remainingMessages = responseList.querySelectorAll('.message').length;
    if (remainingMessages === 0 && typeof startNewConversation === 'function') {
        // The prompt comes back to be resent, so it keeps its model.
        startNewConversation({ keepModel: true });
    }

    // Load the prompt back into the active input box and focus it so the
    // user can edit and resubmit.
    if (typeof promptInput !== 'undefined' && promptInput) {
        promptInput.textContent = prompt;
        if (typeof promptInput.focus === 'function') {
            promptInput.focus();
        }
        // Place the caret at the end of the restored text for natural editing.
        try {
            const range = document.createRange();
            range.selectNodeContents(promptInput);
            range.collapse(false);
            const sel = window.getSelection && window.getSelection();
            if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
            }
        } catch (_e) { /* noop */ }
    }
    if (docs.length > 0 && typeof attachedDocs !== 'undefined') {
        attachedDocs = docs;
        updateImagePreviews();
    }
}
