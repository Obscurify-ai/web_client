// chat-search-worker.js — Off-thread BM25 + BAAI/bge-small-en-v1.5 semantic search over
// saved conversations (static/vendor/chatsearch, built from obscurify-android/src/search.rs).
importScripts('/static/vendor/chatsearch/chatsearch.js?v=1');
const ready = wasm_bindgen({ module_or_path: '/static/vendor/chatsearch/chatsearch_bg.wasm?v=1' });

let backfillTimer = null;
let sinceFlush = 0;

function scheduleBackfill() {
    if (backfillTimer !== null) return;
    backfillTimer = setTimeout(async () => {
        backfillTimer = null;
        try {
            await ready;
            if (!wasm_bindgen.has_model()) return;
            const done = wasm_bindgen.backfill_step(3);
            sinceFlush += done;
            const left = wasm_bindgen.pending_pieces();
            if (left > 0) {
                if (sinceFlush >= 24) {
                    sinceFlush = 0;
                    const vecs = wasm_bindgen.export_vectors();
                    self.postMessage({ op: 'vectors', bytes: vecs.buffer }, [vecs.buffer]);
                }
                scheduleBackfill();
            } else if (sinceFlush > 0) {
                sinceFlush = 0;
                const vecs = wasm_bindgen.export_vectors();
                self.postMessage({ op: 'vectors', bytes: vecs.buffer, complete: true }, [vecs.buffer]);
            }
        } catch (err) {
            self.postMessage({ op: 'error', error: String((err && err.message) || err) });
        }
    }, 0);
}

self.onmessage = async (e) => {
    const msg = e.data || {};
    try {
        await ready;
        if (msg.op === 'vectors') {
            wasm_bindgen.load_vectors(new Uint8Array(msg.bytes));
            scheduleBackfill();
        } else if (msg.op === 'docs') {
            const pruned = wasm_bindgen.set_docs(msg.json);
            if (pruned) {
                const vecs = wasm_bindgen.export_vectors();
                self.postMessage({ op: 'vectors', bytes: vecs.buffer }, [vecs.buffer]);
            }
            scheduleBackfill();
        } else if (msg.op === 'model') {
            wasm_bindgen.load_model(new Uint8Array(msg.bytes));
            self.postMessage({ op: 'model_ready' });
            scheduleBackfill();
        } else if (msg.op === 'clear') {
            if (backfillTimer !== null) {
                clearTimeout(backfillTimer);
                backfillTimer = null;
            }
            sinceFlush = 0;
            wasm_bindgen.clear_all();
        } else if (msg.op === 'query') {
            if (msg.semantic !== false && wasm_bindgen.has_model() && wasm_bindgen.pending_pieces() > 0) {
                sinceFlush += wasm_bindgen.backfill_step(8);
                if (wasm_bindgen.pending_pieces() === 0 && sinceFlush > 0) {
                    sinceFlush = 0;
                    const vecs = wasm_bindgen.export_vectors();
                    self.postMessage({ op: 'vectors', bytes: vecs.buffer, complete: true }, [vecs.buffer]);
                } else {
                    scheduleBackfill();
                }
            }
            const raw = wasm_bindgen.query(
                String(msg.q || ''),
                Number(msg.limit || 50),
                Boolean(msg.recent),
                Date.now(),
                Boolean(msg.semantic !== false)
            );
            self.postMessage({
                op: 'hits',
                id: msg.id,
                q: msg.q,
                recent: Boolean(msg.recent),
                semantic: wasm_bindgen.has_model(),
                hits: JSON.parse(raw),
            });
        }
    } catch (err) {
        self.postMessage({ op: 'error', id: msg.id, error: String((err && err.message) || err) });
    }
};
