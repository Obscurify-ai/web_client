// /models: filter chips and search over the server-rendered cards. Without this file every
// card shows and the chips are plain links (/models?filter=<key>) the server ignores.
(function () {
    const search = document.getElementById('models-search');
    const chips = [...document.querySelectorAll('.models-chip')];
    const cards = [...document.querySelectorAll('.model-card')];
    const groups = [...document.querySelectorAll('.models-group')];
    const count = document.getElementById('models-count');
    const empty = document.getElementById('models-empty');
    if (!search || cards.length === 0) return;

    const params = new URLSearchParams(location.search);
    let filter = params.get('filter') || '';
    if (!chips.some((c) => c.dataset.filter === filter)) filter = '';
    search.value = params.get('q') || '';

    const items = cards.map((el) => ({
        el,
        filters: new Set((el.dataset.filters || '').split(' ').filter(Boolean)),
        search: el.dataset.search || '',
        hidden: el.hidden,
    }));
    const itemByEl = new Map(items.map((item) => [item.el, item]));
    const groupData = groups.map((el) => ({
        el,
        items: [...el.querySelectorAll('.model-card')].map((card) => itemByEl.get(card)).filter(Boolean),
        hidden: el.hidden,
    }));
    let urlTimer = null;
    function syncUrl() {
        const url = new URL(location.href);
        filter ? url.searchParams.set('filter', filter) : url.searchParams.delete('filter');
        search.value.trim() ? url.searchParams.set('q', search.value.trim()) : url.searchParams.delete('q');
        history.replaceState(null, '', url.pathname + url.search + url.hash);
    }

    function apply(immediateUrl) {
        const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
        let shown = 0;
        for (const item of items) {
            const inFilter = !filter || item.filters.has(filter);
            const visible = inFilter && words.every((w) => item.search.includes(w));
            const hidden = !visible;
            if (item.hidden !== hidden) {
                item.hidden = hidden;
                item.el.hidden = hidden;
            }
            if (visible) shown++;
        }
        for (const group of groupData) {
            const anyVisible = group.items.some((item) => !item.hidden);
            const hidden = !anyVisible;
            if (group.hidden !== hidden) {
                group.hidden = hidden;
                group.el.hidden = hidden;
            }
        }
        for (const chip of chips) {
            const on = chip.dataset.filter === filter;
            chip.classList.toggle('models-chip--on', on);
            chip.setAttribute('aria-pressed', String(on));
        }
        empty.hidden = shown > 0;
        count.textContent = filter || words.length ? `${shown} of ${cards.length} models` : '';

        if (urlTimer !== null) clearTimeout(urlTimer);
        if (immediateUrl) {
            urlTimer = null;
            syncUrl();
        } else {
            urlTimer = setTimeout(() => { urlTimer = null; syncUrl(); }, 150);
        }
    }

    for (const chip of chips) {
        chip.addEventListener('click', (event) => {
            event.preventDefault();
            filter = chip.dataset.filter;
            apply(true);
        });
    }
    search.addEventListener('input', () => apply(false));
    apply(true);
})();
