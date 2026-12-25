// Plans in the chat: the sidebar shows the account's plan, and "Upgrade" (or the plan
// itself) opens a picker that changes it with /change_tier, paid from the balance, as the
// Account page does. A model the plan doesn't include points here too.
'use strict';
(function () {
    const modal = document.getElementById('plans-modal');
    if (!modal || !isLoggedIn) return;
    const list = document.getElementById('plans-list');
    const message = document.getElementById('plans-message');
    const balanceEl = document.getElementById('plans-balance');
    const RANK = { pay_as_you_go: 0, casual: 1, pro: 2, dev: 3, max: 4 };
    const NAME = { pay_as_you_go: 'Pay as you go', casual: 'Basic', pro: 'Pro', dev: 'Dev', max: 'Max' };
    const usd = (n) => '$' + Number(n || 0).toFixed(2);
    let current = (document.getElementById('plan-status') || {}).dataset?.plan || 'pay_as_you_go';
    let balance = 0;
    let onAnnual = false;
    let paidUntil = null;
    // A cheaper plan chosen this month that takes over at renewal: { at, name }
    let switching = null;
    let billing = 'monthly';
    let lastTiers = [];
    let loadedAt = 0;
    let inflight = null;
    const longDate = (iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

    function pointsFor(t) {
        if (Array.isArray(t.points) && t.points.length) return t.points;
        if (t.tier === 'max' || t.tier === 'dev' || t.tier === 'pro') {
            const points = ['Every model, including uncensored', 'API access', `${usd(t.included_credit)} of usage included each month`];
            if (t.tier === 'dev') points.push('High queue priority');
            if (t.tier === 'max') points.push('Highest queue priority');
            return points;
        }
        if (t.tier === 'casual') return ['Frontier models', 'Encrypted chat sync', `${usd(t.included_credit)} of usage included each month`];
        return ['No monthly fee', 'Anonymous account', 'Pay only for what you use'];
    }

    // "2 months free", "save 5%", or "" when yearly costs as much as twelve months.
    function saving(t) {
        const full = t.monthly_fee * 12;
        if (!t.yearly || t.annual_fee >= full) return '';
        const months = (full - t.annual_fee) / t.monthly_fee;
        if (Math.abs(months - Math.round(months)) < 0.001) {
            const n = Math.round(months);
            return `${n} month${n === 1 ? '' : 's'} free`;
        }
        return `save ${Math.round(100 * (1 - t.annual_fee / full))}%`;
    }

    function say(text, isError, link) {
        message.replaceChildren(document.createTextNode(text));
        if (link) {
            const a = document.createElement('a');
            a.href = link.href;
            a.textContent = link.text;
            message.append(' ', a);
        }
        message.classList.toggle('error', !!isError);
        message.hidden = false;
    }

    function render(tiers) {
        lastTiers = tiers;
        // /pricing has the plans everyone sees; not this account's, when they're its own.
        document.querySelectorAll('.plans-note a[href="/pricing"]').forEach((a) => { a.hidden = tiers.some((t) => t.own_words); });
        tiers.forEach((t) => { if (t.name) NAME[t.tier] = t.name; });
        // Each plan has its own yearly price, or none: the toggle says what yearly saves
        // when every plan saves the same, and goes when no plan can be paid yearly.
        const paid = tiers.filter((t) => t.monthly_fee > 0);
        const savings = [...new Set(paid.filter((t) => t.yearly).map((t) => saving(t)))];
        const toggle = document.getElementById('plans-billing');
        if (toggle) {
            // (its CSS sets display, so hidden alone wouldn't hide it)
            toggle.style.display = !paid.some((t) => t.yearly) && !onAnnual ? 'none' : '';
            const note = toggle.querySelector('[data-billing="annual"] span');
            if (note) note.textContent = savings.length === 1 ? savings[0] : '';
        }
        modal.querySelectorAll('.plans-billing-option').forEach((b) => {
            b.classList.toggle('active', b.dataset.billing === billing);
            b.setAttribute('aria-pressed', b.dataset.billing === billing ? 'true' : 'false');
        });
        list.replaceChildren();
        tiers.forEach((t) => {
            if (t.tier === 'casual' || t.tier === 'dev') {
                const heading = document.createElement('div');
                heading.className = 'plans-group-heading';
                heading.style.cssText = 'color: var(--primary-color, #00d97e); font-size: 0.78rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; margin: 10px 0 2px;';
                heading.textContent = t.tier === 'casual' ? 'For chat' : 'For agents and coding tools';
                list.append(heading);
            }
            const card = document.createElement('div');
            card.className = 'plan-card' + (t.tier === current ? ' current' : '');
            card.dataset.tier = t.tier;
            const head = document.createElement('div');
            head.className = 'plan-head';
            head.innerHTML = '<span class="plan-name"></span><span class="plan-price"></span>';
            head.querySelector('.plan-name').textContent = NAME[t.tier] || t.tier;
            const yearly = billing === 'annual' && t.monthly_fee > 0 && t.yearly;
            head.querySelector('.plan-price').textContent = t.monthly_fee <= 0 ? 'Free'
                : yearly ? usd(t.annual_fee) + '/yr'
                : usd(t.monthly_fee) + '/mo' + (billing === 'annual' ? ' (monthly only)' : '');
            const ul = document.createElement('ul');
            ul.className = 'plan-points';
            pointsFor(t).forEach((pt) => {
                const li = document.createElement('li');
                li.textContent = pt;
                ul.append(li);
            });
            card.append(head, ul);
            if (t.terms) {
                const termsEl = document.createElement('p');
                termsEl.className = 'plan-terms';
                termsEl.textContent = t.terms;
                card.append(termsEl);
            }
            const moveToYearly = t.tier === current && yearly && !onAnnual;
            if (t.tier === current && !moveToYearly) {
                const badge = document.createElement('span');
                badge.className = 'plan-current';
                badge.textContent = onAnnual ? `Your plan, paid through ${longDate(paidUntil)}`
                    : switching ? `Your plan until ${longDate(switching.at)}, then ${switching.name}` : 'Your plan';
                card.append(badge);
                if (switching) {
                    // A move down waits for the month paid for: picking this plan again keeps it.
                    const keep = document.createElement('button');
                    keep.type = 'button';
                    keep.className = 'sidebar-btn sidebar-btn-primary';
                    keep.textContent = 'Keep ' + (NAME[t.tier] || t.tier);
                    keep.addEventListener('click', () => change(t, keep, 'monthly'));
                    card.append(keep);
                }
            } else {
                const up = (RANK[t.tier] || 0) > (RANK[current] || 0);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'sidebar-btn ' + (up || moveToYearly ? 'sidebar-btn-primary' : 'sidebar-btn-secondary');
                btn.textContent = moveToYearly ? 'Pay yearly'
                    : up ? 'Upgrade to ' + NAME[t.tier] : 'Switch to ' + NAME[t.tier];
                btn.addEventListener('click', () => confirm(t, up || moveToYearly, card));
                card.append(btn);
            }
            list.append(card);
        });
    }

    // The server works out the amounts: a yearly plan can net a refund against a new charge.
    async function preview(t, chosen) {
        const r = await fetch('/change_tier', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tier: t.tier, payment_method: 'balance', billing: chosen, plan_id: t.plan_id, preview: true }),
        });
        const data = await r.json().catch(() => ({}));
        return r.ok && !data.error ? data : { short: r.status === 402 };
    }

    // The account page's payment form, already paying for this plan (card first;
    // crypto one tap away). Omit monthly billing so eligible accounts enter the term test.
    function checkoutUrl(t, chosen) {
        const term = chosen === 'annual' ? '&billing=annual' : '';
        return `/account?plan=${encodeURIComponent(t.tier)}${term}&pay=card#tierSection`;
    }

    async function confirm(t, up, card) {
        list.querySelectorAll('.plan-confirm').forEach((el) => el.remove());
        message.hidden = true;
        const chosen = billing === 'annual' && t.monthly_fee > 0 && t.yearly ? 'annual' : 'monthly';
        const quote = await preview(t, chosen);
        const box = document.createElement('div');
        box.className = 'plan-confirm';
        const p = document.createElement('p');
        if (quote.short) {
            // Too little on the balance: straight to paying for the plan.
            location.href = checkoutUrl(t, chosen);
            return;
        }
        if (quote.short !== undefined) {
            p.textContent = 'Could not work out the price. Try again.';
            box.append(p);
            card.append(box);
            return;
        }
        const charged = Number(quote.charged || 0);
        const refunded = Number(quote.refunded || 0);
        const credited = Number(quote.credited || 0);
        const paid = credited > 0 ? ` That's ${usd(t.annual_fee)} less the ${usd(credited)} you paid this month.` : '';
        const back = refunded > 0 ? ` ${usd(refunded)} unused goes back to your balance.` : '';
        const off = credited > 0 ? ` ${usd(credited)} unused from your plan comes off.` : '';
        if (quote.switches_at) {
            p.textContent = `Switch to ${NAME[t.tier]} on ${longDate(quote.switches_at)}? You keep ${NAME[current] || 'your plan'} until then. Nothing is charged or refunded.`;
        } else if (chosen === 'annual') {
            p.textContent = `Pay ${usd(charged)} from your balance (${usd(balance)}) for a year of ${NAME[t.tier]}, through ${longDate(quote.plan_paid_until)}?${paid}${back} After that it renews monthly while your balance covers it.`;
        } else if (charged > 0) {
            p.textContent = `Pay ${usd(charged)} from your balance (${usd(balance)}) for ${NAME[t.tier]}?${off}${back} It renews monthly while your balance covers it.`;
        } else {
            p.textContent = `Switch to ${NAME[t.tier]}? Your current plan ends now.${off}${back}`;
        }
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'sidebar-btn sidebar-btn-primary';
        go.textContent = charged > 0 ? 'Pay ' + usd(charged) : 'Switch';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'sidebar-btn sidebar-btn-secondary';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => box.remove());
        go.addEventListener('click', () => change(t, go, chosen));
        const row = document.createElement('div');
        row.className = 'plan-confirm-actions';
        row.append(cancel, go);
        box.append(p, row);
        card.append(box);
    }

    async function change(t, btn, chosen) {
        btn.disabled = true;
        btn.textContent = 'Changing…';
        try {
            const r = await fetch('/change_tier', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ tier: t.tier, payment_method: 'balance', billing: chosen, plan_id: t.plan_id }),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok || data.error) {
                const err = typeof data.error === 'string' ? data.error : (data.error && data.error.message) || data.message || 'The plan could not be changed.';
                if (r.status === 402) {
                    location.href = checkoutUrl(t, chosen);
                    return;
                }
                say(err, true);
                btn.disabled = false;
                btn.textContent = 'Try again';
                return;
            }
            if (window.ObscurifyFunnel && window.ObscurifyFunnel.plan) window.ObscurifyFunnel.plan(t.tier, data.charged);
            say(data.switches_at || t.tier === current ? data.message : `You're on ${NAME[t.tier]} now.`);
            // The page knows which models the plan unlocks: load it again.
            setTimeout(() => location.reload(), 1200);
        } catch (_) {
            say('Could not reach Obscurify. Check your connection.', true);
            btn.disabled = false;
            btn.textContent = 'Try again';
        }
    }

    function refreshPlans() {
        if (inflight) return inflight;
        inflight = Promise.all([
            fetch('/available_tiers').then((r) => r.json()),
            fetch('/account_tier').then((r) => r.json()),
            fetch('/get_user_balance').then((r) => r.json()),
        ]).then(([tiers, tier, bal]) => {
            if (tier && tier.tier) current = tier.tier;
            onAnnual = !!(tier && (tier.billing === 'annual' || tier.billing === 'quarterly'));
            paidUntil = tier && tier.plan_paid_until;
            switching = tier && tier.switches_at ? { at: tier.switches_at, name: tier.switches_to_name || NAME[tier.switches_to] || tier.switches_to } : null;
            if (tier && tier.billing === 'annual') billing = 'annual';
            balance = Number((bal && bal.balance) || 0);
            balanceEl.textContent = 'Balance: ' + usd(balance);
            render((tiers && tiers.tiers) || []);
            loadedAt = Date.now();
        }).finally(() => {
            inflight = null;
        });
        return inflight;
    }

    async function open() {
        message.hidden = true;
        modal.classList.add('open');
        if (typeof closeSidebar === 'function' && window.innerWidth < 900) closeSidebar();
        try {
            if (!loadedAt) {
                await refreshPlans();
            } else if (Date.now() - loadedAt > 15000) {
                refreshPlans().catch(() => {});
            }
        } catch (_) {
            if (!lastTiers.length) {
                list.replaceChildren();
                say('Could not load the plans. Check your connection.', true);
            }
        }
    }

    function close() { modal.classList.remove('open'); }

    window.openPlans = open;
    modal.querySelectorAll('.plans-billing-option').forEach((b) => b.addEventListener('click', () => {
        billing = b.dataset.billing;
        message.hidden = true;
        render(lastTiers);
    }));
    document.getElementById('plans-modal-close').addEventListener('click', close);
    modal.querySelector('.modal-overlay').addEventListener('click', close);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('open')) close(); });
    document.addEventListener('click', (e) => {
        const trigger = e.target.closest('#upgrade-btn, #plan-status, .open-plans');
        if (!trigger) return;
        e.preventDefault();
        open();
    });
    window.__plansModalReady = true;
    document.addEventListener('obscurify:credit-added', () => { refreshPlans().catch(() => {}); });
    const preloadPlans = () => { refreshPlans().catch(() => {}); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', preloadPlans, { once: true });
    else preloadPlans();
})();
