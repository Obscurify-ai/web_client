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

function saveRunConversation(run, messagesOverride) {
    if (!run || !run.convId) return;
    const msgs = messagesOverride || run.messages;
    if (!Array.isArray(msgs) || msgs.length === 0) return;

    const now = Date.now();
    const messagesCopy = JSON.parse(JSON.stringify(msgs));
    const settingsCopy = run.settings && Object.keys(run.settings).length ? Object.assign({}, run.settings) : undefined;

    if (run.temporary) {
        tempConversations.set(run.convId, {
            id: run.convId,
            title: getConversationTitle(messagesCopy),
            model: run.model,
            messages: messagesCopy,
            compaction: run.compaction || undefined,
            toolTag: run.toolTag || undefined,
            settings: settingsCopy,
            createdAt: run.createdAt || now,
            updatedAt: now,
            temp: true,
        });
        renderConversationsList();
        return;
    }

    const conversations = getConversations();
    let targetId = run.convId;
    let index = conversations.findIndex(c => c.id === targetId);
    const stored = index !== -1 ? conversations[index] : null;
    if (stored && currentConversationId === targetId && currentConversationSeen !== null
        && JSON.stringify(stored.messages) !== currentConversationSeen
        && !messagesStartWith(messagesCopy, stored.messages)) {
        if (messagesStartWith(stored.messages, messagesCopy)) {
            if (!activeRuns.has(targetId)) {
                currentConversationSeen = JSON.stringify(stored.messages);
                setTimeout(() => { if (currentConversationId === targetId) loadConversation(stored.id); }, 0);
            }
            return;
        }
        const copy = Object.assign({}, stored, { id: generateConversationId(), messages: messagesCopy, createdAt: now, updatedAt: now });
        conversations.unshift(copy);
        if (currentConversationId === targetId) currentConversationId = copy.id;
        targetId = copy.id;
        run.convId = targetId;
        index = 0;
    }
    if (index !== -1) {
        conversations[index].messages = messagesCopy;
        conversations[index].compaction = run.compaction || undefined;
        conversations[index].toolTag = run.toolTag || undefined;
        if (!conversations[index].titleSet && !conversations[index].autoTitle) {
            conversations[index].title = getConversationTitle(messagesCopy);
        }
        conversations[index].model = run.model;
        conversations[index].settings = settingsCopy;
        conversations[index].updatedAt = now;
    } else {
        conversations.unshift({
            id: targetId,
            title: getConversationTitle(messagesCopy),
            model: run.model,
            messages: messagesCopy,
            compaction: run.compaction || undefined,
            toolTag: run.toolTag || undefined,
            settings: settingsCopy,
            createdAt: run.createdAt || now,
            updatedAt: now,
        });
    }

    saveConversations(conversations);
    if (currentConversationId === targetId) {
        currentConversationSeen = JSON.stringify(messagesCopy);
        localStorage.setItem(CURRENT_CONV_KEY, targetId);
    }
    renderConversationsList();
    if (typeof ChatTitles !== 'undefined' && targetId && !messagesOverride) {
        const cid = targetId;
        setTimeout(() => {
            if (!activeRuns.has(cid)) ChatTitles.maybeTitle(cid);
        }, 120);
    }
}

function saveCurrentConversation() {
    if (messages.length === 0) return;
    if (currentConversationId && activeRuns.has(currentConversationId)) {
        const run = activeRuns.get(currentConversationId);
        run.compaction = conversationCompaction;
        run.toolTag = conversationToolTag;
        run.settings = Object.assign({}, chatSettings);
        saveRunConversation(run);
        return;
    }
    if (temporaryChat) {
        if (!currentConversationId) currentConversationId = 'temp-' + generateConversationId();
        saveRunConversation({
            convId: currentConversationId,
            temporary: true,
            messages,
            compaction: conversationCompaction,
            toolTag: conversationToolTag,
            settings: chatSettings,
            model: isLocalMode && activeLocalModel ? `local:${activeLocalModel}` : modelSelect.value,
        });
        return;
    }
    if (!currentConversationId) currentConversationId = generateConversationId();
    saveRunConversation({
        convId: currentConversationId,
        temporary: false,
        messages,
        compaction: conversationCompaction,
        toolTag: conversationToolTag,
        settings: chatSettings,
        model: isLocalMode && activeLocalModel ? `local:${activeLocalModel}` : modelSelect.value,
    });
}

// Keep the currently visible chat's DOM (and latest metadata) off-screen when switching away so
// background streams keep updating their own elements without touching whichever chat is open.
function stashCurrentViewDom() {
    if (!currentConversationId) return;
    const run = activeRuns.get(currentConversationId);
    if (run) {
        run.compaction = conversationCompaction;
        run.toolTag = conversationToolTag;
        run.settings = Object.assign({}, chatSettings);
        if (!run.detachedDom) run.detachedDom = document.createDocumentFragment();
        while (responseList.firstChild) run.detachedDom.appendChild(responseList.firstChild);
        return;
    }
    if (temporaryChat) {
        if (messages.length > 0) {
            tempConversations.set(currentConversationId, {
                id: currentConversationId,
                title: getConversationTitle(messages),
                model: isLocalMode && activeLocalModel ? `local:${activeLocalModel}` : modelSelect.value,
                messages: JSON.parse(JSON.stringify(messages)),
                compaction: conversationCompaction || undefined,
                toolTag: conversationToolTag || undefined,
                settings: Object.keys(chatSettings).length ? Object.assign({}, chatSettings) : undefined,
                updatedAt: Date.now(),
                temp: true,
            });
        } else {
            tempConversations.delete(currentConversationId);
        }
    }
}

function conversationModelId(conversation) {
    if (!conversation) return '';
    if (conversation.model) return conversation.model;
    const msgs = conversation.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i] && msgs[i].model) return msgs[i].model;
    }
    return '';
}

function applyConversationModel(conversation) {
    const convModel = conversationModelId(conversation);
    if (!convModel || convModel.startsWith('local:')) {
        return false;
    }
    const providerSelect = document.getElementById('provider-select');
    const modelData = _allModels.find(m => m.id === convModel);
    if (modelData && providerSelect) {
        const msgs = Array.isArray(conversation && conversation.messages) ? conversation.messages : [];
        const savedProvider = ([...msgs].reverse().find(m => m && m.provider) || {}).provider || '';
        const providers = typeof modelProviders === 'function'
            ? modelProviders(modelData)
            : (extractProvider(modelData.name) ? [extractProvider(modelData.name)] : []);
        const chosen = savedProvider && providers.includes(savedProvider)
            ? savedProvider
            : (providers.length === 1 ? providers[0] : '');
        providerSelect.value = chosen;
        populateModelDropdown(providerSelect.value);
    }
    const selector = `option[value="${CSS.escape(convModel)}"]:not(:disabled)`;
    if (modelSelect.querySelector(selector)) {
        if (modelSelect.value !== convModel) {
            modelSelect.value = convModel;
            modelSelect.dispatchEvent(new Event('change'));
        }
        if (typeof renderModelPicker === 'function') renderModelPicker();
        return true;
    }
    return false;
}

function loadConversation(conversationId, jump) {
    if (conversationId === currentConversationId && activeRuns.has(conversationId)) {
        closeSidebar();
        return;
    }
    stashCurrentViewDom();

    const liveRun = activeRuns.get(conversationId);
    if (liveRun) {
        if (typeof setTemporaryChat === 'function') setTemporaryChat(Boolean(liveRun.temporary), false);
        else temporaryChat = Boolean(liveRun.temporary);
        currentConversationId = conversationId;
        if (!liveRun.temporary) localStorage.setItem(CURRENT_CONV_KEY, conversationId);
        conversationCompaction = liveRun.compaction || null;
        conversationToolTag = liveRun.toolTag || null;
        setChatSettings(liveRun.settings || {});
        if (liveRun.model && !liveRun.isLocal) {
            applyConversationModel({ model: liveRun.model, messages: liveRun.messages });
            updateModelDisplayName();
        }
        messages = liveRun.messages;
        currentConversationSeen = JSON.stringify(liveRun.messages);
        responseList.innerHTML = '';
        if (liveRun.detachedDom) responseList.appendChild(liveRun.detachedDom);
        if (typeof enterChatMode === 'function') {
            enterChatMode(true);
        } else {
            document.getElementById('response-list').style.display = 'block';
            document.getElementById('welcome-message').style.display = 'none';
        }
        responseList.style.display = 'block';
        switchToChatInputs();
        syncActiveViewControls();
        renderConversationsList();
        closeSidebar();
        if (typeof chatFollow !== 'undefined') chatFollow.start();
        if (jump && (jump.msgIdx !== null && jump.msgIdx !== undefined || jump.find)) {
            scrollToMatchedMessage(jump);
        }
        return;
    }

    const tempConv = tempConversations.get(conversationId);
    const conversation = tempConv || chatStore.get(conversationId);
    if (!conversation) return;

    if (typeof setTemporaryChat === 'function') setTemporaryChat(Boolean(tempConv), false);
    else temporaryChat = Boolean(tempConv);

    // Clear current UI
    responseList.innerHTML = '';
    responseList.style.display = 'none';
    messages = [];
    conversationCompaction = conversation.compaction || null;
    conversationToolTag = conversation.toolTag || null;
    setChatSettings(conversation.settings || {});
    currentConversationId = conversationId;
    if (!tempConv) localStorage.setItem(CURRENT_CONV_KEY, conversationId);

    // Set the model if available
    const convModel = conversationModelId(conversation);
    if (convModel) {
        applyConversationModel(conversation);
        updateModelDisplayName();
    }

    // Restore messages (deep copy to avoid reference issues)
    currentConversationSeen = JSON.stringify(conversation.messages);
    messages = JSON.parse(currentConversationSeen);

    // Fallback model label for older conversations without per-message labels
    let fallbackModelLabel = null;
    if (convModel) {
        if (convModel.startsWith('local:')) {
            const localModelId = convModel.replace('local:', '');
            fallbackModelLabel = getLocalModelDisplayName(localModelId) + ' (Local)';
        } else {
            fallbackModelLabel = convModel.includes('/')
                ? convModel.split('/').pop()
                : convModel;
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
            if (typeof attachHtmlPreviews === 'function') attachHtmlPreviews(responseElement, responseElement._turnView && responseElement._turnView.pages);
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
    syncActiveViewControls();
    if (typeof renderSavedTeeChips === 'function') renderSavedTeeChips();
    if (typeof encryptedActive === 'function' && encryptedActive() && typeof pickEncryptedModel === 'function') pickEncryptedModel();
    if (jump && (jump.msgIdx !== null && jump.msgIdx !== undefined || jump.find)) {
        scrollToMatchedMessage(jump);
    }
    // An answer still running when this chat was last open is finished now (chat-reply.js).
    if (!tempConv && typeof resumePendingReply === 'function') setTimeout(() => resumePendingReply(conversationId), 0);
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

    const running = activeRuns.get(conversationId);
    if (running) {
        try { running.abortController.abort(); } catch (_e) { /* noop */ }
        activeRuns.delete(conversationId);
    }
    tempConversations.delete(conversationId);
    chatStore.remove(conversationId);

    // If deleting current conversation, start fresh
    if (conversationId === currentConversationId) {
        startNewConversation();
    }

    renderConversationsList();
}

function startNewConversation(options = {}) {
    stashCurrentViewDom();
    currentConversationId = null;
    currentConversationSeen = null;
    localStorage.removeItem(CURRENT_CONV_KEY);
    messages = [];
    conversationCompaction = null;
    conversationToolTag = null;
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
    syncActiveViewControls();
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
    const busyDot = activeRuns.has(conv.id) ? '<span class="conversation-item-busy" aria-label="Answering"></span>' : '';
    return `
        <div class="conversation-row">
            <button class="conversation-item ${conv.id === currentConversationId ? 'active' : ''}" data-id="${escapeAttr(conv.id)}"${msgAttr}${findAttr}>
                ${conv.pinned ? PIN_ICON : ''}
                <span class="conversation-item-text">
                    <span class="conversation-item-title">${escapeHtml(conv.title)}</span>
                    ${snippet ? `<span class="conversation-item-snippet">${escapeHtml(snippet)}</span>` : ''}
                </span>
                ${busyDot}
                <span class="conversation-item-meta">${formatTimeAgo(conv.updatedAt)}</span>
            </button>
            <button class="conversation-item-more" data-id="${escapeAttr(conv.id)}" title="More" aria-label="More for this chat">${MORE_ICON}</button>
        </div>`;
}

function renderConversationsList() {
    const listEl = document.getElementById('conversations-list');
    if (!listEl) return;

    // To look at only: copies of every chat, pictures included, on each draw stalled phones.
    const temps = [...tempConversations.values()].filter((c) => c && c.id && c.messages && c.messages.length > 0);
    const savedList = chatStore.list().filter((c) => !tempConversations.has(c.id));
    const conversations = [...temps, ...savedList].sort((a, b) => b.updatedAt - a.updatedAt);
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
        const t = window.obsT || ((s) => s);
        drawConversations(listEl, `<p class="conversations-empty">${escapeHtml(arriving ? t('Loading chats…') : t('No saved conversations'))}</p>`);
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
        const t = window.obsT || ((s) => s);
        html = rows.length ? rows.join('') : `<p class="conversations-empty">${escapeHtml(t('No chats match'))}</p>`;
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

// Hook into message sending to cancel any pending auto-title for the open chat before a new turn.
// Saving is handled explicitly per-run inside getGPTResult / saveRunConversation so a delayed save
// never overwrites whichever chat the user switched to.
const originalGetGPTResult = getGPTResult;
getGPTResult = async function(...args) {
    if (currentConversationId && typeof ChatTitles !== 'undefined') ChatTitles.cancel(currentConversationId);
    return originalGetGPTResult.apply(this, args);
};

// Initialize conversations list on load
// A prompt handed over in the address (?q=), e.g. by Firefox's AI chatbot
// sidebar for "Ask AI Chatbot" / "Summarize page". Taken out of the address
// so a reload or a shared link doesn't bring it back. Never sent on its own:
// a link must not spend anyone's balance or quota.
function takeHandoffPrompt() {
    // What was being sent when the balance ran out (chat-topup.js), back in the box after paying.
    const kept = typeof takeTopUpDraft === 'function' ? takeTopUpDraft() : '';
    if (kept) return kept;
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
    if (typeof resumeAllPendingReplies === 'function') setTimeout(resumeAllPendingReplies, 50);
    document.addEventListener('obscurify:lang', () => renderConversationsList());
});

// New conversation button
const newConvBtn = document.getElementById('new-conversation-btn');
if (newConvBtn) {
    newConvBtn.addEventListener('click', () => {
        startNewConversation();
        closeSidebar();
    });
}
