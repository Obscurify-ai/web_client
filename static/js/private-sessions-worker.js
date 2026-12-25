// Runs unlinkable-inference WASM (including RSA-2048 blind-signature restore, blinding, and ticks)
// off the main UI thread so pages never freeze while private wallet operations run.
const PKG = '/static/vendor/unlinkable-inference/0.4.0/unlinkable_inference_wasm.js';
const WASM_URL = '/static/vendor/unlinkable-inference/0.4.0/unlinkable_inference_wasm_bg.wasm';

// unlinkable_inference_wasm.js checks `typeof window` and `window instanceof Window` to locate fetch/crypto.
if (typeof self.window === 'undefined') self.window = self;
if (typeof self.Window === 'undefined') self.Window = self.constructor;

const nativeFetch = self.fetch ? self.fetch.bind(self) : null;
const pendingFetches = new Map();
const pendingTimers = [];
let nextFetchId = 1;

self.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const method = (req.method || 'GET').toUpperCase();
    const body = (method === 'GET' || method === 'HEAD') ? null : await req.arrayBuffer();
    const headers = [...req.headers.entries()];
    const credentials = req.credentials || 'omit';
    const id = nextFetchId++;
    const payload = { __obsFetch: id, url: req.url, method, headers, body, credentials };
    const resp = await new Promise((resolve, reject) => {
        pendingFetches.set(id, { resolve, reject });
        self.postMessage(payload, body ? [body] : []);
    });
    const nullBody = resp.status === 204 || resp.status === 205 || resp.status === 304;
    return new Response(nullBody ? null : resp.body, {
        status: resp.status,
        statusText: resp.statusText || '',
        headers: resp.headers || [],
    });
};

let wasmMod = null;
let loadPromise = null;
let manager = null;
let tickTimer = null;
let savedStateCache = null;
let activeGen = 0;

function clearTimers() {
    if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
    }
    while (pendingTimers.length) clearTimeout(pendingTimers.pop());
}

function saveState(gen = activeGen, mgr = manager) {
    if (!mgr || mgr !== manager || gen !== activeGen) return;
    try {
        const s = mgr.state();
        if (s && s !== savedStateCache) {
            savedStateCache = s;
            self.postMessage({ __obsSave: s, gen });
        }
    } catch (_) {}
}

async function runMut(fn) {
    const gen = activeGen;
    const mgr = manager;
    try {
        return await fn();
    } finally {
        saveState(gen, mgr);
    }
}

async function ensureLoaded(compiledModule) {
    if (wasmMod) return wasmMod;
    if (!loadPromise) {
        loadPromise = (async () => {
            const mod = await import(PKG);
            if (compiledModule instanceof WebAssembly.Module) {
                await mod.default({ module_or_path: compiledModule });
            } else if (nativeFetch) {
                await mod.default({ module_or_path: WASM_URL });
            } else {
                const res = await self.fetch(WASM_URL);
                if (!res.ok) throw new Error(`failed to fetch Wasm: ${res.status}`);
                await mod.default({ module_or_path: await res.arrayBuffer() });
            }
            wasmMod = mod;
            return mod;
        })().catch((e) => {
            loadPromise = null;
            throw e;
        });
    }
    return loadPromise;
}

async function waitRefilling() {
    if (!manager) return null;
    let at;
    while ((at = manager.refilling()) === undefined) {
        await new Promise((r) => setTimeout(r, 50));
    }
    return at;
}

async function waitRedeemable() {
    if (!manager) return [];
    let codes;
    while ((codes = manager.redeemable()) === null) {
        await new Promise((r) => setTimeout(r, 50));
    }
    return codes;
}

async function handleRpc(op, args) {
    if (op === 'load') {
        await ensureLoaded(args && args.module);
        return true;
    }
    const mod = await ensureLoaded(args && args.module);
    switch (op) {
        case 'keys': {
            const k = mod.accountKeys(args.input);
            return { loginKey: k.login_key, seed: k.seed };
        }
        case 'newNumber':
            return mod.newAccountNumber();
        case 'newCode':
            return mod.newAccountCode();
        case 'kind':
            return mod.credentialKind(args.input);
        case 'spendingStandalone': {
            if (!args.state) return { spent: [], prepaid_millicents: 0 };
            const m = await mod.Manager.connect(args.server, args.seed, args.state, null);
            return m.spending();
        }
        case 'giveBackStandaloneRedeemable': {
            if (!args.state) return [];
            const m = await mod.Manager.connect(args.server, args.seed, args.state, null);
            return m.redeemable();
        }
        case 'giveBackStandaloneForget': {
            if (!args.state || !args.taken || !args.taken.length) return null;
            const m = await mod.Manager.connect(args.server, args.seed, args.state, null);
            await m.forgetVouchers(args.taken);
            return m.state();
        }
        case 'connect': {
            clearTimers();
            savedStateCache = args.state || null;
            const m = await mod.Manager.connect(args.server, args.seed, args.state || null, args.apiKey ?? null);
            if (args.keepCents != null) await m.setKeepCents(args.keepCents);
            activeGen = args.gen || 0;
            manager = m;
            await runMut(() => manager.start());
            const tickMs = args.tickMs || 30000;
            tickTimer = setInterval(() => {
                if (manager) runMut(() => manager.tick()).catch(() => {});
            }, tickMs);
            return true;
        }
        case 'stop':
            clearTimers();
            activeGen = 0;
            manager = null;
            savedStateCache = null;
            return true;
        case 'tick':
            if (!manager) return null;
            await runMut(() => manager.tick());
            return true;
        case 'reply':
            return manager ? manager.reply(args.id) : null;
        case 'session':
            if (!manager) throw new Error('private session manager not connected');
            return runMut(() => manager.session(args.chat));
        case 'refilling':
            return waitRefilling();
        case 'ranOut':
            if (!manager) throw new Error('private session manager not connected');
            await runMut(() => manager.ranOut(args.secret, args.attempt));
            return true;
        case 'needsPass':
            if (!manager) return false;
            return runMut(() => manager.needsPass(args.secret, args.label));
        case 'expired': {
            if (!manager) return null;
            const gen = activeGen;
            const mgr = manager;
            await mgr.expired(args.secret);
            saveState(gen, mgr);
            return true;
        }
        case 'noteReply':
            if (!manager) return null;
            await runMut(() => manager.noteReply(args.id, args.secret));
            return true;
        case 'moneyAdded':
            if (!manager) return null;
            await runMut(() => manager.moneyAdded());
            return true;
        case 'accountNote':
            return manager ? (manager.accountNote() ?? null) : null;
        case 'summary':
            return manager ? manager.summary() : null;
        case 'noteCost':
            if (!manager) return null;
            await runMut(() => manager.noteCost(args.chat, args.usd));
            return true;
        case 'redeemable':
            return waitRedeemable();
        case 'forgetVouchers':
            if (!manager || !args.taken || !args.taken.length) return null;
            await runMut(() => manager.forgetVouchers(args.taken));
            return true;
        case 'spending':
            return manager ? manager.spending() : { spent: [], prepaid_millicents: 0 };
        default:
            throw new Error(`unknown worker op: ${op}`);
    }
}

self.onmessage = async (e) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.__obsFetchRes != null) {
        const entry = pendingFetches.get(msg.__obsFetchRes);
        if (!entry) return;
        pendingFetches.delete(msg.__obsFetchRes);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg);
        return;
    }
    const { id, op, args } = msg;
    try {
        const value = await handleRpc(op, args || {});
        self.postMessage({ id, ok: true, value });
    } catch (err) {
        self.postMessage({
            id,
            ok: false,
            error: String((err && err.message) || err),
            name: (err && err.name) || 'Error',
        });
    }
};
