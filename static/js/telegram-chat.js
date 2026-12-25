'use strict';

// Keep only a known placement. Never parse Telegram's identity data.
const launchPlacement = new URLSearchParams(location.search).get('tgWebAppStartParam')
    ?? new URLSearchParams(location.hash.slice(1)).get('tgWebAppStartParam');
const signupSource = ['channel', 'community', 'website', 'findmini', 'tapps', 'botcollection'].includes(launchPlacement)
    ? 'tag:telegram-' + launchPlacement : 'tag:telegram';
if (location.search || location.hash) history.replaceState(null, '', location.pathname);

const form = document.querySelector('#chat');
const promptInput = document.querySelector('#prompt');
const conversation = document.querySelector('#messages');
const statusText = document.querySelector('#status');
const clear = document.querySelector('#clear-chat');
const send = document.querySelector('#send-message');
const stop = document.querySelector('#stop-message');
const commandMenu = document.querySelector('#slash-commands');
const commandButtons = [...commandMenu.querySelectorAll('button')];
const accountButton = document.querySelector('#account-button');
const accountDialog = document.querySelector('#account-dialog');
const accountDetails = document.querySelector('#account-details');
const signInForm = document.querySelector('#sign-in-form');
const openSignup = document.querySelector('#show-signup');
const apiKeyInput = document.querySelector('#api-key');
const signInStatus = document.querySelector('#signin-status');
const signupForm = document.querySelector('#signup-form');
const signupStatus = document.querySelector('#signup-status');
const signupButton = document.querySelector('#create-account');
const backToSignIn = document.querySelector('#back-to-signin');
const terms = document.querySelector('#accept-terms');
const acceptTerms = terms.querySelector('input');
const saveCode = document.querySelector('#save-account-code');
const newAccountCode = document.querySelector('#new-account-code');
const doneAccount = accountDialog.querySelector('[data-close]');
const topUpDialog = document.querySelector('#topup-dialog');
const topUpText = document.querySelector('#topup-text');
const topUpGo = document.querySelector('#topup-go');
const modelButton = document.querySelector('#model-button');
const picker = document.querySelector('#model-picker');
const modelSearch = document.querySelector('#model-search');
const options = document.querySelector('#model-options');
const chatsButton = document.querySelector('#chats-button');
const chatsCount = document.querySelector('#chats-count');
const chatsBusyDot = document.querySelector('#chats-busy-dot');
const chatsDialog = document.querySelector('#chats-dialog');
const chatsList = document.querySelector('#chats-list');
const chatsNew = document.querySelector('#chats-new');
const guestModel = { id: form.dataset.model, name: 'Guest chat' };
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });

let chatSeq = 0;
function createChat(initialModel = guestModel) {
    return {
        id: 'tg-' + (++chatSeq),
        title: 'New chat',
        model: initialModel,
        messages: [],
        compaction: null,
        nodes: document.createDocumentFragment(),
        status: '',
        draft: '',
        running: null,
    };
}

let models = [];
let chats = [createChat()];
let activeChat = chats[0];
let account = null;
let signingIn = null;
let newAccountKey = '';

function apiFetch(path, { key = '', ...init } = {}) {
    const headers = new Headers(init.headers);
    if (key) headers.set('Authorization', 'Bearer ' + key);
    return fetch(path, { ...init, headers, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' });
}

function apiError(body, fallback, status) {
    const message = body?.error?.message ?? body?.error ?? body?.detail;
    const error = new Error(typeof message === 'string' ? message : fallback);
    error.status = status;
    // A refusal that names its fix: the server's top_up_url or upgrade_url (an /account link).
    const fix = (name) => body?.error?.[name] ?? body?.[name];
    if (typeof fix('upgrade_url') === 'string') error.fix = { action: 'Upgrade', url: fix('upgrade_url') };
    else if (typeof fix('top_up_url') === 'string' || status === 402) error.fix = { action: 'Add credit', url: fix('top_up_url') };
    return error;
}

async function readJson(response) {
    const body = await response.json().catch(() => null);
    if (!response.ok || body === null) {
        throw apiError(body, 'Request failed (' + response.status + '). Try again.', response.status);
    }
    return body;
}

async function getJson(path, key, signal) {
    return readJson(await apiFetch(path, { key, signal }));
}

async function postJson(path, body) {
    return readJson(await apiFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    }));
}

function modelLabel(entry) {
    if (!entry) return '';
    return ModelCatalogSearch.stripProvider(entry.name || '', ModelCatalogSearch.modelProviders(entry)) || entry.id;
}

function selectModel(next) {
    activeChat.model = next;
    modelButton.textContent = modelLabel(next);
}

function updateCommandMenu() {
    const input = promptInput.value.trimStart();
    for (const button of commandButtons) {
        button.hidden = !input.startsWith('/') || !button.value.startsWith(input);
    }
    commandMenu.hidden = activeChat.running !== null || commandButtons.every((button) => button.hidden);
}

function updateChatsButton() {
    const anyOther = chats.length > 1;
    const anyRunning = chats.some((c) => c.running !== null);
    chatsButton.hidden = !anyOther;
    chatsCount.textContent = String(chats.length);
    chatsBusyDot.hidden = !anyRunning;
    if (chatsDialog.open) renderChatsList();
}

function updateControls() {
    const busy = activeChat.running !== null;
    clear.disabled = !busy && activeChat.messages.length === 0;
    modelButton.disabled = busy || !account;
    accountButton.disabled = chats.some((c) => c.running !== null);
    promptInput.readOnly = busy;
    send.disabled = busy;
    send.hidden = busy;
    stop.hidden = !busy;
    modelButton.textContent = modelLabel(activeChat.model);
    statusText.textContent = activeChat.status;
    updateChatsButton();
    updateCommandMenu();
}

function stashActiveNodes() {
    activeChat.draft = promptInput.value;
    while (conversation.firstChild) activeChat.nodes.appendChild(conversation.firstChild);
}

function switchChat(next) {
    if (next === activeChat) return;
    stashActiveNodes();
    activeChat = next;
    conversation.replaceChildren(activeChat.nodes);
    promptInput.value = activeChat.draft;
    conversation.scrollTop = conversation.scrollHeight;
    updateControls();
}

function startNewChat() {
    if (activeChat.messages.length === 0 && !activeChat.running) {
        activeChat.compaction = null;
        activeChat.status = '';
        activeChat.draft = '';
        conversation.replaceChildren();
        promptInput.value = '';
        updateControls();
        promptInput.focus();
        return;
    }
    const existingEmpty = chats.find((c) => c !== activeChat && c.messages.length === 0 && !c.running);
    const next = existingEmpty || createChat(activeChat.model);
    if (!existingEmpty) chats.push(next);
    switchChat(next);
    promptInput.focus();
}

function resetAllChats() {
    for (const c of chats) c.running?.abort();
    const fresh = createChat(guestModel);
    chats = [fresh];
    activeChat = fresh;
    conversation.replaceChildren();
    promptInput.value = '';
    updateControls();
}

function renderChatsList() {
    chatsList.replaceChildren();
    for (const c of chats) {
        const button = document.createElement('button');
        button.type = 'button';
        if (c === activeChat) button.setAttribute('aria-current', 'true');
        const label = document.createElement('span');
        label.textContent = c.title;
        button.append(label);
        if (c.running) {
            const dot = document.createElement('span');
            dot.className = 'busy-dot';
            dot.setAttribute('aria-label', 'Answering');
            button.append(dot);
        }
        button.addEventListener('click', () => {
            switchChat(c);
            chatsDialog.close();
            promptInput.focus();
        });
        chatsList.append(button);
    }
}

function openChatsDialog() {
    renderChatsList();
    chatsDialog.showModal();
}

function setAccount(next) {
    account = next;
    signInForm.hidden = Boolean(next);
    accountDetails.hidden = !next;
    if (next) {
        accountButton.textContent = next.plan.plan_name + ' · ' + usd.format(next.balance);
        accountButton.setAttribute('aria-label', 'Account');
    } else {
        accountButton.textContent = 'Sign in';
        accountButton.removeAttribute('aria-label');
        models = [];
    }
    resetAllChats();
}

function restrictionsFor(entry, plan, frontier, uncensored) {
    if (entry.available === false) return 'Temporarily unavailable';
    if (!plan.can_access_uncensored && uncensored.includes(entry.id)) return plan.uncensored_lock || 'Requires an eligible plan';
    if (!plan.can_access_frontier && frontier.includes(entry.id)) return plan.frontier_lock || 'Requires an eligible plan';
    return '';
}

let publicCatalogPromise = null;
function getPublicCatalog(signal) {
    if (!publicCatalogPromise) {
        publicCatalogPromise = Promise.all([
            getJson('/v1/models', '', signal),
            getJson('/frontier_models', '', signal),
            getJson('/uncensored_models', '', signal),
        ]).catch((err) => {
            publicCatalogPromise = null;
            throw err;
        });
    }
    return publicCatalogPromise;
}
void getPublicCatalog().catch(() => {});

async function signIn(key, signal) {
    const [balance, plan, [catalog, frontier, uncensored]] = await Promise.all([
        getJson('/get_user_balance', key, signal),
        getJson('/account_tier', key, signal),
        getPublicCatalog(signal).catch(() => getPublicCatalog(signal)),
    ]);
    signal?.throwIfAborted();
    models = catalog.data.map((entry) => ({
        ...entry,
        restriction: restrictionsFor(entry, plan, frontier.frontier_models, uncensored.uncensored_models),
    })).sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
    setAccount({ key, plan, balance: balance.balance });
    selectModel(models.find((entry) => entry.id === guestModel.id && !entry.restriction)
        || models.find((entry) => !entry.restriction && !entry.pricing?.prompt && !entry.pricing?.completion)
        || models.find((entry) => !entry.restriction)
        || guestModel);
    renderModels();
}

signInForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const key = apiKeyInput.value.trim();
    if (!key || signingIn) return;
    const controller = new AbortController();
    const { signal } = controller;
    signingIn = controller;
    apiKeyInput.value = '';
    const button = signInForm.querySelector('[type="submit"]');
    button.disabled = openSignup.disabled = true;
    signInStatus.textContent = 'Signing in…';
    try {
        await signIn(key, signal);
        accountDialog.close();
    } catch (error) {
        if (!signal.aborted) signInStatus.textContent = error.message;
    } finally {
        controller.abort();
        signingIn = null;
        button.disabled = openSignup.disabled = false;
    }
});

function showSignup(show) {
    signupForm.hidden = !show;
    signInForm.hidden = show || Boolean(account);
}

openSignup.addEventListener('click', () => {
    showSignup(true);
    acceptTerms.focus();
});
backToSignIn.addEventListener('click', () => showSignup(false));
newAccountCode.addEventListener('focus', () => newAccountCode.select());
signupForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (signupButton.disabled) return;
    signupButton.disabled = doneAccount.disabled = backToSignIn.disabled = true;
    signupStatus.textContent = newAccountKey ? 'Signing in…' : 'Creating account…';
    try {
        if (newAccountKey) {
            const { token } = await postJson('/generate_token', { account_key: newAccountKey });
            await signIn(token);
            accountDialog.close();
        } else {
            const code = await PrivateSessions.newCode();
            const { loginKey } = await PrivateSessions.keysOf(code);
            await postJson('/create_account', { accept_tos: true, account_key: loginKey, source: signupSource });
            newAccountKey = loginKey;
            newAccountCode.value = code;
            terms.hidden = backToSignIn.hidden = acceptTerms.disabled = true;
            saveCode.hidden = false;
            signupButton.textContent = 'I saved my code';
            newAccountCode.focus();
        }
        signupStatus.textContent = '';
    } catch (error) {
        signupStatus.textContent = error.message;
    } finally {
        signupButton.disabled = backToSignIn.disabled = false;
        doneAccount.disabled = Boolean(newAccountKey);
    }
});

accountDialog.addEventListener('cancel', (event) => {
    if (doneAccount.disabled) event.preventDefault();
});

accountButton.addEventListener('click', async () => {
    accountDialog.showModal();
    const current = account;
    if (!current) return;
    try {
        const balance = await getJson('/get_user_balance', current.key);
        if (account === current) {
            current.balance = balance.balance;
            accountButton.textContent = current.plan.plan_name + ' · ' + usd.format(current.balance);
        }
    } catch {
        // Leave the last known balance on screen if refreshing it fails.
    }
});
accountDialog.addEventListener('close', () => {
    signingIn?.abort();
    apiKeyInput.value = '';
    signInStatus.textContent = '';
    signupStatus.textContent = '';
    newAccountKey = newAccountCode.value = '';
    terms.hidden = backToSignIn.hidden = acceptTerms.disabled = doneAccount.disabled = false;
    saveCode.hidden = true;
    signupButton.textContent = 'Create account';
    signupForm.reset();
    showSignup(false);
});
document.querySelector('#sign-out').addEventListener('click', () => {
    setAccount(null);
    accountDialog.close();
});
document.querySelectorAll('[data-close]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog').close());
});

function renderModels() {
    const query = modelSearch.value.trim().toLowerCase();
    const matches = models
        .filter((entry) => ModelCatalogSearch.modelMatchesQuery(entry, query))
        .sort((a, b) => Number(Boolean(a.restriction)) - Number(Boolean(b.restriction))
            || ModelCatalogSearch.newestFirst(a, b));
    options.replaceChildren();
    for (const entry of matches) {
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = Boolean(entry.restriction);
        button.dataset.modelId = entry.id;
        if (entry.id === activeChat.model.id) button.setAttribute('aria-current', 'true');
        const title = document.createElement('span');
        title.className = 'model-name';
        title.textContent = modelLabel(entry);
        button.append(title);
        const providers = ModelCatalogSearch.modelProviders(entry);
        const providerLabel = ModelCatalogSearch.formatProvidersLabel(providers);
        const categories = Array.isArray(entry.categories) ? entry.categories : [];
        const badges = [];
        if (categories.includes('Zero retention')) badges.push('ZDR');
        if (categories.includes('TEE')) badges.push('TEE');
        if (providerLabel || badges.length > 0) {
            const meta = document.createElement('span');
            meta.className = 'model-provider';
            if (providerLabel) {
                meta.textContent = providerLabel;
                meta.title = providers.join(', ');
            }
            for (const text of badges) {
                const badge = document.createElement('span');
                badge.className = 'model-badge';
                badge.textContent = text;
                meta.append(badge);
            }
            button.append(meta);
        }
        const price = entry.pricing;
        const detailText = entry.restriction || (price
            ? `${usd.format(price.prompt * 1e6)} in / ${usd.format(price.completion * 1e6)} out per 1M tokens`
            : '');
        if (detailText) {
            const details = document.createElement('small');
            details.textContent = detailText;
            button.append(details);
        }
        button.addEventListener('click', () => {
            selectModel(entry);
            picker.close();
        });
        options.append(button);
    }
    if (!matches.length) options.textContent = 'No matching models.';
}

function showModelPicker() {
    if (modelSearch.value !== '' || options.childElementCount === 0) {
        modelSearch.value = '';
        renderModels();
    } else {
        for (const btn of options.children) {
            if (btn.dataset && btn.dataset.modelId === activeChat.model.id) btn.setAttribute('aria-current', 'true');
            else btn.removeAttribute('aria-current');
        }
    }
    picker.showModal();
    modelSearch.focus();
}
modelButton.addEventListener('click', showModelPicker);
modelSearch.addEventListener('input', renderModels);

function showMessage(chat, role, text = '') {
    const message = document.createElement('p');
    message.className = role;
    message.textContent = text;
    if (chat === activeChat) {
        conversation.append(message);
        conversation.scrollTop = conversation.scrollHeight;
    } else {
        chat.nodes.append(message);
    }
    return message;
}

function setChatStatus(chat, text) {
    chat.status = text;
    if (chat === activeChat) statusText.textContent = text;
}

clear.addEventListener('click', startNewChat);
chatsButton.addEventListener('click', openChatsDialog);
chatsNew.addEventListener('click', () => {
    chatsDialog.close();
    startNewChat();
});

function chatRequest(chat, request, signal) {
    const path = account ? '/v1/chat/completions' : '/anon/chat/completions';
    return apiFetch(path, {
        method: 'POST', key: account?.key, signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: chat.model.id, ...request }),
    });
}

function modelContextLength(chat) {
    return chat.model.context_length > 0 ? chat.model.context_length : COMPACT_DEFAULT_CONTEXT;
}

function apiHistory(chat, history) {
    if (!chat.compaction) return history;
    const rest = history.slice(chat.compaction.through);
    return compactionHead(chat.compaction, rest).concat(rest);
}

async function compactHistory(chat, signal) {
    if (chat.messages.length <= (chat.compaction?.through ?? 0)) return false;
    setChatStatus(chat, 'Summarizing earlier messages…');
    const context = modelContextLength(chat);
    const summary = await summarizeForCompaction(chat.model.id, apiHistory(chat, chat.messages), signal, (done, total) => {
        if (total > 1) setChatStatus(chat, `Summarizing earlier messages… (${done + 1} of ${total})`);
    }, {
        context,
        async request(_, prompt, signal) {
            const response = await chatRequest(chat, {
                stream: false, max_tokens: Math.min(COMPACT_SUMMARY_MAX_TOKENS, Math.floor(context / 4)),
                messages: [{ role: 'user', content: prompt }],
            }, signal);
            const body = await readJson(response);
            const text = body.choices?.[0]?.message?.content;
            if (typeof text !== 'string' || !text.trim()) throw new Error('The summary came back empty.');
            return text.trim();
        },
    });
    chat.compaction = { summary, through: chat.messages.length };
    return true;
}

async function streamReply(chat, history, output, signal) {
    const response = await chatRequest(chat, { stream: true, messages: history }, signal);
    if (!response.ok) await readJson(response);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            pending += decoder.decode(value, { stream: true });
            const lines = pending.split('\n');
            pending = lines.pop();
            for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (data === '[DONE]') return output.textContent;
                if (!data) continue;
                const chunk = JSON.parse(data);
                if (chunk.error) throw apiError(chunk, 'Could not get a reply. Try again.');
                const delta = chunk.choices?.[0]?.delta?.content;
                if (typeof delta !== 'string' || !delta) continue;
                const visible = chat === activeChat;
                const atBottom = visible && conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 40;
                output.append(delta);
                if (atBottom) conversation.scrollTop = conversation.scrollHeight;
            }
        }
        throw new Error('The reply was interrupted. Try again.');
    } finally {
        reader.cancel().catch(() => {});
    }
}

// Out of credit or plan: say so at once, with one tap to the page that fixes it. The page opens in
// the browser (the Mini App sends no cookies, so the payment form lives on the account page); the
// message stays in the composer.
function showRefusal(error) {
    const page = new URL(error.fix.url || '/account#voucherSection', location.origin);
    if (page.pathname !== '/account') return;
    document.querySelector('#topup-title').textContent = error.fix.action;
    topUpText.textContent = error.message;
    topUpGo.textContent = error.fix.action;
    topUpGo.href = location.origin + page.pathname + page.hash;
    if (!topUpDialog.open) topUpDialog.showModal();
}

async function runForChat(chat, action) {
    if (chat.running) return;
    const controller = new AbortController();
    chat.running = controller;
    updateControls();
    try {
        await action(controller.signal);
    } catch (error) {
        setChatStatus(chat, controller.signal.aborted ? 'Stopped.' : error.message);
        if (error.fix && account && !controller.signal.aborted) showRefusal(error);
    } finally {
        chat.running = null;
        updateControls();
    }
}

function compact() {
    const chat = activeChat;
    return runForChat(chat, async (signal) => {
        const changed = await compactHistory(chat, signal);
        setChatStatus(chat, changed ? 'Earlier messages summarized.' : 'No new messages to summarize.');
    });
}

promptInput.addEventListener('input', updateCommandMenu);
promptInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !commandMenu.hidden) {
        event.preventDefault();
        commandMenu.hidden = true;
    } else if (event.key === 'Enter' && !event.shiftKey
        && commandButtons.some((button) => button.value === promptInput.value.trim())) {
        event.preventDefault();
        form.requestSubmit();
    }
});
for (const button of commandButtons) {
    button.addEventListener('click', () => {
        promptInput.value = button.value;
        promptInput.focus();
        form.requestSubmit();
    });
}
stop.addEventListener('click', () => activeChat.running?.abort());

form.addEventListener('submit', (event) => {
    event.preventDefault();
    const chat = activeChat;
    const content = promptInput.value.trim();
    if (!content || chat.running) return;
    if (commandButtons.some((button) => button.value === content)) {
        promptInput.value = '';
        updateCommandMenu();
        switch (content) {
            case '/compact':
                compact();
                break;
            case '/chats':
                openChatsDialog();
                break;
            case '/new':
                startNewChat();
                break;
            case '/model':
                if (account) showModelPicker();
                else setChatStatus(chat, 'Sign in to select a model.');
                break;
        }
        return;
    }

    runForChat(chat, async (signal) => {
        const user = { role: 'user', content };
        if (chat.messages.length === 0) chat.title = content.length > 40 ? content.slice(0, 40) + '…' : content;
        const userMessage = showMessage(chat, 'user', content);
        const output = showMessage(chat, 'assistant');
        try {
            let summarized = false;
            const history = () => apiHistory(chat, [...chat.messages, user]);
            if (compactTokens(history()) >= modelContextLength(chat) * COMPACT_AT) summarized = await compactHistory(chat, signal);
            setChatStatus(chat, summarized ? 'Earlier messages summarized. Thinking…' : 'Thinking…');
            let reply;
            try {
                reply = await streamReply(chat, history(), output, signal);
            } catch (error) {
                if (summarized || output.textContent || signal.aborted
                    || !(error.status === 413 || /context.{0,40}(length|limit|window|size|exceed)|prompt is too long/i.test(error.message))
                    || !(await compactHistory(chat, signal))) throw error;
                summarized = true;
                setChatStatus(chat, 'Earlier messages summarized. Thinking…');
                reply = await streamReply(chat, history(), output, signal);
            }
            if (!reply.trim()) throw new Error('The model returned an empty reply. Try again.');
            chat.messages.push(user, { role: 'assistant', content: reply });
            chat.draft = '';
            if (chat === activeChat) promptInput.value = '';
            setChatStatus(chat, summarized ? 'Earlier messages summarized.' : '');
        } catch (error) {
            if (signal.aborted && output.textContent.trim()) {
                chat.messages.push(user, { role: 'assistant', content: output.textContent });
                chat.draft = '';
                if (chat === activeChat) promptInput.value = '';
            } else {
                userMessage.remove();
                output.remove();
                chat.draft = content;
                if (chat === activeChat && !promptInput.value) promptInput.value = content;
            }
            throw error;
        }
    });
});
