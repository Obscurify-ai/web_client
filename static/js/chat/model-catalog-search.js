// Shared search and provider-label helpers for web chat, Telegram, and /models.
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

    function slugNormalize(value) {
        return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function hostMatchesParenItem(item, host) {
        const a = String(item || '').trim();
        const b = String(host || '').trim();
        if (!a || !b) {
            return false;
        }
        if (a.toLowerCase() === b.toLowerCase()) {
            return true;
        }
        const aSlug = slugNormalize(a);
        const bSlug = slugNormalize(b);
        if (aSlug && aSlug === bSlug) {
            return true;
        }
        const words = b.split(/\s+/);
        return a.length >= 4 && words.length >= 2 && words[0].toLowerCase() === a.toLowerCase();
    }

    function splitFlatTrailingParen(s) {
        if (!s.endsWith(')')) {
            return null;
        }
        const idx = s.lastIndexOf(' (');
        if (idx === -1) {
            return null;
        }
        const inner = s.slice(idx + 2, -1);
        if (inner.includes('(') || inner.includes(')')) {
            return null;
        }
        return { before: s.slice(0, idx), inner };
    }

    function stripProvider(modelName, providers) {
        let rest = String(modelName || '');
        if (rest.includes(': ')) {
            rest = rest.split(': ').slice(1).join(': ');
        }
        rest = rest.trim();
        const hosts = Array.isArray(providers)
            ? providers.map((p) => String(p || '').trim()).filter(Boolean)
            : [];
        if (hosts.length === 0) {
            return rest;
        }
        for (const host of hosts) {
            const bySuffix = ` by ${host}`;
            if (rest.toLowerCase().endsWith(bySuffix.toLowerCase())) {
                rest = rest.slice(0, rest.length - bySuffix.length).trimEnd();
            }
        }
        for (const host of hosts) {
            const exactParen = ` (${host})`;
            if (rest.toLowerCase().endsWith(exactParen.toLowerCase())) {
                return rest.slice(0, rest.length - exactParen.length).trimEnd();
            }
        }
        const split = splitFlatTrailingParen(rest);
        if (split) {
            let removed = false;
            const remaining = [];
            for (const item of split.inner.split(',').map((s) => s.trim()).filter(Boolean)) {
                if (hosts.some((host) => hostMatchesParenItem(item, host))) {
                    removed = true;
                } else {
                    remaining.push(item);
                }
            }
            if (removed) {
                return remaining.length === 0
                    ? split.before.trimEnd()
                    : `${split.before.trimEnd()} (${remaining.join(', ')})`;
            }
        }
        return rest;
    }

    function formatProvidersLabel(providers) {
        if (!Array.isArray(providers) || providers.length === 0) {
            return '';
        }
        if (providers.length === 1) {
            return providers[0];
        }
        if (providers.length === 2) {
            return `${providers[0]}, ${providers[1]}`;
        }
        return `${providers[0]}, ${providers[1]} +${providers.length - 2}`;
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
    return {
        extractProvider,
        modelProviders,
        stripProvider,
        formatProvidersLabel,
        modelMatchesQuery,
        newestFirst
    };
})();

if (typeof module !== 'undefined' && module.exports) {
    module.exports = ModelCatalogSearch;
}
