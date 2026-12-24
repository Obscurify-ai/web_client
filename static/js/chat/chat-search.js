// chat-search.js — Hybrid keyword (BM25, word prefixes, title weight, recency) + local
// semantic (BAAI/bge-small-en-v1.5 in a Web Worker, cached on-origin) conversation search,
// plus automatic thread titles written by the conversation's own model on the first reply
// and updated after every compaction.

const ChatSearch = (function () {
    'use strict';

    const MODEL_CACHE = 'obscurify-search-model-v1';
    const MODEL_URL = '/static/vendor/search-model/bge-small-en-v1.5-q8-r1.bin';
    const VECTORS_META_KEY = 'search:vectors';
    const K1 = 1.2, B = 0.75, REC_KW = 2, REC_HALF = 3;
    const STOP = new Set('a an and are as at be but by do does for from had has have how i if in into is it its me my of on or our so that the their them then there these they this to was we were what when where which who why will with you your about can did not no yes just'.split(' '));
    const THINK_RE = /<think>[\s\S]*?(?:<\/think>|$)/gi;
    const WS_TOKEN_RE = /\[\[WEB_SEARCH_\d+\]\]/g;

    let worker = null;
    let modelLoading = false;
    let modelReady = false;
    let reqSeq = 0;
    let activeQuery = '';
    let activeRecent = false;
    let latestKey = '';
    let latestHits = null;
    let onUpdate = null;
    let syncTimer = null;
    const convDocCache = typeof WeakMap === 'function' ? new WeakMap() : null;

    function tokenize(s) {
        return String(s || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    }

    function countPrefix(lower, term) {
        if (!term) return 0;
        let n = 0;
        for (let i = lower.indexOf(term); i !== -1; i = lower.indexOf(term, i + term.length)) {
            if (i === 0 || !/[\p{L}\p{N}]/u.test(lower[i - 1])) n++;
        }
        return n;
    }

    function cleanMsgText(m) {
        let text = '';
        if (typeof m.content === 'string') text = m.content;
        else if (Array.isArray(m.content)) {
            text = m.content.filter((p) => p && p.type === 'text').map((p) => p.text || '').join('\n');
        } else if (typeof m.display === 'string') {
            text = m.display;
        }
        text = text.replace(THINK_RE, '').replace(WS_TOKEN_RE, '').trim();
        if (m.role === 'user' && Array.isArray(m.files) && m.files.length) {
            const names = m.files.map((f) => f && f.name).filter(Boolean).join(' ');
            if (names) text = text ? text + '\n' + names : names;
        }
        return text;
    }

    function convVer(c) {
        const raw = c.messages || [];
        const last = raw.length ? raw[raw.length - 1] : null;
        const lastLen = last && typeof last.content === 'string' ? last.content.length : (last && last.display ? last.display.length : 0);
        return `${c.updatedAt || c.createdAt || 0}:${c.title || ''}:${raw.length}:${lastLen}`;
    }

    function toDocs(conversations, includeLower) {
        const docs = [];
        for (const c of conversations || []) {
            if (!c || !c.id) continue;
            const ver = convVer(c);
            let cached = convDocCache && convDocCache.get(c);
            if (!cached || cached.ver !== ver) {
                const msgs = [];
                const raw = c.messages || [];
                for (let i = 0; i < raw.length; i++) {
                    const m = raw[i];
                    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
                    const text = cleanMsgText(m);
                    if (!text) continue;
                    msgs.push({
                        idx: i,
                        you: m.role === 'user',
                        text,
                        textLower: text.toLowerCase(),
                        at: Number(m.at || c.updatedAt || c.createdAt || 0),
                    });
                }
                const title = c.title || '';
                cached = {
                    ver,
                    workerDoc: {
                        id: c.id,
                        title,
                        updated: Number(c.updatedAt || c.createdAt || 0),
                        messages: msgs.map(({ idx, you, text, at }) => ({ idx, you, text, at })),
                    },
                    rankDoc: {
                        id: c.id,
                        title,
                        titleLower: title.toLowerCase(),
                        updated: Number(c.updatedAt || c.createdAt || 0),
                        messages: msgs,
                    },
                };
                if (convDocCache) convDocCache.set(c, cached);
            }
            docs.push(includeLower ? cached.rankDoc : cached.workerDoc);
        }
        return docs;
    }

    // Synchronous BM25 + word-prefix ranking so typing answers immediately before the worker
    // or embedding model finishes, and so Node tests run without Web Workers.
    function keywordRank(q, conversations, recent) {
        q = String(q || '').trim();
        if (!q) return [];
        const docs = toDocs(conversations, true);
        if (!docs.length) return [];
        const uniq = [...new Set(tokenize(q))];
        const content = uniq.filter((t) => !STOP.has(t));
        const ts = content.length ? content : uniq;
        if (!ts.length) return [];

        const now = Date.now();
        const fresh = (t) => (t > 0 ? Math.pow(0.5, Math.max(0, now - t) / 86400000 / REC_HALF) : 0);

        let totalMsgs = 0, totalLen = 0;
        const df = new Map(ts.map((t) => [t, 0]));
        const per = [];

        for (const d of docs) {
            const hits = [];
            for (const m of d.messages) {
                const l = m.textLower !== undefined ? m.textLower : m.text.toLowerCase();
                totalMsgs++;
                totalLen += l.length;
                let any = false;
                const tf = ts.map((t) => {
                    if (!l.includes(t)) return 0;
                    const c = countPrefix(l, t);
                    if (c) any = true;
                    return c;
                });
                if (any) {
                    hits.push([m, l, tf]);
                    tf.forEach((c, i) => { if (c) df.set(ts[i], df.get(ts[i]) + 1); });
                }
            }
            const tl = d.titleLower !== undefined ? d.titleLower : d.title.toLowerCase();
            const ttf = ts.map((t) => countPrefix(tl, t));
            if (hits.length || ttf.some(Boolean)) per.push([d, hits, ttf]);
        }

        const avg = totalLen / Math.max(totalMsgs, 1);
        const idf = ts.map((t) => Math.log(1 + (totalMsgs - df.get(t) + 0.5) / (df.get(t) + 0.5)));
        const bm = (tf, len) => tf.reduce((s, c, i) => s + (c ? (idf[i] * c * (K1 + 1)) / (c + K1 * (1 - B + (B * len) / Math.max(avg, 1))) : 0), 0);

        let out = [];
        for (const [d, hits, ttf] of per) {
            let best = null, bestLower = '', bestTf = null, bs = -1, bn = 0;
            const seen = ts.map(() => false);
            ttf.forEach((c, i) => { if (c) seen[i] = true; });
            for (const [m, l, tf] of hits) {
                tf.forEach((c, i) => { if (c) seen[i] = true; });
                const present = tf.filter(Boolean).length;
                const s = present * 100 + bm(tf, l.length);
                if (s >= bs) { bs = s; best = m; bestLower = l; bestTf = tf; bn = present; }
            }
            const cover = seen.filter(Boolean).length / ts.length;
            const titleRatio = ttf.filter(Boolean).length / ts.length;
            const msgBm = best ? bm(bestTf, bestLower.length) / 3 : 0;
            const score = titleRatio * 8 + cover * 4 + msgBm + Math.log1p(hits.length) * 0.3
                + REC_KW * fresh((best && best.at) || d.updated) + (titleRatio === 1 ? 4 : 0);
            out.push({
                doc: d,
                score,
                best,
                bestLower,
                all: cover === 1,
                one: titleRatio === 1 || bn === ts.length,
            });
        }

        out.sort((a, b) => b.score - a.score || b.doc.updated - a.doc.updated);
        if (recent) {
            const one = out.filter((x) => x.one);
            const all = out.filter((x) => x.all);
            out = (one.length ? one : all.length ? all : out).sort((a, b) => b.doc.updated - a.doc.updated);
        }

        const words = tokenize(q);
        return out.slice(0, 60).map((x) => {
            if (!x.best) return { id: x.doc.id, msg_idx: null, you: false, snip: '', find: '' };
            const w = words.find((t) => x.bestLower.includes(t)) || '';
            const off = w ? Math.max(0, x.bestLower.lastIndexOf(w)) : 0;
            const start = Math.max(0, off - 50);
            let snip = x.best.text.slice(start, start + 160).replace(/\s+/g, ' ').trim();
            if (start > 0 && snip) snip = '…' + snip;
            if (start + 160 < x.best.text.length && snip) snip += '…';
            const find = words.filter((t) => x.bestLower.includes(t)).join(' ');
            return { id: x.doc.id, msg_idx: x.best.idx, you: x.best.you, snip, find };
        });
    }

    function keyFor(q, recent) {
        return (recent ? '1:' : '0:') + String(q || '').trim().toLowerCase();
    }

    function ensureWorker() {
        if (worker || typeof Worker !== 'function') return worker;
        try {
            worker = new Worker('/static/js/chat/chat-search-worker.js?v=3');
        } catch (_e) {
            worker = null;
            return null;
        }
        worker.onmessage = (e) => {
            const msg = e.data || {};
            if (msg.op === 'vectors' && msg.bytes && typeof chatStore !== 'undefined') {
                chatStore.meta(VECTORS_META_KEY, new Uint8Array(msg.bytes)).catch(() => {});
                if (msg.complete && activeQuery.trim()) askWorker(activeQuery, activeRecent);
            } else if (msg.op === 'model_ready') {
                modelReady = true;
                if (activeQuery.trim()) askWorker(activeQuery, activeRecent);
            } else if (msg.op === 'hits') {
                const k = keyFor(msg.q, msg.recent);
                if (k === keyFor(activeQuery, activeRecent)) {
                    latestKey = k;
                    latestHits = Array.isArray(msg.hits) ? msg.hits : [];
                    if (typeof onUpdate === 'function') onUpdate();
                }
            }
        };
        if (typeof chatStore !== 'undefined') {
            chatStore.meta(VECTORS_META_KEY).then((saved) => {
                if (!worker || !saved) return;
                const arr = saved instanceof Uint8Array ? saved : new Uint8Array(Object.values(saved));
                if (arr.byteLength > 0) {
                    const copy = arr.slice();
                    worker.postMessage({ op: 'vectors', bytes: copy.buffer }, [copy.buffer]);
                }
            }).catch(() => {});
        }
        pushDocsNow();
        return worker;
    }

    async function ensureModel() {
        if (modelReady || modelLoading || !ensureWorker()) return;
        modelLoading = true;
        try {
            let res = null;
            if (typeof caches !== 'undefined') {
                try {
                    const cache = await caches.open(MODEL_CACHE);
                    res = await cache.match(MODEL_URL);
                    if (!res) {
                        const net = await fetch(MODEL_URL, { credentials: 'omit' });
                        if (net.ok) {
                            await cache.put(MODEL_URL, net.clone()).catch(() => {});
                            res = net;
                        }
                    }
                } catch (_e) { res = null; }
            }
            if (!res) {
                const net = await fetch(MODEL_URL, { credentials: 'omit' });
                if (net.ok) res = net;
            }
            if (res && worker) {
                const buf = await res.arrayBuffer();
                worker.postMessage({ op: 'model', bytes: buf }, [buf]);
            } else {
                modelLoading = false;
            }
        } catch (_e) {
            modelLoading = false;
        }
    }

    function pushDocsNow() {
        if (!worker || typeof chatStore === 'undefined') return;
        const docs = toDocs(chatStore.list());
        worker.postMessage({ op: 'docs', json: JSON.stringify(docs) });
    }

    function scheduleSyncDocs() {
        if (!worker) return;
        if (syncTimer !== null) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
            syncTimer = null;
            pushDocsNow();
            if (activeQuery.trim()) askWorker(activeQuery, activeRecent);
        }, 120);
    }

    function askWorker(q, recent) {
        const w = ensureWorker();
        if (!w) return;
        ensureModel();
        w.postMessage({ op: 'query', id: ++reqSeq, q, recent: Boolean(recent), limit: 60, semantic: true });
    }

    function search(q, conversations, recent, redraw) {
        onUpdate = redraw || onUpdate;
        activeQuery = String(q || '');
        activeRecent = Boolean(recent);
        const k = keyFor(activeQuery, activeRecent);
        if (!activeQuery.trim()) {
            latestKey = '';
            latestHits = null;
            return [];
        }
        askWorker(activeQuery, activeRecent);
        if (latestKey === k && Array.isArray(latestHits)) return latestHits;
        return keywordSync(activeQuery, conversations, activeRecent);
    }

    function keywordSync(q, conversations, recent) {
        return keywordRank(q, conversations, Boolean(recent));
    }

    function warm() {
        ensureWorker();
        ensureModel();
    }

    function wipe() {
        latestKey = '';
        latestHits = null;
        activeQuery = '';
        if (worker) worker.postMessage({ op: 'clear' });
    }

    if (typeof document !== 'undefined' && typeof chatStore !== 'undefined') {
        chatStore.ready.then(() => {
            chatStore.onLocalChange(() => scheduleSyncDocs());
            if (chatStore.list().length > 0) {
                ensureWorker();
                // Warm existing cached model if already in CacheStorage without hitting the network.
                if (typeof caches !== 'undefined') {
                    caches.open(MODEL_CACHE).then((c) => c.match(MODEL_URL)).then((hit) => {
                        if (hit) ensureModel();
                    }).catch(() => {});
                }
            }
        });
    }

    return { search, keywordSync, scheduleSyncDocs, warm, wipe, cleanMsgText };
})();

// ---- Thread titles written by the conversation's own model --------------------------------

const ChatTitles = (function () {
    'use strict';

    const MAX_TITLE = 70;
    const THINK_RE = /<think>[\s\S]*?(?:<\/think>|$)/gi;
    const inflight = new Map(); // convId -> AbortController
    const tried = new Set();    // `${convId}:${compactedThrough}`

    function cleanTitle(raw) {
        const stripped = String(raw || '').replace(THINK_RE, '').trim();
        const line = stripped.split('\n').map((l) => l.trim()).find(Boolean) || '';
        const cleaned = line
            .replace(/^title\s*:\s*/i, '')
            .replace(/^["'“”‘’`*#\-\s]+|["'“”‘’`*\s.]+$/g, '')
            .trim();
        if (cleaned.length < 3 || cleaned.length > MAX_TITLE) return '';
        return cleaned;
    }

    function initialPrompt(userText, assistantText) {
        return 'Write a short, specific title for this conversation based on the messages below. '
            + 'Concrete nouns, 3 to 7 words, at most 60 characters, same language as the conversation, no quotes, no trailing period. '
            + 'Reply with the title only.\n\n'
            + 'User: ' + String(userText || '').slice(0, 600).replace(/\s+/g, ' ').trim() + '\n'
            + 'Assistant: ' + String(assistantText || '').slice(0, 800).replace(/\s+/g, ' ').trim();
    }

    function compactionPrompt(conv) {
        const summary = (conv.compaction && conv.compaction.summary) || '';
        const userPrompts = (conv.messages || [])
            .filter((m) => m && m.role === 'user')
            .slice(-5)
            .map((m) => '- ' + ChatSearch.cleanMsgText(m).slice(0, 300).replace(/\s+/g, ' '));
        const lastReply = [...(conv.messages || [])].reverse().find((m) => m && m.role === 'assistant');
        const replyTail = lastReply ? ChatSearch.cleanMsgText(lastReply).slice(-1200) : '';
        return 'Write an updated title for this chat. Its old title was written from the first message; the chat may have grown since. '
            + 'Form: "<overall subject>: <current focus>" or just the subject when that says it all.\n'
            + 'The overall subject is what the WHOLE chat is about; take it from the old title and the summary, not from the last few messages. '
            + 'The current focus is what it is on now, in a few words. Concrete nouns, at most 60 characters, no quotes, no trailing period. '
            + 'If the old title still describes the chat, return it unchanged. Reply with the title only.\n\n'
            + 'Old title: ' + (conv.title || '') + '\n'
            + (summary ? '\nSummary of the conversation so far:\n' + summary.slice(0, 5000) + '\n' : '')
            + '\nLatest user messages:\n' + userPrompts.join('\n')
            + '\n\nLatest assistant reply (end):\n' + replyTail;
    }

    // Prefer the non-thinking twin of a `:thinking` model so naming doesn't spend reasoning tokens.
    // The cap leaves room to think: some models always reason first (Claude Opus 5.5 spends
    // ~200-300 tokens on a retitle) and at a small cap answer nothing yet are billed. A model
    // that doesn't reason stops after the title (~20 tokens), so the cap costs it nothing.
    const TITLE_MAX_TOKENS = 1024;
    function pickTitleModel(model) {
        if (!model || model.startsWith('local:')) return { model, maxTokens: 60 };
        if (model.endsWith(':thinking')) {
            const base = model.slice(0, -':thinking'.length);
            if (typeof _allModels !== 'undefined' && _allModels.some((m) => m.id === base)) {
                return { model: base, maxTokens: TITLE_MAX_TOKENS };
            }
        }
        return { model, maxTokens: TITLE_MAX_TOKENS };
    }

    async function askEncrypted(model, prompt, maxTokens, convId, signal) {
        const sealed = await sealChatRequest({
            model,
            max_tokens: maxTokens,
            messages: [{ role: 'user', content: prompt }],
        });
        const config = getConfig();
        const res = await chatFetch(config.api.baseUrl + config.api.chatEndpoint, {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, sealed.headers),
            credentials: 'same-origin',
            signal,
            chatId: convId,
            silent: true,
            body: sealed.body,
        });
        if (!res.ok || !res.body) return '';
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = new Uint8Array(0);
        let text = '';
        while (true) {
            const { value, done } = await reader.read();
            if (value && value.length) buf = concatBytes(buf, value);
            let end;
            while ((end = sseFrameEnd(buf)) >= 0) {
                const rawFrame = buf.subarray(0, end);
                buf = buf.subarray(end);
                if (isDoneFrame(rawFrame)) return text;
                const plain = dec.decode(sealed.decrypt(rawFrame));
                for (const line of plain.split('\n')) {
                    if (!line.startsWith('data:')) continue;
                    const data = line.slice(5).trim();
                    if (!data || data === '[DONE]') continue;
                    try {
                        const parsed = JSON.parse(data);
                        const delta = parsed.choices && parsed.choices[0] && parsed.choices[0].delta;
                        if (delta && typeof delta.content === 'string') text += delta.content;
                    } catch (_e) { /* skip frame */ }
                }
            }
            if (done) break;
        }
        return text;
    }

    async function askModel(conv, prompt, signal) {
        const rawModel = conv.model || (typeof modelSelect !== 'undefined' && modelSelect ? modelSelect.value : '');
        if (!rawModel) return '';
        if (rawModel.startsWith('local:')) {
            const anyLocalRunning = typeof activeRuns !== 'undefined' && [...activeRuns.values()].some((r) => r.isLocal);
            if (typeof isLocalMode === 'undefined' || !isLocalMode || anyLocalRunning) return '';
            const localId = rawModel.slice('local:'.length);
            if (typeof isModelLoaded === 'function' && !isModelLoaded(localId)) return '';
            const bak = await getBak();
            let out = '';
            const stream = await bak.createChatCompletion({
                model: localId,
                messages: [{ role: 'user', content: prompt }],
                max_tokens: 40,
                temperature: 0.2,
                stream: true,
            });
            for await (const chunk of stream) {
                if (signal && signal.aborted) return '';
                const d = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta;
                if (d && typeof d.content === 'string') out += d.content;
            }
            return out;
        }

        const { model, maxTokens } = pickTitleModel(rawModel);
        const hadEncrypted = (conv.messages || []).some((m) => m && m.tee && m.tee.encrypted);
        if (hadEncrypted && !(typeof encryptedActive === 'function' && encryptedActive())) {
            return '';
        }
        if (typeof encryptedActive === 'function' && encryptedActive()) {
            return askEncrypted(model, prompt, maxTokens, conv.id, signal);
        }

        const config = getConfig();
        const loggedIn = typeof isLoggedIn !== 'undefined' && isLoggedIn;
        const endpoint = config.api.baseUrl + (loggedIn ? config.api.chatEndpoint : config.api.anonChatEndpoint);
        const headers = { 'Content-Type': 'application/json' };
        if (loggedIn) {
            const token = await getCSRFToken();
            if (token) headers['X-CSRF-Token'] = token;
        }
        const res = await chatFetch(endpoint, {
            method: 'POST',
            headers,
            credentials: 'same-origin',
            signal,
            chatId: conv.id,
            silent: true,
            body: JSON.stringify({
                model,
                stream: false,
                max_tokens: maxTokens,
                messages: [{ role: 'user', content: prompt }],
            }),
        });
        if (!res.ok) return '';
        const data = await res.json().catch(() => null);
        return String((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '');
    }

    function cancel(convId) {
        const ctrl = inflight.get(convId);
        if (ctrl) {
            inflight.delete(convId);
            try { ctrl.abort(); } catch (_e) { /* noop */ }
        }
    }

    function maybeTitle(convId) {
        if (!convId || String(convId).startsWith('temp-')) return;
        if (typeof chatStore === 'undefined') return;
        const conv = chatStore.get(convId);
        if (!conv || conv.titleSet) return;
        const msgs = conv.messages || [];
        if (msgs.length < 2) return;
        const last = msgs[msgs.length - 1];
        if (!last || last.role !== 'assistant' || last.interrupted) return;
        const lastText = ChatSearch.cleanMsgText(last);
        if (!lastText || lastText === '(no answer)' || /^\*The model declined/i.test(lastText) || /cut short because your balance ran out/i.test(lastText)) {
            return;
        }

        const compactedThrough = (conv.compaction && conv.compaction.summary && Number(conv.compaction.through)) || 0;
        const userMsgs = msgs.filter((m) => m && m.role === 'user');
        const needsInitial = !conv.autoTitle && userMsgs.length === 1;
        const needsRetitle = compactedThrough > (conv.autoTitleCompacted || 0)
            && (!conv.autoTitle || conv.title === conv.autoTitle);
        if (!needsInitial && !needsRetitle) return;

        const key = convId + ':' + (needsRetitle ? 'c' + compactedThrough : 'init');
        if (tried.has(key) || inflight.has(convId)) return;
        tried.add(key);

        const prompt = needsRetitle ? compactionPrompt(conv) : initialPrompt(ChatSearch.cleanMsgText(userMsgs[0]), lastText);
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        if (ctrl) inflight.set(convId, ctrl);

        setTimeout(() => {
            if (ctrl && ctrl.signal.aborted) return;
            askModel(conv, prompt, ctrl ? ctrl.signal : undefined)
                .then((raw) => {
                    const title = cleanTitle(raw);
                    if (!title) return;
                    chatStore.update(convId, (c) => {
                        if (c.titleSet) return;
                        if (c.autoTitle && c.title !== c.autoTitle) return;
                        c.title = title;
                        c.autoTitle = title;
                        if (compactedThrough) c.autoTitleCompacted = compactedThrough;
                    }).then(() => {
                        if (typeof renderConversationsList === 'function') renderConversationsList();
                    });
                })
                .catch(() => {})
                .finally(() => {
                    if (inflight.get(convId) === ctrl) inflight.delete(convId);
                });
        }, 150);
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { ChatSearch, cleanTitle, initialPrompt, compactionPrompt, pickTitleModel };
    }

    return { maybeTitle, cancel, cleanTitle, initialPrompt, compactionPrompt, pickTitleModel };
})();
