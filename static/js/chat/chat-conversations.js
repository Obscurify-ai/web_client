// chat-conversations.js — Saved conversations (stored by chat-store.js, synced by chat-sync.js).
// Manages the conversations list, load/save/delete/startNew flows, the
// sidebar list rendering, and the getGPTResult wrapper that auto-saves after
// each message exchange. Also restores the last-active conversation on load.

const CONVERSATIONS_KEY = 'obscurify_conversations';
const CURRENT_CONV_KEY = 'obscurify_current_conversation';
// Temporary chat (chat-privacy.js): while on, nothing about the chat is written to this browser.
let temporaryChat = false;
let currentConversationId = null;
// The open chat's messages as this tab last loaded or saved them. Another tab, or a device the
// chat synced from, may have changed the stored chat since; a save then keeps both.
let currentConversationSeen = null;

// Same role and text, message by message (a synced chat may differ in fields this tab ignores).
function messageText(m) {
    if (typeof m.content === 'string') return m.content;
    return Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : '';
}
function messagesStartWith(all, start) {
    return start.length <= all.length && start.every((m, i) => m.role === all[i].role && messageText(m).trim() === messageText(all[i]).trim());
}

function generateConversationId() {
    return 'conv-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
}

function getConversations() {
    return chatStore.all();
}

function saveConversations(conversations) {
    chatStore.save(conversations);
}

function getConversationTitle(messages) {
    if (messages.length === 0) return 'New conversation';
    const firstMessage = messages[0];
    let text = '';
    if (typeof firstMessage.content === 'string') {
        text = firstMessage.content;
    } else if (Array.isArray(firstMessage.content)) {
        const textPart = firstMessage.content.find(p => p.type === 'text');
        text = textPart ? textPart.text : '';
    }
    // A message with only files is named after the first.
    if (!text && Array.isArray(firstMessage.files) && firstMessage.files.length > 0) text = firstMessage.files[0].name;
    // Truncate to ~40 chars
    return text.length > 40 ? text.slice(0, 40) + '...' : text || 'New conversation';
}

function saveCurrentConversation() {
    if (messages.length === 0 || temporaryChat) return;

    const conversations = getConversations();
    const now = Date.now();

    // Deep copy messages to avoid reference issues
    const messagesCopy = JSON.parse(JSON.stringify(messages));

    if (currentConversationId) {
        // Update existing conversation
        let index = conversations.findIndex(c => c.id === currentConversationId);
        const stored = index !== -1 ? conversations[index] : null;
        if (stored && currentConversationSeen !== null && JSON.stringify(stored.messages) !== currentConversationSeen
            && !messagesStartWith(messagesCopy, stored.messages)) {
            if (messagesStartWith(stored.messages, messagesCopy)) {
                // Nothing new here: the stored chat is ahead. Keep it and show it.
                currentConversationSeen = JSON.stringify(stored.messages);
                setTimeout(() => loadConversation(stored.id), 0);
                return;
            }
            // Changed elsewhere while this tab added to it: keep theirs, save ours as a copy.
            const copy = Object.assign({}, stored, { id: generateConversationId(), messages: messagesCopy, createdAt: now, updatedAt: now });
            conversations.unshift(copy);
            currentConversationId = copy.id;
            index = 0;
        }
        if (index !== -1) {
            conversations[index].messages = messagesCopy;
            conversations[index].compaction = conversationCompaction || undefined;
            if (!conversations[index].titleSet && !conversations[index].autoTitle) {
                conversations[index].title = getConversationTitle(messages);
            }
            conversations[index].model = isLocalMode && activeLocalModel ? `local:${activeLocalModel}` : modelSelect.value;
            conversations[index].settings = Object.keys(chatSettings).length ? Object.assign({}, chatSettings) : undefined;
            conversations[index].updatedAt = now;
        }
    } else {
        // Create new conversation
        currentConversationId = generateConversationId();
        conversations.unshift({
            id: currentConversationId,
            title: getConversationTitle(messages),
            model: isLocalMode && activeLocalModel ? `local:${activeLocalModel}` : modelSelect.value,
            messages: messagesCopy,
            compaction: conversationCompaction || undefined,
            settings: Object.keys(chatSettings).length ? Object.assign({}, chatSettings) : undefined,
            createdAt: now,
            updatedAt: now
        });
    }

    saveConversations(conversations);
    currentConversationSeen = JSON.stringify(messagesCopy);
    localStorage.setItem(CURRENT_CONV_KEY, currentConversationId);
    renderConversationsList();
    if (typeof ChatTitles !== 'undefined' && currentConversationId) {
        const cid = currentConversationId;
        setTimeout(() => {
            if (!isGeneratingResponse) ChatTitles.maybeTitle(cid);
        }, 120);
    }
}

// An answer that is still streaming appends to the global `messages` and is saved under
// whichever chat is current when it ends. Switching chats meanwhile put it into the chat
// switched to and marked that one active. So a switch stops the answer first and saves it,
// partial, to its own chat (where it keeps its Continue button), then switches.
async function finishAnswerBeforeSwitch() {
    if (!isGeneratingResponse) return;
    if (currentAbortController) {
        try { currentAbortController.abort(); } catch (_e) { /* noop */ }
    }
    const deadline = Date.now() + 3000;
    while (isGeneratingResponse && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
    }
    saveCurrentConversation();
    // Aborted: whatever is left of it no longer counts as running, so the switch goes ahead.
    isGeneratingResponse = false;
}

function applyConversationModel(conversation) {
    if (!conversation || !conversation.model || conversation.model.startsWith('local:')) {
        return false;
    }
    // Sync provider dropdown to show the conversation's provider
    const providerSelect = document.getElementById('provider-select');
    const modelData = _allModels.find(m => m.id === conversation.model);
    if (modelData && providerSelect) {
        const provider = extractProvider(modelData.name);
        providerSelect.value = provider || '';
        populateModelDropdown(providerSelect.value);
    }
    const selector = `option[value="${CSS.escape(conversation.model)}"]:not(:disabled)`;
    if (modelSelect.querySelector(selector)) {
        modelSelect.value = conversation.model;
        return true;
    }
    return false;
}

function loadConversation(conversationId, jump) {
    if (isGeneratingResponse) {
        finishAnswerBeforeSwitch().then(() => loadConversation(conversationId, jump));
        return;
    }
    // Opening a saved chat leaves the temporary one, which is dropped.
    if (temporaryChat && typeof setTemporaryChat === 'function') setTemporaryChat(false, false);
    const conversation = chatStore.get(conversationId);

    if (!conversation) return;

    // Clear current UI
    responseList.innerHTML = '';
    responseList.style.display = 'none';
    messages = [];
    conversationCompaction = conversation.compaction || null;
    setChatSettings(conversation.settings || {});
    currentConversationId = conversationId;
    localStorage.setItem(CURRENT_CONV_KEY, conversationId);

    // Set the model if available
    if (conversation.model) {
        applyConversationModel(conversation);
        updateModelDisplayName();
    }

    // Restore messages (deep copy to avoid reference issues)
    currentConversationSeen = JSON.stringify(conversation.messages);
    messages = JSON.parse(currentConversationSeen);

    // Fallback model label for older conversations without per-message labels
    let fallbackModelLabel = null;
    if (conversation.model) {
        if (conversation.model.startsWith('local:')) {
            const localModelId = conversation.model.replace('local:', '');
            fallbackModelLabel = getLocalModelDisplayName(localModelId) + ' (Local)';
        } else {
            fallbackModelLabel = conversation.model.includes('/')
                ? conversation.model.split('/').pop()
                : conversation.model;
        }
    }

    // Render messages in UI
    messages.forEach((msg, idx) => {
        const isUser = msg.role === 'user';
        let content = '';
        if (typeof msg.display === 'string') {
            content = msg.display;
        } else if (typeof msg.content === 'string') {
            content = msg.content;
        } else if (Array.isArray(msg.content)) {
            const textPart = msg.content.find(p => p.type === 'text');
            content = textPart ? textPart.text : '';
        }

        if (isUser) {
            const userId = addResponse(true, content, null, undefined, msg.files);
            // Tag with messages-array index so delete-and-retry can locate it.
            const userBubble = document.getElementById(userId)?.closest('.message');
            if (userBubble) userBubble.dataset.msgIdx = String(idx);
        } else {
            // Use per-message modelLabel if available, otherwise fall back to conversation-level
            const modelLabel = msg.modelLabel || fallbackModelLabel;
            const uniqueId = addResponse(false, null, null, modelLabel);
            const responseElement = document.getElementById(uniqueId);
            const assistantBubble = responseElement?.closest('.message');
            if (assistantBubble) assistantBubble.dataset.msgIdx = String(idx);
            // Store raw content for toggle
            rawContentStore[uniqueId] = content;
            // A reply with tool calls or code comes back with its work in the Thinking fold.
            if (Array.isArray(msg.work) && typeof renderSavedCodeTurn === 'function') {
                renderSavedCodeTurn(responseElement, msg);
                answerTextStore[uniqueId] = typeof msg.content === 'string' ? msg.content : '';
            } else {
                // Its web searches go back in the registry the markdown's search tokens point into.
                if (typeof setWebSearchRegistry === 'function') setWebSearchRegistry(msg.searches);
                renderMarkdownIntoElement(responseElement, content);
            }
            if (typeof attachHtmlPreviews === 'function') attachHtmlPreviews(responseElement);
            if (msg.interrupted && idx === messages.length - 1 && typeof showInterrupted === 'function') {
                responseElement.classList.add('code-turn');
                showInterrupted(responseElement, msg.interrupted);
            }
        }
    });

    // Show response list, hide welcome, enter chat mode (instant, no animation)
    if (messages.length > 0) {
        if (typeof enterChatMode === 'function') {
            enterChatMode(true);
        } else {
            document.getElementById('response-list').style.display = 'block';
            document.getElementById('welcome-message').style.display = 'none';
        }
        responseList.style.display = 'block';
        switchToChatInputs();
    } else {
        responseList.style.display = '';
    }

    renderConversationsList();
    closeSidebar();
    if (typeof renderSavedTeeChips === 'function') renderSavedTeeChips();
    if (typeof encryptedActive === 'function' && encryptedActive() && typeof pickEncryptedModel === 'function') pickEncryptedModel();
    if (jump && (jump.msgIdx !== null && jump.msgIdx !== undefined || jump.find)) {
        scrollToMatchedMessage(jump);
    }
    // An answer still running when this chat was last open is finished now (chat-reply.js).
    if (typeof resumePendingReply === 'function') setTimeout(resumePendingReply, 0);
}

function scrollToMatchedMessage(jump) {
    let target = null;
    if (jump.msgIdx !== null && jump.msgIdx !== undefined && jump.msgIdx !== '') {
        target = responseList.querySelector(`.message[data-msg-idx="${CSS.escape(String(jump.msgIdx))}"]`);
    }
    if (!target && jump.find) {
        const ws = String(jump.find).toLowerCase().split(/\s+/).filter(Boolean);
        if (ws.length) {
            const bubbles = Array.from(responseList.querySelectorAll('.message')).reverse();
            target = bubbles.find((b) => {
                const t = (b.textContent || '').toLowerCase();
                return ws.every((w) => t.includes(w));
            }) || null;
        }
    }
    if (!target) return;
    setTimeout(() => {
        target.scrollIntoView({ block: 'center', behavior: 'instant' });
        target.classList.add('search-flash');
        setTimeout(() => target.classList.remove('search-flash'), 2500);
    }, 30);
}

function deleteConversation(conversationId, event) {
    if (event) event.stopPropagation();

    chatStore.remove(conversationId);

    // If deleting current conversation, start fresh
    if (conversationId === currentConversationId) {
        startNewConversation();
    }

    renderConversationsList();
}

function startNewConversation(options = {}) {
    if (isGeneratingResponse) {
        finishAnswerBeforeSwitch().then(() => startNewConversation(options));
        return;
    }
    currentConversationId = null;
    currentConversationSeen = null;
    localStorage.removeItem(CURRENT_CONV_KEY);
    messages = [];
    conversationCompaction = null;
    setChatSettings(newChatSettings());
    // A new chat starts on the first favorite, not on the last chat's model.
    if (!options.keepModel && typeof selectFavoriteForNewChat === 'function') {
        selectFavoriteForNewChat();
    }
    responseList.innerHTML = '';
    if (typeof enterLandingMode === 'function') {
        enterLandingMode();
    } else {
        document.getElementById('response-list').style.display = 'none';
        document.getElementById('welcome-message').style.display = 'flex';
    }
    // Switch back to landing inputs
    submitButton = landingSubmitButton;
    promptInput = landingPromptInput;
    imageInput = landingImageInput;
    renderConversationsList();
}

function formatTimeAgo(timestamp) {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return 'just now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.floor(hours / 24);
    if (days < 7) return days + 'd ago';
    return new Date(timestamp).toLocaleDateString();
}

// The sidebar list: a search box over every chat's words, pinned chats first, then folders
// (folded or open, kept per browser), then the rest. Each chat and folder has a ⋯ menu.
const FOLDERS_CLOSED_KEY = 'obscurify_folders_closed';
let conversationQuery = '';
let conversationSearchRecent = false;

function closedFolders() {
    try { return JSON.parse(localStorage.getItem(FOLDERS_CLOSED_KEY) || '[]'); } catch (_e) { return []; }
}

const MORE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="19" cy="12" r="2"></circle></svg>';
const PIN_ICON = '<svg class="conversation-item-pin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 17v5"></path><path d="M9 10.76V4h6v6.76l3 3.24v2H6v-2z"></path></svg>';

function conversationItemHtml(conv, hit) {
    const snippet = hit && hit.snip ? (hit.you ? 'You: ' : '') + hit.snip : '';
    const msgAttr = hit && hit.msg_idx !== null && hit.msg_idx !== undefined ? ` data-msg-idx="${escapeAttr(String(hit.msg_idx))}"` : '';
    const findAttr = hit && hit.find ? ` data-find="${escapeAttr(hit.find)}"` : '';
    return `
        <div class="conversation-row">
            <button class="conversation-item ${conv.id === currentConversationId ? 'active' : ''}" data-id="${escapeAttr(conv.id)}"${msgAttr}${findAttr}>
                ${conv.pinned ? PIN_ICON : ''}
                <span class="conversation-item-text">
                    <span class="conversation-item-title">${escapeHtml(conv.title)}</span>
                    ${snippet ? `<span class="conversation-item-snippet">${escapeHtml(snippet)}</span>` : ''}
                </span>
                <span class="conversation-item-meta">${formatTimeAgo(conv.updatedAt)}</span>
            </button>
            <button class="conversation-item-more" data-id="${escapeAttr(conv.id)}" title="More" aria-label="More for this chat">${MORE_ICON}</button>
        </div>`;
}

function renderConversationsList() {
    const listEl = document.getElementById('conversations-list');
    if (!listEl) return;

    // To look at only: copies of every chat, pictures included, on each draw stalled phones.
    const conversations = [...chatStore.list()].sort((a, b) => b.updatedAt - a.updatedAt);
    const searchWrap = document.getElementById('conversation-search-bar') || document.getElementById('conversation-search');
    const recentBtn = document.getElementById('conversation-search-recent');
    const clearBtn = document.getElementById('conversation-search-clear');
    const hasQuery = conversationQuery.trim().length > 0;
    if (searchWrap) searchWrap.hidden = conversations.length === 0 && !hasQuery;
    if (recentBtn) {
        recentBtn.hidden = !hasQuery;
        recentBtn.classList.toggle('active', conversationSearchRecent);
        recentBtn.setAttribute('aria-pressed', String(conversationSearchRecent));
    }
    if (clearBtn) clearBtn.hidden = !hasQuery;

    if (conversations.length === 0) {
        const arriving = window.ChatSync && ChatSync.arriving();
        drawConversations(listEl, `<p class="conversations-empty">${arriving ? 'Loading chats…' : 'No saved conversations'}</p>`);
        return;
    }

    let html = '';
    if (hasQuery) {
        const byId = new Map(conversations.map((c) => [c.id, c]));
        const hits = typeof ChatSearch !== 'undefined'
            ? ChatSearch.search(conversationQuery, conversations, conversationSearchRecent, renderConversationsList)
            : [];
        const rows = [];
        for (const h of hits) {
            const conv = byId.get(h.id);
            if (conv) rows.push(conversationItemHtml(conv, h));
        }
        html = rows.length ? rows.join('') : '<p class="conversations-empty">No chats match</p>';
    } else {
        const pinned = conversations.filter((c) => c.pinned);
        const filed = conversations.filter((c) => !c.pinned && c.folder);
        const rest = conversations.filter((c) => !c.pinned && !c.folder);
        const folders = [...new Set(filed.map((c) => c.folder))].sort((a, b) => a.localeCompare(b));
        const closed = closedFolders();
        if (pinned.length) html += '<p class="conversations-group">Pinned</p>' + pinned.map((c) => conversationItemHtml(c)).join('');
        for (const name of folders) {
            const inside = filed.filter((c) => c.folder === name);
            const open = !closed.includes(name);
            html += `
                <div class="conversation-row conversation-folder-row">
                    <button class="conversation-folder ${open ? 'open' : ''}" data-folder="${escapeAttr(name)}" aria-expanded="${open}">
                        <svg class="conversation-folder-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 6 15 12 9 18"></polyline></svg>
                        <span class="conversation-item-title">${escapeHtml(name)}</span>
                        <span class="conversation-item-meta">${inside.length}</span>
                    </button>
                    <button class="conversation-folder-more" data-folder="${escapeAttr(name)}" title="More" aria-label="More for this folder">${MORE_ICON}</button>
                </div>`;
            if (open) html += '<div class="conversation-folder-items">' + inside.map((c) => conversationItemHtml(c)).join('') + '</div>';
        }
        if (rest.length && (pinned.length || folders.length)) html += '<p class="conversations-group">Chats</p>';
        html += rest.map((c) => conversationItemHtml(c)).join('');
    }
    drawConversations(listEl, html);
}

// Only when something shown changed (a sync round redraws every 30 s, usually the same list).
let drawnConversations = null;
function drawConversations(listEl, html) {
    if (html === drawnConversations) return;
    drawnConversations = html;
    listEl.innerHTML = html;
}

// One listener for every row, whenever it was drawn.
function onConversationsClick(e) {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.classList.contains('conversation-item')) {
        const hasJump = btn.dataset.msgIdx !== undefined || btn.dataset.find !== undefined;
        const jump = hasJump
            ? { msgIdx: btn.dataset.msgIdx !== undefined ? Number(btn.dataset.msgIdx) : null, find: btn.dataset.find || '' }
            : null;
        loadConversation(btn.dataset.id, jump);
    } else if (btn.classList.contains('conversation-item-more')) {
        e.stopPropagation();
        openConversationMenu(btn, chatMenuItems(btn.dataset.id));
    } else if (btn.classList.contains('conversation-folder')) {
        const name = btn.dataset.folder;
        const closedNow = closedFolders();
        const next = closedNow.includes(name) ? closedNow.filter((n) => n !== name) : closedNow.concat([name]);
        localStorage.setItem(FOLDERS_CLOSED_KEY, JSON.stringify(next));
        renderConversationsList();
    } else if (btn.classList.contains('conversation-folder-more')) {
        e.stopPropagation();
        openConversationMenu(btn, folderMenuItems(btn.dataset.folder));
    }
}

// Changes one stored conversation and redraws the list.
function updateConversation(id, change) {
    chatStore.update(id, change);
    renderConversationsList();
}

function folderNames() {
    return [...new Set(chatStore.list().map((c) => c.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function askFolderName(current) {
    const name = (prompt('Folder name', current || '') || '').trim().slice(0, 60);
    return name || null;
}

function chatMenuItems(id) {
    const conv = chatStore.list().find((c) => c.id === id);
    if (!conv) return [];
    const items = [
        [conv.pinned ? 'Unpin' : 'Pin', () => updateConversation(id, (c) => { c.pinned = !c.pinned || undefined; })],
        ['Move to folder', () => moveMenuItems(id)],
    ];
    if (conv.folder) items.push(['Remove from folder', () => updateConversation(id, (c) => { delete c.folder; })]);
    items.push(['Rename', () => {
        const title = (prompt('Rename chat', conv.title || '') || '').trim().slice(0, 120);
        if (title) updateConversation(id, (c) => { c.title = title; c.titleSet = true; delete c.autoTitle; });
    }]);
    items.push(['Delete', () => deleteConversation(id), 'danger']);
    return items;
}

// The second step of "Move to folder": the folders there are, or a new one.
function moveMenuItems(id) {
    const conv = chatStore.list().find((c) => c.id === id);
    const items = folderNames().filter((n) => !conv || n !== conv.folder)
        .map((name) => [name, () => updateConversation(id, (c) => { c.folder = name; })]);
    items.push(['New folder…', () => {
        const name = askFolderName();
        if (name) updateConversation(id, (c) => { c.folder = name; });
    }]);
    return items;
}

function folderMenuItems(name) {
    return [
        ['Rename folder', () => {
            const next = askFolderName(name);
            if (!next || next === name) return;
            const conversations = getConversations();
            conversations.forEach((c) => { if (c.folder === name) c.folder = next; });
            saveConversations(conversations);
            renderConversationsList();
        }],
        ['Remove folder (keeps its chats)', () => {
            const conversations = getConversations();
            conversations.forEach((c) => { if (c.folder === name) delete c.folder; });
            saveConversations(conversations);
            renderConversationsList();
        }],
    ];
}

// One small menu at a time, next to the ⋯ that opened it. An item returning a list shows that
// list in its place (Move to folder).
function openConversationMenu(anchor, items) {
    closeConversationMenu();
    const menu = document.createElement('div');
    menu.id = 'conversation-menu';
    menu.className = 'conversation-menu';
    menu.setAttribute('role', 'menu');
    const fill = (list) => {
        menu.replaceChildren();
        for (const [label, run, kind] of list) {
            const b = document.createElement('button');
            b.type = 'button';
            b.setAttribute('role', 'menuitem');
            b.className = 'conversation-menu-item' + (kind === 'danger' ? ' danger' : '');
            b.textContent = label;
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                const next = run();
                if (Array.isArray(next)) fill(next);
                else closeConversationMenu();
            });
            menu.appendChild(b);
        }
    };
    fill(items);
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    const h = menu.offsetHeight;
    menu.style.top = (r.bottom + 4 + h > window.innerHeight ? Math.max(8, r.top - 4 - h) : r.bottom + 4) + 'px';
    menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    setTimeout(() => document.addEventListener('click', closeConversationMenu, { once: true }), 0);
}

function closeConversationMenu() {
    const menu = document.getElementById('conversation-menu');
    if (menu) menu.remove();
}

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeConversationMenu(); });

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/`/g, '&#96;');
}

// Hook into message sending to auto-save conversations
const originalGetGPTResult = getGPTResult;
getGPTResult = async function(...args) {
    if (currentConversationId && typeof ChatTitles !== 'undefined') ChatTitles.cancel(currentConversationId);
    const result = await originalGetGPTResult.apply(this, args);
    // Save after each message exchange
    setTimeout(() => saveCurrentConversation(), 100);
    return result;
};

// Initialize conversations list on load
// A prompt handed over in the address (?q=), e.g. by Firefox's AI chatbot
// sidebar for "Ask AI Chatbot" / "Summarize page". Taken out of the address
// so a reload or a shared link doesn't bring it back. Never sent on its own:
// a link must not spend anyone's balance or quota.
function takeHandoffPrompt() {
    try {
        const params = new URLSearchParams(location.search);
        if (!params.has('q')) return '';
        const prompt = (params.get('q') || '').slice(0, 20000);
        params.delete('q');
        const rest = params.toString();
        history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
        return prompt.trim() ? prompt : '';
    } catch (_e) {
        return '';
    }
}

function prefillPrompt(text) {
    startNewConversation();
    landingPromptInput.textContent = text; // plain text, never parsed as HTML
    landingPromptInput.focus();
    try {
        const range = document.createRange();
        range.selectNodeContents(landingPromptInput);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    } catch (_e) { /* caret stays at the start */ }
    landingPromptInput.scrollTop = landingPromptInput.scrollHeight;
}

document.addEventListener('DOMContentLoaded', async function() {
    await chatStore.ready;
    renderConversationsList();
    const listEl = document.getElementById('conversations-list');
    if (listEl) listEl.addEventListener('click', onConversationsClick);
    const searchEl = document.getElementById('conversation-search');
    if (searchEl) {
        searchEl.addEventListener('focus', () => {
            if (typeof ChatSearch !== 'undefined') ChatSearch.warm();
        });
        searchEl.addEventListener('input', () => {
            conversationQuery = searchEl.value;
            renderConversationsList();
        });
    }
    const recentBtn = document.getElementById('conversation-search-recent');
    if (recentBtn) {
        recentBtn.addEventListener('click', () => {
            conversationSearchRecent = !conversationSearchRecent;
            renderConversationsList();
        });
    }
    const clearBtn = document.getElementById('conversation-search-clear');
    if (clearBtn && searchEl) {
        clearBtn.addEventListener('click', () => {
            conversationQuery = '';
            searchEl.value = '';
            renderConversationsList();
            searchEl.focus();
        });
    }

    const handoff = takeHandoffPrompt();
    if (handoff) {
        prefillPrompt(handoff);
        return; // the user reviews it and presses Enter
    }

    // Restore last conversation if any
    const lastConvId = localStorage.getItem(CURRENT_CONV_KEY);
    if (lastConvId) {
        if (chatStore.ids().includes(lastConvId)) {
            loadConversation(lastConvId);
        }
    }
});

// New conversation button
const newConvBtn = document.getElementById('new-conversation-btn');
if (newConvBtn) {
    newConvBtn.addEventListener('click', () => {
        startNewConversation();
        closeSidebar();
    });
}
