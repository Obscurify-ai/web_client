// Detail pages keep a normal GET form if live suggestions are unavailable.
(() => {
    const form = document.querySelector('.model-lookup');
    const input = form.elements.q;
    const results = form.querySelector('.model-suggestions');
    let catalog;
    async function suggest() {
        const query = input.value.trim().toLowerCase();
        results.hidden = true;
        if (!query) return;
        catalog ??= fetch('/v1/models', { credentials: 'omit' })
            .then(response => response.json())
            .then(({data}) => data.filter(m => !m.decisions).sort(ModelCatalogSearch.newestFirst))
            .catch(() => []);
        const models = await catalog;
        if (document.activeElement !== input || query !== input.value.trim().toLowerCase()) return;
        results.replaceChildren();
        for (const model of models) {
            if (!ModelCatalogSearch.modelMatchesQuery(model, query)) continue;
            const link = document.createElement('a');
            // Match model_slug() in src/web/seo/catalog.rs, including :thinking variants.
            link.href = '/models/' + model.id.toLowerCase().replace(/[^a-z0-9._/-]/g, '-');
            const providers = ModelCatalogSearch.modelProviders(model);
            const name = document.createElement('span');
            name.className = 'model-suggestion-name';
            name.textContent = ModelCatalogSearch.stripProvider(model.name || '', providers) || model.id;
            link.append(name);
            const hostLabel = ModelCatalogSearch.formatProvidersLabel(providers);
            if (hostLabel) {
                const provider = document.createElement('span');
                provider.className = 'model-suggestion-provider';
                provider.textContent = hostLabel;
                link.append(provider);
            }
            results.append(link);
            if (results.childElementCount === 5) break;
        }
        results.hidden = !results.childElementCount;
    }
    input.addEventListener('input', suggest);
    form.addEventListener('focusout', event => {
        if (!form.contains(event.relatedTarget)) results.hidden = true;
    });
    form.addEventListener('keydown', event => {
        if (results.hidden) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            results.hidden = true;
            input.focus();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = event.key === 'ArrowDown'
                ? (event.target === input ? results.firstElementChild : event.target.nextElementSibling)
                : (event.target === input ? results.lastElementChild : event.target.previousElementSibling);
            (next || input).focus();
        }
    });
})();
