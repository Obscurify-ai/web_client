// Private sessions (Unlinkable inference) in the web chat, the default once signed in
// with an account number on this device. Runs the open-source package
// unlinkable-inference (github.com/Obscurify-ai/unlinkable-inference), vendored
// in /static/vendor/unlinkable-inference/<version>/, inside a dedicated Web Worker
// (private-sessions-worker.js) so RSA blind-voucher restore/blinding never blocks the UI thread.
// Falls back cleanly to in-page execution only if Workers are unavailable.
//
// Kept here: the seed (`obscurify_private_seed`; it cannot sign in), the
// package's state (`obscurify_private_state`) and whether this browser signed in
// with an account code or a 16-digit number (`obscurify_account_kind`: chat
// sync needs a code, chat-sync.js).
(function () {
    'use strict';
    const SEED = 'obscurify_private_seed';
    const STATE = 'obscurify_private_state';
    const OFF = 'obscurify_private_off'; // "1": the person switched it off
    const KIND = 'obscurify_account_kind'; // "code" or "number"
    // The package sits in a folder named after its version (scripts/vendor-unlinkable-inference.sh
    // keeps LIB_VERSION in step). /static is cached as immutable for 30 days, so each version needs
    // its own URLs: otherwise a browser can pair old cached WebAssembly with new JavaScript and fail
    // to read account codes.
    const LIB_VERSION = '0.4.0';
    const LIB = '/static/vendor/unlinkable-inference/' + LIB_VERSION + '/';
    const PKG = LIB + 'index.js';
    const WASM_URL = LIB + 'unlinkable_inference_wasm_bg.wasm';
    const WORKER_URL = '/static/js/private-sessions-worker.js?v=1';
    const TOP_UPS = 6;

    let worker = null;
    let workerFailed = false;
    let workerReqId = 1;
    const workerPending = new Map();

    let lib = null;
    let ready = null;
    let loadPromise = null;
    let startFailed = '';
    let walletGen = 0;

    function getWorker() {
        if (workerFailed || typeof Worker !== 'function') return null;
        if (worker) return worker;
        try {
            const w = new Worker(WORKER_URL, { type: 'module' });
            w.onmessage = (e) => {
                const msg = e.data;
                if (!msg) return;
                if (msg.__obsSave) {
                    if (msg.gen === walletGen && localStorage.getItem(SEED)) {
                        try { localStorage.setItem(STATE, msg.__obsSave); } catch (_) {}
                    }
                    return;
                }
                if (msg.__obsFetch != null) {
                    const reqId = msg.__obsFetch;
                    const init = {
                        method: msg.method || 'GET',
                        headers: msg.headers || [],
                        credentials: msg.credentials || 'omit',
                    };
                    if (msg.body && init.method !== 'GET' && init.method !== 'HEAD') {
                        init.body = msg.body;
                    }
                    window.fetch(msg.url, init).then(async (res) => {
                        const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
                        const buf = nullBody ? null : await res.arrayBuffer();
                        w.postMessage({
                            __obsFetchRes: reqId,
                            status: res.status,
                            statusText: res.statusText,
                            headers: [...res.headers.entries()],
                            body: buf,
                        }, buf ? [buf] : []);
                    }).catch((err) => {
                        w.postMessage({ __obsFetchRes: reqId, error: String((err && err.message) || err) });
                    });
                    return;
                }
                const entry = workerPending.get(msg.id);
                if (!entry) return;
                workerPending.delete(msg.id);
                if (msg.ok) {
                    entry.resolve(msg.value);
                } else {
                    const err = new Error(msg.error || 'worker error');
                    if (msg.name) err.name = msg.name;
                    entry.reject(err);
                }
            };
            w.onerror = () => {
                workerFailed = true;
                worker = null;
                for (const [, entry] of workerPending) entry.reject(new Error('private-sessions worker failed'));
                workerPending.clear();
            };
            worker = w;
            return w;
        } catch (_) {
            workerFailed = true;
            return null;
        }
    }

    function rpc(op, args) {
        const w = getWorker();
        if (!w) return Promise.reject(new Error('worker unavailable'));
        const id = workerReqId++;
        return new Promise((resolve, reject) => {
            workerPending.set(id, { resolve, reject });
            w.postMessage({ id, op, args: args || {} });
        });
    }

    async function compileWasmModule() {
        const res = await fetch(WASM_URL);
        if (!res.ok) throw new Error('failed to fetch Wasm: ' + res.status);
        if (typeof WebAssembly.compileStreaming === 'function') {
            try {
                return await WebAssembly.compileStreaming(res.clone());
            } catch (_) {}
        }
        return WebAssembly.compile(await res.arrayBuffer());
    }

    async function passRequired(res) {
        const label = res.headers.get('x-pass-required');
        if (label) return label;
        if (!(res.headers.get('content-type') || '').includes('json')) return null;
        const error = (await res.clone().json().catch(() => null))?.error;
        return error?.type === 'pass_required' && typeof error.pass === 'string' ? error.pass : null;
    }

    async function loadDirect() {
        if (!lib) {
            lib = await import(PKG);
            await lib.load(WASM_URL);
        }
        return lib;
    }

    async function loadBackend() {
        if (loadPromise) return loadPromise;
        loadPromise = (async () => {
            if (getWorker()) {
                try {
                    const mod = await compileWasmModule();
                    await rpc('load', { module: mod });
                    return createWorkerApi();
                } catch (e) {
                    // Abort routes / missing WASM must not bypass failure by retrying an unavailable asset.
                    if (!workerFailed) throw e;
                }
            }
            return loadDirect();
        })().catch((e) => {
            loadPromise = null;
            throw e;
        });
        return loadPromise;
    }

    function createWorkerApi() {
        return {
            _worker: true,
            keys: (input) => rpc('keys', { input }),
            newNumber: () => rpc('newNumber'),
            newCode: () => rpc('newCode'),
            kind: (input) => rpc('kind', { input }),
            spending: ({ seed, server = location.origin, name = STATE }) => {
                const state = localStorage.getItem(name);
                if (!state) return Promise.resolve({ spent: [], prepaid_millicents: 0 });
                return rpc('spendingStandalone', { server, seed, state });
            },
            async giveBack({ seed, redeem, server = location.origin, name = STATE }) {
                const state = localStorage.getItem(name);
                if (!state) return [];
                const codes = await rpc('giveBackStandaloneRedeemable', { server, seed, state });
                if (!codes || !codes.length) return [];
                const taken = await redeem(codes);
                if (!taken.length) return [];
                const nextState = await rpc('giveBackStandaloneForget', { server, seed, state, taken });
                if (nextState) localStorage.setItem(name, nextState);
                return taken;
            },
            async connect({ seed, apiKey, server = location.origin, name = STATE, replyHeader, keepCents, tickMs = 30000 }) {
                const key = typeof apiKey === 'function' ? await apiKey() : apiKey;
                const gen = ++walletGen;
                await rpc('connect', {
                    gen,
                    server,
                    seed,
                    state: localStorage.getItem(name),
                    apiKey: key ?? null,
                    keepCents,
                    tickMs,
                });
                const refilling = () => rpc('refilling');
                return {
                    async fetch(url, init = {}, { chat = 'default', reply, onWait } = {}) {
                        const held = reply ? await rpc('reply', { id: reply }) : null;
                        const hold = async () => {
                            let at = await refilling();
                            if (at === null) return false;
                            let told = null;
                            try {
                                while (at !== null) {
                                    if (init.signal?.aborted) throw new DOMException('The request was cancelled while it waited', 'AbortError');
                                    if (onWait && at !== told) onWait((told = at));
                                    await new Promise((r) => setTimeout(r, 2000));
                                    await rpc('tick').catch(() => {});
                                    at = await refilling();
                                }
                            } finally {
                                if (onWait && told !== null) onWait(null);
                            }
                            return true;
                        };
                        const open = async () => {
                            for (;;) {
                                try {
                                    return await rpc('session', { chat });
                                } catch (e) {
                                    if (!(await hold())) throw e;
                                }
                            }
                        };
                        let secret = held || (await open());
                        let passes = 0;
                        let rest = false;
                        const none = new Set();
                        for (let attempt = 0; ; attempt++) {
                            const headers = new Headers(init.headers || {});
                            headers.set('Authorization', 'Bearer ' + secret);
                            if (rest) headers.set('X-Session-Rest', '1');
                            const res = await fetch(url, { ...init, headers, credentials: 'omit' });
                            if (attempt < TOP_UPS && !held && !rest && res.status === 402) {
                                const add = () => rpc('ranOut', { secret, attempt }).then(() => true, () => false);
                                let added = await add();
                                while (!added && (await hold())) added = await add();
                                rest = !added;
                                continue;
                            }
                            const label = res.status === 403 && !held && passes < 8 && (await passRequired(res));
                            const shown = async () => {
                                for (;;) {
                                    try {
                                        return await rpc('needsPass', { secret, label });
                                    } catch (e) {
                                        if (!(await hold())) return false;
                                    }
                                }
                            };
                            if (label && (await shown())) {
                                passes++;
                                attempt--;
                                continue;
                            }
                            if (label && !none.has(label)) {
                                none.add(label);
                                attempt--;
                                continue;
                            }
                            if (attempt < 4 && !held && res.status === 401) {
                                await rpc('expired', { secret });
                                secret = await open();
                                continue;
                            }
                            const id = replyHeader && res.headers.get(replyHeader);
                            if (id) await rpc('noteReply', { id, secret });
                            return res;
                        }
                    },
                    moneyAdded: () => rpc('moneyAdded'),
                    refilling,
                    accountNote: () => null,
                    accountNoteAsync: () => rpc('accountNote'),
                    summary: () => rpc('summary'),
                    noteCost: (usd, { chat = 'default' } = {}) => rpc('noteCost', { chat, usd }),
                    async giveBack(redeem) {
                        const codes = await rpc('redeemable');
                        if (!codes || !codes.length) return [];
                        const taken = await redeem(codes);
                        if (taken.length) await rpc('forgetVouchers', { taken });
                        return taken;
                    },
                    spending: () => rpc('spending'),
                    stop: () => rpc('stop').catch(() => {}),
                };
            },
        };
    }

    // A chat that can't go privately is not sent at all: never through the account instead.
    const refuse = (status, text) => new Response(JSON.stringify({ error: text }), { status, headers: { 'Content-Type': 'application/json' } });

    // "Your private wallet is refilling": shown above the composer while a message waits.
    function waiting(at) {
        let el = document.getElementById('private-wait');
        if (at === null) {
            if (el) el.remove();
            return;
        }
        if (!el) {
            el = document.createElement('div');
            el.id = 'private-wait';
            el.className = 'private-wait';
            el.setAttribute('role', 'status');
            document.body.appendChild(el);
        }
        const minutes = Math.max(1, Math.ceil((at * 1000 - Date.now()) / 60000));
        el.textContent = 'Your private wallet is refilling. Your message will be sent in about ' +
            (minutes === 1 ? 'a minute' : minutes + ' minutes') + '.';
    }

    const on = () => !!localStorage.getItem(SEED) && localStorage.getItem(OFF) !== '1';

    // The account's API key, used only to top the wallet up (from the cookie).
    async function apiKey() {
        const res = await fetch('/tokens', { method: 'POST', credentials: 'same-origin' });
        if (!res.ok) throw new Error('could not get the account key (' + res.status + ')');
        return (await res.json()).token;
    }

    async function account() {
        try {
            const res = await fetch('/get_user_balance', { credentials: 'same-origin' });
            return res.ok ? await res.json() : null;
        } catch (_) { return null; }
    }
    const GIVE_BACK_UNDER = 1;
    const REDEEM_BATCH = 20;

    async function redeem(codes) {
        const key = await apiKey();
        const taken = [];
        for (let i = 0; i < codes.length; i += REDEEM_BATCH) {
            const part = codes.slice(i, i + REDEEM_BATCH);
            const res = await fetch('/vouchers/redeem', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
                body: JSON.stringify({ vouchers: part }),
            });
            if (!res.ok) break;
            const data = await res.json();
            (data.results || []).forEach((r, j) => { if (r.status === 'credited' || r.status === 'already_redeemed') taken.push(part[j]); });
        }
        return taken;
    }

    function start() {
        if (!ready) {
            ready = (async () => {
                if (!on()) return null;
                const [u, acct] = await Promise.all([loadBackend(), account()]);
                const apiUser = !!(acct && acct.api_user);
                const conn = await u.connect({ seed: localStorage.getItem(SEED), apiKey, name: STATE, replyHeader: 'x-obscurify-reply', keepCents: apiUser ? 0 : undefined });
                if (apiUser && Number(acct.balance) < GIVE_BACK_UNDER) {
                    await conn.giveBack(redeem).catch((e) => console.warn('private sessions: could not give the wallet back', e));
                }
                return conn;
            })().catch((e) => {
                console.warn('private sessions: could not start', e);
                ready = null; // tried again with the next message
                startFailed = String((e && e.message) || e);
                return null;
            });
        }
        return ready;
    }

    window.PrivateSessions = {
        handles: (url) => on() && /\/web\/(chat|tools|replies|responses|tee)\b/.test(String(url)),
        async fetch(url, init, opts) {
            const u = await start();
            if (!u) {
                return / \(401\)/.test(startFailed)
                    ? refuse(401, 'Your sign-in has ended. Sign in again.')
                    : refuse(503, 'A private session could not be started, so nothing was sent. Check your connection and try again.');
            }
            const headers = new Headers((init && init.headers) || {});
            headers.delete('X-CSRF-Token');
            const m = String(url).match(/\/web\/replies\/([^/?]+)/);
            const chat = (opts && opts.chat) || (init && init.chatId) || (typeof currentConversationId !== 'undefined' && currentConversationId) || 'default';
            const onWait = init && init.silent ? () => {} : waiting;
            let res;
            try {
                res = await u.fetch(url, Object.assign({}, init, { headers }), { chat, reply: m ? decodeURIComponent(m[1]) : undefined, onWait });
            } catch (e) {
                if (m || !/no paid vouchers|withdraw/i.test(String(e && (e.message || e)))) throw e;
            }
            if (res && (res.status !== 402 || m)) return res;
            const note = u.accountNoteAsync ? await u.accountNoteAsync() : u.accountNote();
            const noteText = note && /usage is used up|stays there for your API key/.test(note) ? note : null;
            if (!res) return refuse(402, noteText || 'Your balance and this month\'s free usage are used up, so nothing was sent. Add funds to keep chatting.');
            const held = await u.spending().then((s) => s.prepaid_millicents / 100000, () => 0);
            const cents = Math.floor(held * 100);
            return refuse(402, cents < 1
                ? noteText || 'Your balance is used up, so nothing was sent. Add funds, or pick a free model.'
                : 'This needs more than the ' + (cents < 100 ? cents + '¢' : '$' + (cents / 100).toFixed(2)) + ' you have left, so nothing was sent. Pick a cheaper model, or add funds.');
        },
        start,
        preload() {
            return this.wasmWorks() ? loadBackend().catch(() => null) : Promise.resolve(null);
        },
        on,
        needsNumber: () => !localStorage.getItem(SEED),
        setOn(v) { if (v) localStorage.removeItem(OFF); else localStorage.setItem(OFF, '1'); },
        async summary() { const u = await start(); return u ? u.summary() : null; },
        async moneyAdded() {
            if (!on() || !ready) return;
            const u = await ready;
            if (u) await u.moneyAdded().catch(() => {});
        },
        async noteCost(usd, opts) {
            if (!(usd > 0) || !on() || !ready) return;
            const u = await ready;
            const chat = (opts && opts.chat) || (typeof currentConversationId !== 'undefined' && currentConversationId) || 'default';
            if (u) await u.noteCost(usd, { chat });
        },
        async giveBackIfNeeded() {
            const seed = localStorage.getItem(SEED);
            if (!on() || !seed || !localStorage.getItem(STATE)) return false;
            if (ready) return false;
            const acct = await account();
            if (!acct || !acct.api_user || !(Number(acct.balance) < GIVE_BACK_UNDER)) return false;
            const taken = await (await loadBackend()).giveBack({ seed, name: STATE, redeem }).catch(() => []);
            return taken.length > 0;
        },
        async spending() {
            const seed = localStorage.getItem(SEED);
            if (!seed || !localStorage.getItem(STATE)) return null;
            return (await loadBackend()).spending({ seed, name: STATE });
        },
        async keys(codeOrNumber) {
            const u = await loadBackend();
            const k = await u.keys(codeOrNumber);
            localStorage.setItem(SEED, k.seed);
            localStorage.setItem(KIND, (await u.kind(codeOrNumber)) || 'number');
            localStorage.removeItem('obscurify_sync_seed');
            return k.loginKey;
        },
        keysOf: async (codeOrNumber) => (await loadBackend()).keys(codeOrNumber),
        newNumber: async () => (await loadBackend()).newNumber(),
        newCode: async () => (await loadBackend()).newCode(),
        wasmWorks() {
            try {
                return typeof WebAssembly === 'object'
                    && new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) instanceof WebAssembly.Module;
            } catch (_) { return false; }
        },
        kind: async (input) => (await loadBackend()).kind(input),
        accountKind: () => localStorage.getItem(KIND),
        setAccountKind: (k) => localStorage.setItem(KIND, k),
        seedOf: async (number) => (await (await loadBackend()).keys(number)).seed,
        startNewWallet(seed) {
            this.forget();
            localStorage.setItem(SEED, seed);
            localStorage.setItem(KIND, 'code');
        },
        forget() {
            walletGen++;
            if (worker) {
                try { worker.postMessage({ id: workerReqId++, op: 'stop', args: {} }); } catch (_) {}
            }
            ready = null;
            localStorage.removeItem(SEED);
            localStorage.removeItem('obscurify_sync_seed');
            localStorage.removeItem(KIND);
            localStorage.removeItem(STATE);
        },
    };
    if (typeof document !== 'undefined') {
        const startPreload = () => {
            if (window.PrivateSessions && window.PrivateSessions.preload) window.PrivateSessions.preload();
        };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startPreload, { once: true });
        else startPreload();
    }
})();
