// chat-stream.js — Core cloud chat pipeline: the `messages` history array,
// the web-search toggle + indicator, and getGPTResult which either delegates
// to the local WASM path or runs the cloud SSE stream. Handles abort,
// incremental SSE parsing, `delta.content` / `delta.reasoning` /
// `delta.reasoning_details` / `delta.web_search` merging, and buffered-tail
// chunk recovery.

// Assistant entries keep the clean answer in `content`, the rendered markdown
// (with <think> and web-search chips) in `display`, and the provider's
// structured `reasoning_details` so it can be replayed on the next turn.
let messages = [];

// Compaction (see runCodeTurn): `summary` stands in for every message before index `through`,
// in what's sent only. Nothing leaves the screen. Stored with the conversation.
let conversationCompaction = null;
// Answers already re-sent after compacting for a "context too long" refusal (once each).
const compactRetried = new Set();

// A streamed answer that sends nothing for this long is dead: the server sends a keepalive every
// 15 s while the model is quiet (and gives up on a silent model itself). A connection that died
// without closing (sleep, a network change) used to leave the read waiting for good, until a reload.
const STREAM_STALL_MS = 60 * 1000;
function readOrStall(reader) {
    let timer;
    const stalled = new Promise((_, reject) => {
        // Rejected before the cancel: cancelling ends the pending read as if the answer were done.
        timer = setTimeout(() => {
            reject(new TypeError('No answer came for a minute. Try again.'));
            reader.cancel().catch(() => {});
        }, STREAM_STALL_MS);
    });
    return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(timer));
}

// What opens the history after a compaction. A user message always follows the acknowledgement,
// because strict providers refuse two assistant messages in a row.
function compactionHead(compaction, rest) {
    const head = [
        { role: 'user', content: 'Summary of the conversation so far:\n\n' + compaction.summary },
        { role: 'assistant', content: 'Understood. Continuing.' },
    ];
    if (!rest.length || rest[0].role !== 'user') head.push({ role: 'user', content: 'Continue.' });
    return head;
}

// Accumulate streamed `reasoning_details` fragments. Fragments sharing an
// `index` (or, without one, consecutive fragments of the same type) are parts
// of one block: text is concatenated and late fields like `signature` filled in.
function mergeReasoningDetails(accumulated, incoming) {
    if (!Array.isArray(incoming)) return accumulated;
    for (const item of incoming) {
        if (!item || typeof item !== 'object') continue;
        const last = accumulated[accumulated.length - 1];
        const target = Number.isInteger(item.index)
            ? accumulated.find(d => d.index === item.index)
            : (last && last.index === undefined && last.type === item.type ? last : null);
        if (!target) {
            accumulated.push(Object.assign({}, item));
            continue;
        }
        for (const [key, value] of Object.entries(item)) {
            if (value === null || value === undefined) continue;
            if (['text', 'summary', 'data'].includes(key) && typeof value === 'string') {
                target[key] = (target[key] || '') + value;
            } else {
                target[key] = value;
            }
        }
    }
    return accumulated;
}

// Build the wire-format history for `model`. Only role/content go out, plus
// reasoning_details on assistant turns produced by the same model (signed or
// encrypted reasoning is not portable across providers). Inline <think> blocks
// and web-search chip tokens are display-only and stripped from content.
// A Code Mode reply carries its tool turns in `trace`: replayed as-is when the request
// offers tools, otherwise flattened into its stored markdown (code, output, answer).
function toApiMessages(history, model, opts) {
    const withTools = Boolean(opts && opts.tools);
    const compaction = conversationCompaction && conversationCompaction.through <= history.length ? conversationCompaction : null;
    const rest = compaction ? history.slice(compaction.through) : history;
    return (compaction ? compactionHead(compaction, rest) : []).concat(rest.flatMap(msg => {
        if (msg.role === 'assistant' && Array.isArray(msg.trace) && msg.trace.length > 0) {
            if (!withTools) return [{ role: 'assistant', content: msg.display || msg.content || '' }];
            const replay = traceForApi(msg.trace, msg.model === model);
            // A reply that stopped short may have no final text.
            return msg.content ? replay.concat([{ role: 'assistant', content: msg.content }]) : replay;
        }
        // A reply stopped before anything happened has nothing to say.
        if (msg.role === 'assistant' && msg.interrupted && !msg.content) return [];
        let content = msg.content;
        if (msg.role === 'user' && msg.files) content = contentWithFiles(content, msg.files);
        if (msg.role === 'assistant' && typeof content === 'string') {
            content = content
                .replace(THINK_BLOCK_REGEX, '')
                .replace(WEB_SEARCH_TOKEN_REGEX, '')
                .trim();
        }
        const apiMessage = { role: msg.role, content: content };
        if (msg.role === 'assistant' && msg.model === model && Array.isArray(msg.reasoning_details) && msg.reasoning_details.length > 0) {
            apiMessage.reasoning_details = msg.reasoning_details;
        }
        return [apiMessage];
    }));
}

// Reads a streamed answer into `responseElement` and adds it to the history. Used for a new
// answer and for one picked up again after the page closed (chat-reply.js). `partial` follows
// what has arrived, for a stop part-way. Throws as the stream fails.
async function readChatReply(response, { responseElement, uniqueId, prompt, model, partial }) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let done = false;
    let sawDone = false;  // the server said the answer is complete ([DONE] or an error event)
    let firstOutputReceived = false;

    let assistantContent = '';
    let assistantReasoning = '';
    let overflowMessage = null;
    let reasoningDetails = [];
    let assistantResponse = '';
    const webSearches = [];
    let finishReason = '';
    let suggestion = null;  // an uncensored model to offer after repeated refusals
    let buffer = '';  // Buffer for incomplete lines across chunks

    const mergeWebSearchDelta = (ws) => {
        if (!ws || typeof ws !== 'object') return;
        const query = typeof ws.query === 'string' ? ws.query : '';
        if (!query) return;
        const entry = {
            query,
            status: typeof ws.status === 'string' ? ws.status : 'done',
            results: typeof ws.results === 'string' ? ws.results : undefined,
            error: typeof ws.error === 'string' ? ws.error : undefined
        };
        const existing = webSearches.findIndex(e => e.query === query);
        if (existing >= 0) {
            webSearches[existing] = Object.assign({}, webSearches[existing], entry);
        } else {
            webSearches.push(entry);
        }
    };

    let pendingThinkComplete = false;
    let rafId = null;
    const renderNow = (thinkingComplete, streaming) => {
        try {
            assistantResponse = buildAssistantResponseMarkdown(
                assistantContent,
                assistantReasoning,
                thinkingComplete,
                webSearches
            );
            rawContentStore[uniqueId] = assistantResponse;
            partial.content = assistantContent;
            partial.display = assistantResponse;
            renderMarkdownIntoElement(responseElement, assistantResponse, { streaming: Boolean(streaming) });
        } catch (err) {
            console.warn('updateAssistantRender failed; falling back to plain text', err);
            const raw = String(assistantContent || '');
            rawContentStore[uniqueId] = raw;
            responseElement.textContent = raw;
        }
    };
    const cancelPendingRender = () => {
        if (rafId !== null) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
            clearTimeout(rafId);
            rafId = null;
        }
    };
    const scheduleAssistantRender = (thinkingComplete) => {
        pendingThinkComplete = Boolean(thinkingComplete);
        if (rafId !== null) return;
        const tick = () => {
            rafId = null;
            renderNow(pendingThinkComplete, true);
        };
        if (typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
            rafId = requestAnimationFrame(tick);
        } else {
            rafId = setTimeout(tick, 32);
        }
    };
    const flushAssistantRender = (thinkingComplete) => {
        cancelPendingRender();
        renderNow(thinkingComplete !== undefined ? thinkingComplete : pendingThinkComplete, false);
    };

    while (!done) {
        const result = await readOrStall(reader);
        const value = result.value;
        const readerDone = result.done;
        if (value) {
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            // Keep the last element in buffer (may be incomplete)
            buffer = lines.pop() || '';
            for (const line of lines) {
                if (line.startsWith('data:')) {
                    const data = line.substring(5).trim();
                    if (data === '[DONE]') {
                        done = true;
                        sawDone = true;
                        break;
                    }
                    try {
                        const parsed = JSON.parse(data);
                        // Check for error response
                        if (parsed.error) {
                            const message = parsed.error.message || 'Unknown error';
                            // Refused as too long: thrown after the stream, where it compacts
                            // and sends again (this try swallows parse errors).
                            if (typeof contextTooLong === 'function' && contextTooLong(message) && !compactRetried.has(uniqueId)) {
                                cancelPendingRender();
                                overflowMessage = message;
                                done = true;
                                break;
                            }
                            cancelPendingRender();
                            clearInterval(loadInterval);
                            setErrorForResponse(responseElement, message, prompt, uniqueId);
                            done = true;
                            sawDone = true;  // it ended, with its error shown
                            break;
                        }
                        // The closing chunk says what the answer cost (asked for below).
                        const cost = Number(parsed.usage && parsed.usage.cost);
                        if (cost > 0 && window.PrivateSessions) PrivateSessions.noteCost(cost).catch(() => {});
                        const delta = parsed.choices && parsed.choices[0] && parsed.choices[0].delta;
                        if (parsed.choices && parsed.choices[0] && parsed.choices[0].finish_reason) finishReason = parsed.choices[0].finish_reason;
                        if (delta && delta.suggest_model && typeof delta.suggest_model === 'object') suggestion = delta.suggest_model;
                        const content = delta && typeof delta.content === 'string' ? delta.content : '';
                        const reasoning = streamedReasoning(delta);
                        if (delta) reasoningDetails = mergeReasoningDetails(reasoningDetails, delta.reasoning_details);
                        const webSearch = delta && delta.web_search && typeof delta.web_search === 'object' ? delta.web_search : null;
                        if (webSearch) {
                            mergeWebSearchDelta(webSearch);
                        }
                        if (content || reasoning || webSearch) {
                            if (!firstOutputReceived) {
                                firstOutputReceived = true;
                                clearInterval(loadInterval);
                                responseElement.textContent = '';
                                responseElement.style.color = '';  // Reset color from loader
                            }
                            assistantContent = mergeStreamingText(assistantContent, content);
                            assistantReasoning = mergeStreamingText(assistantReasoning, reasoning);
                            scheduleAssistantRender(assistantContent.length > 0);
                        }
                    } catch (parseError) {
                        // Ignore parse errors for incomplete chunks
                    }
                }
            }
        }
        if (!done) done = readerDone;
    }
    // Process any remaining buffered data
    if (buffer.startsWith('data:')) {
        const data = buffer.substring(5).trim();
        if (data === '[DONE]') sawDone = true;
        if (data && data !== '[DONE]') {
            try {
                const parsed = JSON.parse(data);
                const delta = parsed.choices && parsed.choices[0] && parsed.choices[0].delta;
                if (parsed.choices && parsed.choices[0] && parsed.choices[0].finish_reason) finishReason = parsed.choices[0].finish_reason;
                if (delta && delta.suggest_model && typeof delta.suggest_model === 'object') suggestion = delta.suggest_model;
                const content = delta && typeof delta.content === 'string' ? delta.content : '';
                const reasoning = streamedReasoning(delta);
                if (delta) reasoningDetails = mergeReasoningDetails(reasoningDetails, delta.reasoning_details);
                const webSearch = delta && delta.web_search && typeof delta.web_search === 'object' ? delta.web_search : null;
                if (webSearch) {
                    mergeWebSearchDelta(webSearch);
                }
                if (content || reasoning || webSearch) {
                    if (!firstOutputReceived) {
                        firstOutputReceived = true;
                        clearInterval(loadInterval);
                        responseElement.textContent = '';
                        responseElement.style.color = '';
                    }
                    assistantContent = mergeStreamingText(assistantContent, content);
                    assistantReasoning = mergeStreamingText(assistantReasoning, reasoning);
                    scheduleAssistantRender(assistantContent.length > 0);
                }
            } catch (e) { /* ignore */ }
        }
    }

    if (overflowMessage) {
        cancelPendingRender();
        throw new Error(overflowMessage);
    }
    // The connection closed before anything came and without [DONE]: say so, with Retry, rather
    // than leave the "..." as if that were the answer.
    if (!sawDone && !assistantContent && !assistantReasoning) {
        cancelPendingRender();
        throw new Error('The connection dropped before an answer came. Try again.');
    }

    // Close a still-open thinking block if stream ended before content appeared.
    flushAssistantRender(assistantContent.length > 0 || Boolean(assistantReasoning));
    // The model's own filter stopped it before it said anything: say so, not a blank reply.
    const refused = finishReason === 'content_filter' || finishReason === 'refusal';
    if (refused && !assistantContent.trim()) {
        clearInterval(loadInterval);
        assistantContent = '*The model declined to answer this.*';
        flushAssistantRender(true);
    }
    if (finishReason === 'length' && response.headers.get('x-session-rest')) {
        assistantContent += (assistantContent ? '\n\n' : '') + BALANCE_ENDED;
        flushAssistantRender(true);
    }
    if (refused && suggestion && typeof showRefusalSuggestion === 'function') {
        showRefusalSuggestion(responseElement, suggestion, prompt);
    }

    // Add the assistant's response to the messages list (with model label for history)
    const cloudModelLabel = model.includes('/') ? model.split('/').pop() : model;
    // A reasoning-only (truncated) reply still needs non-empty content on replay.
    const assistantMessage = {
        role: "assistant",
        content: assistantContent || assistantReasoning.trim(),
        display: assistantResponse,
        model: model,
        modelLabel: cloudModelLabel
    };
    if (reasoningDetails.length > 0) {
        assistantMessage.reasoning_details = reasoningDetails;
    }
    // Kept so a reopened chat still shows its searches (the markdown only points at them).
    if (webSearches.length > 0) {
        assistantMessage.searches = webSearches.map(({ query, status, results, error }) => ({ query, status, results, error }));
    }
    messages.push(assistantMessage);
    if (typeof attachHtmlPreviews === 'function') attachHtmlPreviews(responseElement);
    if (response.capture && typeof verifyReplyInBackground === 'function') {
        verifyReplyInBackground(assistantMessage, responseElement, [response.capture]);
    }
}

const BALANCE_ENDED = '*This reply was cut short because your balance ran out. Add funds to keep chatting.*';

// Reasoning text in a stream delta: `reasoning`, or `reasoning_content` as some hosts (and a
// verified TEE reply, passed through as the enclave sent it) name it.
function streamedReasoning(delta) {
    if (!delta) return '';
    if (typeof delta.reasoning === 'string' && delta.reasoning) return delta.reasoning;
    return typeof delta.reasoning_content === 'string' ? delta.reasoning_content : '';
}

// The answer that was running when the page closed, from its first word (chat-reply.js).
async function resumeChatReply(pending) {
    const last = messages[messages.length - 1];
    const promptPart = last && Array.isArray(last.content) ? last.content.find((p) => p.type === 'text') : null;
    const prompt = promptPart ? promptPart.text : (typeof last.content === 'string' ? last.content : '');
    const model = pending.model;
    const uniqueId = addResponse(false, null, null, model.includes('/') ? model.split('/').pop() : model);
    const responseElement = document.getElementById(uniqueId);
    loader(responseElement);
    isGeneratingResponse = true;
    submitButton.classList.add('loading');
    currentAbortController = new AbortController();
    updateActionButton(true);
    if (typeof chatFollow !== 'undefined') chatFollow.start();
    const partial = { content: '', display: '' };
    try {
        const response = await followReply(pending, currentAbortController.signal);
        if (!response.ok) {
            clearPendingReply(pending.convId, pending.replyId);
            clearInterval(loadInterval);
            setErrorForResponse(responseElement, REPLY_EXPIRED_TEXT, prompt, uniqueId);
            return;
        }
        await readChatReply(response, { responseElement, uniqueId, prompt, model, partial });
        saveCurrentConversation();
    } catch (err) {
        clearInterval(loadInterval);
        if (err.name === 'AbortError') {
            if (partial.content.trim()) {
                const stopped = '\n\n*(stopped)*';
                messages.push({ role: 'assistant', content: partial.content + stopped, display: partial.display + stopped, model, modelLabel: model.split('/').pop() });
                saveCurrentConversation();
            } else {
                responseElement.textContent = 'Stopped';
                responseElement.style.color = '#888';
            }
        } else {
            setErrorForResponse(responseElement, err.message, prompt, uniqueId);
        }
    } finally {
        isGeneratingResponse = false;
        clearInterval(loadInterval);
        submitButton.classList.remove('loading');
        currentAbortController = null;
        updateActionButton(false);
    }
}

async function getGPTResult(_promptToRetry, _uniqueIdToRetry) {
    // Encrypted sends to models that take encrypted requests only (chat-tee.js).
    if (typeof encryptedActive === 'function' && encryptedActive()) pickEncryptedModel();
    const prompt = _promptToRetry || promptInput.textContent;
    const model = modelSelect.value;

    const hasDocs = typeof attachedDocs !== 'undefined' && (attachedDocs.length > 0 || docsReading.length > 0);
    if (isGeneratingResponse || (!prompt && !hasDocs)) {
        return;
    }
    // Images attached for a model that can't read them: not sent; the notice says why.
    if (!_uniqueIdToRetry && typeof imagesBlockedForModel === 'function' && imagesBlockedForModel()) {
        return;
    }
    submitButton.classList.add("loading");
    // Files still being read go with this message.
    if (hasDocs && docsReading.length > 0) {
        isGeneratingResponse = true;
        await docsReadingDone;
    }
    const docs = typeof attachedDocs !== 'undefined' ? attachedDocs.slice() : [];
    promptInput.textContent = '';
    // A new message goes on from an answer that stopped short; its Continue is done with.
    document.querySelectorAll('.code-turn-continue').forEach((b) => b.remove());
    // Retrying after an error: the message that failed is already in the history.
    if (_uniqueIdToRetry && messages.length && messages[messages.length - 1].role === 'user') {
        messages.pop();
    }

    let userMessageId = null;
    let userBubble = null;
    if (!_uniqueIdToRetry) {
        userMessageId = addResponse(true, prompt, base64Images, undefined, docs);
        userBubble = document.getElementById(userMessageId)?.closest('.message') || null;
    }

    const uniqueId = _uniqueIdToRetry || addResponse(false);

    // Follow the answer from the bottom as it streams (chat-follow.js).
    if (typeof chatFollow !== 'undefined') chatFollow.start();
    else if (userBubble) userBubble.scrollIntoView({ block: 'start', behavior: 'smooth' });
    const responseElement = document.getElementById(uniqueId);
    loader(responseElement);
    isGeneratingResponse = true;

    const messageContent = [{ type: "text", text: prompt }];

    if (base64Images && base64Images.length > 0) {
        base64Images.forEach(imgData => {
            messageContent.push({
                type: "image_url",
                image_url: {
                    url: imgData
                }
            });
        });
    }

    const userMessage = { role: "user", content: messageContent };
    if (docs.length > 0) userMessage.files = docs;
    messages.push(userMessage);
    if (userBubble) {
        userBubble.dataset.msgIdx = String(messages.length - 1);
    }
    // On disk now, so an answer still running when the page closes has a chat to come back to.
    if (!_uniqueIdToRetry && typeof saveCurrentConversation === 'function') saveCurrentConversation();

    // Create abort controller for this request
    currentAbortController = new AbortController();
    updateActionButton(true);

    // Check if using local model
    if (typeof isLocalMode !== 'undefined' && isLocalMode && typeof activeLocalModel !== 'undefined' && activeLocalModel && isModelLoaded(activeLocalModel)) {
        try {
            // Warn about images not being supported in local mode
            if (base64Images && base64Images.length > 0) {
                clearInterval(loadInterval);
                const note = document.createElement('p');
                note.style.color = '#fc885a';
                note.style.marginBottom = '12px';
                note.textContent = 'Note: Local models do not support image input. Processing text only.';
                responseElement.replaceChildren(note);
            }

            clearInterval(loadInterval);
            responseElement.textContent = '';
            responseElement.style.color = '';

            const assistantResponse = await runLocalChatCompletion(withSystemPrompt(toApiMessages(messages, activeLocalModel)), uniqueId, responseElement);

            // Add the assistant's response to the messages list (with model label for history)
            const localModelLabel = getLocalModelDisplayName(activeLocalModel) + ' (Local)';
            messages.push({ role: "assistant", content: assistantResponse, modelLabel: localModelLabel });

            // Clear image previews after successful send
            clearAttachments();
        } catch (err) {
            if (err.name === 'AbortError') {
                clearInterval(loadInterval);
                if (!responseElement.textContent || responseElement.textContent === '.' || responseElement.textContent === '..' || responseElement.textContent === '...') {
                    responseElement.textContent = 'Stopped';
                    responseElement.style.color = '#888';
                }
            } else {
                // Keep the runs shown so far; the error goes under them.
                const errorBox = document.createElement('div');
                errorBox.className = 'code-turn-error';
                responseElement.appendChild(errorBox);
                setErrorForResponse(errorBox, err.message, prompt, uniqueId);
            }
        } finally {
            isGeneratingResponse = false;
            clearInterval(loadInterval);
            submitButton.classList.remove("loading");
            currentAbortController = null;
            updateActionButton(false);
        }
        return;
    }

    // Code Mode: an agent loop that runs the model's code in the browser sandbox
    if (typeof codeModeActive === 'function' && codeModeActive()) {
        try {
            await runCodeTurn({ model, uniqueId, responseElement, prompt });
            clearAttachments();
        } catch (err) {
            clearInterval(loadInterval);
            if (err.name === 'AbortError') {
                const stopped = document.createElement('p');
                stopped.className = 'code-turn-stopped';
                stopped.textContent = 'Stopped';
                responseElement.appendChild(stopped);
            } else {
                setErrorForResponse(responseElement, err.message, prompt, uniqueId);
            }
        } finally {
            isGeneratingResponse = false;
            clearInterval(loadInterval);
            submitButton.classList.remove("loading");
            currentAbortController = null;
            updateActionButton(false);
        }
        return;
    }

    // A long chat: summarize the earlier messages first so the request fits the model's
    // context (chat-compact.js). The latest message always goes as it is.
    if (typeof compactIfNeeded === 'function') {
        try {
            await compactIfNeeded(model, responseElement, currentAbortController.signal, false);
        } catch (err) {
            clearInterval(loadInterval);
            if (err.name === 'AbortError') {
                responseElement.textContent = 'Stopped';
                responseElement.style.color = '#888';
            } else {
                setErrorForResponse(responseElement, 'Couldn’t summarize the earlier messages to fit the model’s context: ' + err.message, prompt, uniqueId);
            }
            isGeneratingResponse = false;
            submitButton.classList.remove("loading");
            currentAbortController = null;
            updateActionButton(false);
            return;
        }
    }

    // Cloud API path
    const requestBody = Object.assign({
        messages: withSystemPrompt(toApiMessages(messages, model)),
        model: model,
        stream: true,
        // What the answer cost, for the balance shown while its session is open (private-sessions.js).
        ...(window.PrivateSessions && PrivateSessions.on() ? { stream_options: { include_usage: true } } : {}),
        web_search: !(typeof toolsSwitchedOff === 'function' && toolsSwitchedOff())
    }, samplingParams());

    // Determine which endpoint to use based on auth state
    const config = getConfig();
    const loggedIn = typeof isLoggedIn !== 'undefined' ? isLoggedIn : false;
    const endpoint = config.api.baseUrl + (loggedIn ? config.api.chatEndpoint : config.api.anonChatEndpoint);

    // Build headers - include CSRF token for authenticated /web/ requests
    const headers = { 'Content-Type': 'application/json' };
    if (loggedIn) {
        const token = await getCSRFToken();
        if (token) {
            headers['X-CSRF-Token'] = token;
        }
    }

    // What has arrived so far, so a stopped answer (the Stop button, or switching chats) is kept
    // in the chat's history and not only on screen.
    const partial = { content: '', display: '' };

    try {
        // Signed in, the answer is finished on the server even if this page closes (chat-reply.js).
        const response = await sendChatStream(endpoint, {
            method: 'POST',
            headers: headers,
            credentials: 'same-origin',
            signal: currentAbortController.signal
        }, requestBody, 'chat', { kind: 'chat', encrypted: typeof encryptedActive === 'function' && encryptedActive() });

        const lowHdr = response.headers && typeof response.headers.get === 'function'
            ? response.headers.get('X-Obscurify-Balance-Low')
            : null;
        if (lowHdr !== null) updateLowBalanceBanner(lowHdr);

        if (!response.ok) {
            // Only a 401 means the sign-in is gone. A 403 is a refusal (a model not on the plan,
            // a stale CSRF token): say why and stay signed in.
            if (loggedIn && response.status === 401) {
                handleSessionExpiryRedirect();
                return;
            }
            if (response.status === 403) forgetCSRFToken();

            let errorMessage = 'Request failed';
            try {
                const errorText = await response.json();
                errorMessage = errorText && typeof errorText === 'object'
                    ? (errorText.error || errorText.detail || JSON.stringify(errorText))
                    : JSON.stringify(errorText);
            } catch (_err) {
                errorMessage = 'Request failed (' + response.status + ')';
            }
            setErrorForResponse(responseElement, errorMessage, prompt, uniqueId);

            if (base64Images && base64Images.length > 0) {
                const note = document.createElement('p');
                note.textContent = 'Error. Ensure you are using a vision capable model if you are inputting an image.';
                responseElement.appendChild(note);
            }
            return;
        }

        await readChatReply(response, { responseElement, uniqueId, prompt, model, partial });

        // Clear image previews after successful send
        clearAttachments();
    } catch (err) {
        // The model refused the history as too long: compact (all of it, now) and send the same
        // message again, once.
        if (err.name !== 'AbortError' && typeof contextTooLong === 'function' && contextTooLong(err.message)
            && typeof compactIfNeeded === 'function' && !compactRetried.has(uniqueId)) {
            compactRetried.add(uniqueId);
            try {
                await compactIfNeeded(model, responseElement, currentAbortController && currentAbortController.signal, true);
                setTimeout(() => getGPTResult(prompt, uniqueId), 0);
                return;
            } catch (compactErr) {
                if (compactErr.name !== 'AbortError') err = new Error('Couldn’t summarize the earlier messages to fit the model’s context: ' + compactErr.message);
            }
        }
        // Handle abort separately - don't show as error
        if (err.name === 'AbortError') {
            clearInterval(loadInterval);
            if (partial.content.trim()) {
                const stopped = '\n\n*(stopped)*';
                messages.push({
                    role: 'assistant',
                    content: partial.content + stopped,
                    display: partial.display + stopped,
                    model: model,
                    modelLabel: model.includes('/') ? model.split('/').pop() : model,
                });
                rawContentStore[uniqueId] = partial.display + stopped;
            }
            // If we got some content, keep it; otherwise show "Stopped"
            if (!responseElement.textContent || responseElement.textContent === '.' || responseElement.textContent === '..' || responseElement.textContent === '...') {
                responseElement.textContent = 'Stopped';
                responseElement.style.color = '#888';
            }
        } else {
            setErrorForResponse(responseElement, err.message, prompt, uniqueId);
        }
    } finally {
        isGeneratingResponse = false;
        clearInterval(loadInterval);
        submitButton.classList.remove("loading");
        currentAbortController = null;
        updateActionButton(false);
    }
}

globalThis.updateLowBalanceBanner = function updateLowBalanceBanner(spendableUsd) {
    const doc = typeof document !== 'undefined' ? document : null;
    const banner = doc && doc.getElementById('low-balance-banner');
    const textEl = doc && doc.getElementById('low-balance-text');
    if (!banner || !textEl) return;
    const KEY = 'obscurify_low_balance_dismissed';
    if (spendableUsd === null || spendableUsd === undefined || spendableUsd === '') {
        try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(KEY); } catch (_) {}
        banner.hidden = true;
        return;
    }
    const amount = Number(spendableUsd);
    if (!Number.isFinite(amount)) return;
    if (amount <= 0) {
        try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(KEY); } catch (_) {}
        textEl.textContent = 'Account balance is $0.00. Add credit to keep chatting.';
        banner.hidden = false;
        return;
    }
    let dismissed = false;
    try { dismissed = typeof sessionStorage !== 'undefined' && sessionStorage.getItem(KEY) === '1'; } catch (_) {}
    textEl.textContent = `Low balance: $${amount.toFixed(2)} left.`;
    banner.hidden = dismissed;
};

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => {
        const dismiss = document.getElementById('low-balance-dismiss');
        const banner = document.getElementById('low-balance-banner');
        if (dismiss && banner) {
            dismiss.addEventListener('click', () => {
                try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('obscurify_low_balance_dismissed', '1'); } catch (_) {}
                banner.hidden = true;
            });
        }
        const loggedIn = typeof isLoggedIn !== 'undefined' ? isLoggedIn : false;
        if (loggedIn && !document.getElementById('usage-meter') && typeof fetch === 'function') {
            fetch('/get_user_balance')
                .then((r) => (r.ok ? r.json() : null))
                .then((b) => { if (b) updateLowBalanceBanner(b.low_balance ? b.spendable_balance : null); })
                .catch(() => {});
        }
    });
}
