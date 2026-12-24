// Shared search rules for the web chat and Telegram model pickers.
const ModelCatalogSearch = (() => {
    function extractProvider(modelName) {
        if (modelName.includes(': ')) {
            return modelName.split(': ')[0];
        }
        return '';
    }

    function modelProviders(model) {
        if (!model) {
            return [];
        }
        if (Array.isArray(model.providers)) {
            return model.providers.filter(Boolean);
        }
        const fallback = extractProvider(model.name || '');
        return fallback ? [fallback] : [];
    }

    function modelMatchesQuery(model, query) {
        if (!query) {
            return true;
        }
        const providersText = modelProviders(model).join(' ');
        const hay = model._searchLower || (model._searchLower = `${model.name} ${model.id} ${providersText}`.toLowerCase());
        return query.split(/\s+/).every((word) => hay.includes(word));
    }

    /// Newest first (`created`, when the model was first listed), then by name;
    /// models with no date go last.
    function newestFirst(a, b) {
        return (Number(b.created) || 0) - (Number(a.created) || 0) || (a.name || a.id).localeCompare(b.name || b.id);
    }
    return { extractProvider, modelProviders, modelMatchesQuery, newestFirst };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = ModelCatalogSearch;
}
