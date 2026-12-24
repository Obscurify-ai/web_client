// A send the balance can't cover raises this at once, so nobody has to find the page that fixes
// it: the pop-up holds the account page's Add Credits panel (the same markup,
// templates/partials/add_credits_*.html, and the same script, account-vouchers.js, loaded when
// first needed), "Upgrade" opens the plans (chat-plans.js), and a guest is sent to make an
// account. When the money lands the pop-up closes, the balance refreshes and what was typed is
// back in the box (never sent by itself).
// `outOfCredit(status, body)` says whether a failed send is this kind of refusal; `showOutOfCredit`
// raises the modal. Nothing here ever sends or retries anything.
'use strict';
(function () {
    const DRAFT = 'obscurify_topup_draft';
    const DRAFT_MS = 6 * 60 * 60 * 1000;
    const TOP_UP = '/account#voucherSection';
    const modal = document.getElementById('topup-modal');
    const panel = document.getElementById('voucherSection');   // the Add Credits panel (signed in only)
    const SCRIPTS = ['/static/js/qrcode.min.js?v=1', '/static/js/blind-voucher.js?v=1', '/static/js/account-vouchers.js?v=23'];
    let panelReady = null;

    // The account page's own helpers, as the shared script calls them.
    if (typeof window.authFetch !== 'function') window.authFetch = (url, options) => fetch(url, options);
    if (typeof window.getAuthHeaders !== 'function') window.getAuthHeaders = () => ({ 'Content-Type': 'application/json' });
    window.fetchAccountBalance = window.fetchAccountBalance || refreshBalance;

    function refreshBalance() {
        fetch('/get_user_balance').then((r) => (r.ok ? r.json() : null)).then((b) => {
            if (b && typeof updateLowBalanceBanner === 'function') updateLowBalanceBanner(b.low_balance ? b.spendable_balance : null);
        }).catch(() => {});
        if (typeof window.refreshUsageMeter === 'function') window.refreshUsageMeter();
    }

    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const tag = document.createElement('script');
            tag.src = src;
            tag.onload = resolve;
            tag.onerror = () => reject(new Error('Could not load ' + src));
            document.head.append(tag);
        });
    }

    // The panel's script, once, in order; then it starts on the markup that is already in the page.
    function loadPanel() {
        if (!panelReady) {
            if (window.ObscurifyCheckout && window.ObscurifyCheckout.start) {
                panelReady = Promise.resolve().then(() => window.ObscurifyCheckout.start());
            } else {
                panelReady = SCRIPTS.reduce((p, src) => p.then(() => loadScript(src)), Promise.resolve())
                    .then(() => window.ObscurifyCheckout && window.ObscurifyCheckout.start && window.ObscurifyCheckout.start());
            }
            panelReady.catch(() => { panelReady = null; });
        }
        return panelReady;
    }

    // 'top_up', 'upgrade' or 'signup' for a refusal that credit or a plan ends; '' for any other.
    // The server names the page (`top_up_url`, `upgrade_url`); a 402 without one (a private
    // session's own refusal, said by its app) is for want of money too. A tool VM asking for a
    // lease (`lease_needed`) is answered and retried by the chat, never shown.
    function outOfCredit(status, body) {
        const data = body && typeof body === 'object' ? body : {};
        const err = data.error && typeof data.error === 'object' ? data.error : data;
        if (err.code === 'lease_needed' || data.code === 'lease_needed') return '';
        let action = '';
        if (err.upgrade_url || data.upgrade_url) action = 'upgrade';
        else if (err.top_up_url || data.top_up_url || status === 402) action = 'top_up';
        if (!action && err.code === 'insufficient_quota') action = 'top_up';
        if (!action) return '';
        // A guest has no balance to add to: the account comes first.
        return typeof isLoggedIn !== 'undefined' && !isLoggedIn ? 'signup' : action;
    }

    // The words of the refusal without its link (the button is the link).
    function plain(message, action) {
        let text = String(message || '')
            .replace(/\s*\b(or\s+)?(add credit|add it|change plan)\s+at\s+https?:\/\/\S+/i, '')
            .replace(/\s*https?:\/\/\S+/g, '')
            .trim();
        if (text && !/[.!?]$/.test(text)) text += '.';
        if (action === 'top_up' && !/\badd\b/i.test(text)) text = (text + ' Add credit to keep chatting.').trim();
        return text || 'Account balance is $0.00. Add credit to keep chatting.';
    }

    function keepDraft(text) {
        try { if (text) localStorage.setItem(DRAFT, JSON.stringify({ text: String(text).slice(0, 20000), at: Date.now() })); } catch (_) {}
    }

    // What was being sent when the money ran out, once, for the chat page to put back in the box.
    function takeDraft() {
        try {
            const kept = JSON.parse(localStorage.getItem(DRAFT) || 'null');
            localStorage.removeItem(DRAFT);
            return kept && kept.text && Date.now() - kept.at < DRAFT_MS ? kept.text : '';
        } catch (_) { return ''; }
    }

    let pending = '';

    function close() { if (modal) modal.classList.remove('open'); }

    function showOutOfCredit(action, message, draft) {
        if (!modal) return;
        pending = draft;
        const go = document.getElementById('topup-go');
        const title = document.getElementById('topup-title');
        const label = { top_up: 'Add credit', upgrade: 'Upgrade', signup: 'Create an account' }[action] || 'Add credit';
        title.textContent = label;
        go.textContent = label;
        go.href = action === 'signup' ? '/signup' : TOP_UP;
        // Paying happens right here when the panel is (signed in); the link is for the rest.
        const inline = action === 'top_up' && !!panel;
        if (panel) panel.hidden = !inline;
        go.hidden = inline;
        modal.classList.toggle('topup-paying', inline);
        if (inline) loadPanel().catch(() => { panel.hidden = true; go.hidden = false; });
        go.onclick = () => keepDraft(pending);   // leaving the page: it comes back in the box
        if (action === 'upgrade' && typeof window.openPlans === 'function') {
            go.href = '/account#tierSection';
            go.onclick = (e) => { e.preventDefault(); close(); window.openPlans(); };   // stays in the page
        }
        document.getElementById('topup-text').textContent = plain(message, action);
        modal.classList.add('open');
        if (!inline) go.focus();
    }

    // A send failed: raise the modal when credit or a plan is why. `prompt` is what was being
    // sent, kept for when they come back. True when it was raised.
    function noteSendFailure(status, body, message, prompt) {
        const action = outOfCredit(status, body);
        if (!action || !modal) return false;
        showOutOfCredit(action, message || (body && body.error && body.error.message) || (body && body.error), prompt);
        return true;
    }

    window.outOfCredit = outOfCredit;
    window.noteSendFailure = noteSendFailure;
    window.showOutOfCredit = showOutOfCredit;
    window.takeTopUpDraft = takeDraft;
    // The money landed (card at once, crypto when it confirms, a voucher when it's added): the
    // pop-up closes, the balance shows it, and what was typed is back in the box.
    document.addEventListener('obscurify:credit-added', () => {
        refreshBalance();
        if (window.PrivateSessions && PrivateSessions.moneyAdded) PrivateSessions.moneyAdded();
        if (!modal || !modal.classList.contains('open')) return;
        close();
        const text = pending || takeDraft();
        pending = '';
        if (text && typeof landingPromptInput !== 'undefined') {
            const box = [typeof promptInput !== 'undefined' ? promptInput : null, landingPromptInput].find((e) => e && e.offsetParent !== null) || landingPromptInput;
            box.textContent = text;   // plain text, never parsed as HTML
            box.focus();
        }
    });
    // The low-balance notice's "Add credit" opens the same pop-up.
    document.addEventListener('click', (e) => {
        const link = e.target.closest && e.target.closest('.low-balance-topup');
        if (!link || !modal) return;
        e.preventDefault();
        showOutOfCredit(outOfCredit(402, {}) || 'top_up', 'Account balance is $0.00. Add credit to keep chatting.', '');
    });
    if (!modal) return;
    document.getElementById('topup-close').addEventListener('click', close);
    document.getElementById('topup-dismiss').addEventListener('click', close);
    modal.querySelector('.modal-overlay').addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('open')) close(); });
    if (panel) {
        const startPanel = () => { void loadPanel(); };
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startPanel, { once: true });
        else startPanel();
    }
})();
