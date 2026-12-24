// /models: filter chips (categories + hosting providers) and search over the
// server-rendered cards. Without this file every card shows.
(function () {
    const search = document.getElementById('models-search');
    const chips = [...document.querySelectorAll('.models-chip[data-filter]')];
    const providerChips = [...document.querySelectorAll('.models-provider-chip[data-provider]')];
    const cards = [...document.querySelectorAll('.model-card')];
    const count = document.getElementById('models-count');
    const empty = document.getElementById('models-empty');
    if (!search || cards.length === 0) return;

    const params = new URLSearchParams(location.search);
    let filter = params.get('filter') || '';
    if (!chips.some((c) => c.dataset.filter === filter)) filter = '';
    let provider = params.get('provider') || '';
    if (!providerChips.some((c) => c.dataset.provider === provider)) provider = '';
    search.value = params.get('q') || '';

    const items = cards.map((el) => ({
        el,
        filters: new Set((el.dataset.filters || '').split(' ').filter(Boolean)),
        providers: new Set((el.dataset.providers || '').split(' ').filter(Boolean)),
        // The server includes the full provider list, categories and description.
        model: { _searchLower: el.dataset.search },
        hidden: el.hidden,
    }));
    let urlTimer = null;
    function syncUrl() {
        const url = new URL(location.href);
        filter ? url.searchParams.set('filter', filter) : url.searchParams.delete('filter');
        provider ? url.searchParams.set('provider', provider) : url.searchParams.delete('provider');
        search.value.trim() ? url.searchParams.set('q', search.value.trim()) : url.searchParams.delete('q');
        history.replaceState(null, '', url.pathname + url.search + url.hash);
    }

    function apply(immediateUrl) {
        const query = search.value.trim().toLowerCase();
        let shown = 0;
        for (const item of items) {
            const inFilter = !filter || item.filters.has(filter);
            const inProvider = !provider || item.providers.has(provider);
            const visible = inFilter && inProvider && ModelCatalogSearch.modelMatchesQuery(item.model, query);
            const hidden = !visible;
            if (item.hidden !== hidden) {
                item.hidden = hidden;
                item.el.hidden = hidden;
            }
            if (visible) shown++;
        }
        for (const chip of chips) {
            const on = chip.dataset.filter === filter;
            chip.classList.toggle('models-chip--on', on);
            chip.setAttribute('aria-pressed', String(on));
        }
        for (const chip of providerChips) {
            const on = chip.dataset.provider === provider;
            chip.classList.toggle('models-chip--on', on);
            chip.setAttribute('aria-pressed', String(on));
        }
        empty.hidden = shown > 0;
        count.textContent = filter || provider || query ? `${shown} of ${cards.length} models` : '';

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
    for (const chip of providerChips) {
        chip.addEventListener('click', (event) => {
            event.preventDefault();
            provider = chip.dataset.provider;
            apply(true);
        });
    }
    search.addEventListener('input', () => apply(false));
    apply(true);
})();
