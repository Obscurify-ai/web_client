//! Browser conversation search (`search.rs`, copied from obscurify-android by
//! scripts/vendor-chatsearch.sh). Used by static/js/chat/chat-search-worker.js.

#[allow(dead_code)]
pub mod search;

use search::{Doc, Embedder, VecStore};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use wasm_bindgen::prelude::*;

struct State {
    docs: Vec<Doc>,
    vecs: VecStore,
    emb: Option<Embedder>,
    qcache: HashMap<String, [f32; 384]>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State {
        docs: Vec::new(),
        vecs: VecStore::new(),
        emb: None,
        qcache: HashMap::new(),
    });
}

#[wasm_bindgen]
pub fn load_model(bytes: &[u8]) -> Result<(), String> {
    let emb = Embedder::from_bytes(bytes.to_vec())?;
    STATE.with(|s| s.borrow_mut().emb = Some(emb));
    Ok(())
}

#[wasm_bindgen]
pub fn has_model() -> bool {
    STATE.with(|s| s.borrow().emb.is_some())
}

#[wasm_bindgen]
pub fn load_vectors(bytes: &[u8]) {
    let vs = VecStore::from_bytes(bytes);
    STATE.with(|s| s.borrow_mut().vecs = vs);
}

#[wasm_bindgen]
pub fn export_vectors() -> Vec<u8> {
    STATE.with(|s| s.borrow().vecs.to_bytes())
}

#[wasm_bindgen]
pub fn set_docs(docs_json: &str) -> bool {
    let mut docs: Vec<Doc> = serde_json::from_str(docs_json).unwrap_or_default();
    for d in &mut docs {
        d.prepare();
    }
    let keep: HashSet<String> = docs.iter().map(|d| d.id.clone()).collect();
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let pruned = st.vecs.retain_ids(&keep);
        st.docs = docs;
        pruned
    })
}

#[wasm_bindgen]
pub fn pending_pieces() -> usize {
    STATE.with(|s| {
        let st = s.borrow();
        if st.emb.is_none() { 0 } else { st.vecs.missing(&st.docs).len() }
    })
}

/// Embeds up to `max_pieces` missing chunks and returns how many were embedded.
#[wasm_bindgen]
pub fn backfill_step(max_pieces: usize) -> usize {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let Some(ref emb) = st.emb else { return 0 };
        let todo = st.vecs.missing(&st.docs);
        let mut done = 0;
        let computed: Vec<_> = todo
            .into_iter()
            .take(max_pieces)
            .map(|p| {
                let v = emb.embed(&p.text);
                (p, v)
            })
            .collect();
        for (p, v) in computed {
            st.vecs.put(p.id, p.seq, p.part, p.hash, &v);
            done += 1;
        }
        done
    })
}

#[wasm_bindgen]
pub fn clear_all() {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        st.docs.clear();
        st.vecs.clear();
        st.qcache.clear();
    });
}

#[wasm_bindgen]
pub fn query(q: &str, limit: usize, recent: bool, now_ms: f64, semantic: bool) -> String {
    STATE.with(|s| {
        let mut st = s.borrow_mut();
        let q_trim = q.trim();
        let qv = if semantic && !q_trim.is_empty() {
            if let Some(&cached) = st.qcache.get(q_trim) {
                Some(cached)
            } else if let Some(ref emb) = st.emb {
                let v = emb.embed_query(q_trim);
                if st.qcache.len() >= 200
                    && let Some(first) = st.qcache.keys().next().cloned()
                {
                    st.qcache.remove(&first);
                }
                st.qcache.insert(q_trim.to_string(), v);
                Some(v)
            } else {
                None
            }
        } else {
            None
        };
        let hits = search::search(
            q_trim,
            &st.docs,
            if qv.is_some() { Some(&st.vecs) } else { None },
            qv.as_ref(),
            limit,
            recent,
            now_ms as i64,
        );
        serde_json::to_string(&hits).unwrap_or_else(|_| "[]".into())
    })
}
