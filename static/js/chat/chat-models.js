// chat-models.js — Cloud model catalog: fetches /models, /frontier_models,
// /uncensored_models; computes per-model access restrictions (login/upgrade);
// manages favorite-model preferences (localStorage + cookie fallback);
// builds the provider-filter + model-select dropdowns; keeps the prompt
// placeholder in sync with the chosen model.

const { extractProvider, modelProviders, modelMatchesQuery, newestFirst } =
    typeof module !== 'undefined' && module.exports ? require('./model-catalog-search') : ModelCatalogSearch;

async function fetchUncensoredModels(config) {
    try {
        const endpoint = config.api.uncensoredModelsEndpoint || "/uncensored_models";
        const response = await fetch(config.api.baseUrl + endpoint);
        const data = await response.json();
        return data.uncensored_models || [];
    } catch (error) {
        console.error('Error fetching uncensored models:', error);
        return [];
    }
}

function isPaidModel(model) {
    if (typeof model?.is_free === 'boolean') return !model.is_free;
    return ['prompt', 'completion', 'request', 'image', 'audio', 'audio_output', 'image_output']
        .some(key => Number(model?.pricing?.[key]) > 0);
}

function escapeRegexLiteral(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const _patternRegexCache = new Map();

function matchesModelPattern(modelId, pattern) {
    if (typeof pattern !== 'string') {
        return false;
    }

    const trimmed = pattern.trim();
    if (!trimmed) {
        return false;
    }

    if (!trimmed.includes('*')) {
        return modelId === trimmed;
    }

    let re = _patternRegexCache.get(trimmed);
    if (!re) {
        const regexSource = '^' + trimmed.split('*').map(escapeRegexLiteral).join('.*') + '$';
        re = new RegExp(regexSource);
        _patternRegexCache.set(trimmed, re);
    }
    return re.test(modelId);
}

function modelMatchesAnyPattern(modelId, patterns) {
    if (!Array.isArray(patterns)) {
        return false;
    }
    return patterns.some((pattern) => matchesModelPattern(modelId, pattern));
}

function getModelRestriction(model, access, restrictions) {
    if (!access.loggedIn && isPaidModel(model) && !isGuestModel(model)) {
        return 'login';
    }

    if (!access.canAccessFrontierModels && modelMatchesAnyPattern(model.id, restrictions.frontierModels)) {
        return 'upgrade';
    }

    if (!access.canAccessUncensoredModels && modelMatchesAnyPattern(model.id, restrictions.uncensoredModels)) {
        return 'upgrade';
    }

    return null;
}

// Cached model data for provider filtering
let _allModels = [];
let _modelRestrictions = {};
let _modelsRev = 0;
let _renderedPickerKey = '';
let _renderedProviderKey = '';
const FAVORITE_MODELS_STORAGE_KEY = 'obscurify_favorite_models';
const FAVORITE_MODELS_COOKIE_NAME = 'obscurify_favorite_models';
const MAX_FAVORITE_MODEL_LENGTH = 200;
const MAX_FAVORITE_COOKIE_BYTES = 3800;
/// Pseudo-provider for the zero-priced models. Anonymous and free-tier callers
/// land here by default, because most providers only hold models they cannot run.
const FREE_CATEGORY = 'Free';

/// "Cheap" is a paid model you can run a lot of: at most $0.50 per million output
/// tokens and $0.25 per million input tokens. Free models count as cheap too.
const CHEAP_COMPLETION_PER_TOKEN = 0.0000005;
const CHEAP_PROMPT_PER_TOKEN = 0.00000025;

/// Categories the server tags models with (`categories` in /v1/models,
/// src/services/model_categories.rs), in display order after Frontier: how
/// privately a model runs, then what it's made for. Roleplay keeps its older
/// place in the list.
const SPECIALIST_CATEGORIES = [
    'Zero retention',
    'TEE',
    'Writing',
    'Security',
    'Legal',
    'Translation',
    'Languages',
    'Code tools',
    'Documents'
];

/// Labels shown on a model's row for how privately it runs.
function privacyLabels(model) {
    const labels = [];
    if (modelInCategory(model, 'Zero retention')) {
        labels.push({ text: 'ZDR', title: 'Zero data retention: no provider that may serve this model keeps your prompts or answers' });
    }
    if (modelInCategory(model, 'TEE')) {
        labels.push({ text: 'TEE', title: 'Runs in a trusted execution environment: sealed hardware the host cannot read' });
    }
    return labels;
}

function modelInCategory(model, category) {
    return Array.isArray(model?.categories) && model.categories.includes(category);
}

/// Models that expose a reasoning/thinking mode.
const REASONING_PATTERNS = ['*thinking*', '*reasoning*', '*deepseek-r1*', '*-r1-*', '*magistral*'];

/// The model guests chat with (DEFAULT_FREE_MODEL). It is often a paid model
/// that Obscurify pays for, so it is free only for visitors who aren't signed in.
function isGuestModel(model) {
    const loggedIn = typeof isLoggedIn !== 'undefined' ? isLoggedIn : false;
    const guestModelId = typeof defaultFreeModel !== 'undefined' ? defaultFreeModel : '';
    return !loggedIn && Boolean(guestModelId) && model?.id === guestModelId;
}

/// Free means zero-priced, or the guest model for guests: the same rule the
/// anonymous endpoint enforces.
function isFreeModel(model) {
    return !isPaidModel(model) || isGuestModel(model);
}

function isCheapModel(model) {
    if (isFreeModel(model)) {
        return true;
    }
    const pricing = (model && model.pricing) || {};
    const prompt = Number(pricing.prompt) || 0;
    const completion = Number(pricing.completion) || 0;
    return !Number(pricing.request) && (prompt > 0 || completion > 0)
        && completion <= CHEAP_COMPLETION_PER_TOKEN && prompt <= CHEAP_PROMPT_PER_TOKEN;
}

/// Frontier/uncensored membership comes from the API pattern lists, filled in by
/// fetchAndPopulateModels. Reasoning/roleplay/cheap are computed locally.
let _frontierPatterns = [];
let _uncensoredPatterns = [];

/// Every category offered by the filter, in display order. Favorites leads,
/// because it is the user's own shortlist. `match` receives the model and a
/// context of {favoriteSet, frontierPatterns, uncensoredPatterns}.
const CATEGORY_DEFINITIONS = [
    {
        value: 'Favorites',
        label: 'Favorites',
        match: (model, context) => Boolean(context.favoriteSet && context.favoriteSet.has(model.id))
    },
    { value: '', label: 'All models', match: () => true },
    { value: FREE_CATEGORY, label: FREE_CATEGORY, match: (model) => isFreeModel(model) },
    { value: 'Cheap', label: 'Cheap', match: (model) => isCheapModel(model) },
    {
        value: 'Reasoning',
        label: 'Reasoning',
        match: (model) => typeof model._isReasoning === 'boolean'
            ? model._isReasoning
            : modelMatchesAnyPattern(model.id, REASONING_PATTERNS)
    },
    {
        value: 'Uncensored',
        label: 'Uncensored',
        match: (model, context) => (typeof model._isUncensored === 'boolean' && context.uncensoredPatterns === _uncensoredPatterns)
            ? model._isUncensored
            : modelMatchesAnyPattern(model.id, context.uncensoredPatterns || [])
    },
    {
        value: 'Roleplay',
        label: 'Roleplay',
        match: (model) => modelInCategory(model, 'Roleplay')
    },
    {
        value: 'Frontier',
        label: 'Frontier',
        match: (model, context) => (typeof model._isFrontier === 'boolean' && context.frontierPatterns === _frontierPatterns)
            ? model._isFrontier
            : modelMatchesAnyPattern(model.id, context.frontierPatterns || [])
    },
    ...SPECIALIST_CATEGORIES.map((category) => ({
        value: category,
        label: category,
        match: (model) => modelInCategory(model, category)
    }))
];

function isCategoryFilter(value) {
    return CATEGORY_DEFINITIONS.some((definition) => definition.value === value);
}

function categoryContext(favoriteIds) {
    const favorites = Array.isArray(favoriteIds)
        ? favoriteIds
        : getAvailableFavoriteModelIds();
    return {
        favoriteSet: new Set(favorites),
        frontierPatterns: _frontierPatterns,
        uncensoredPatterns: _uncensoredPatterns,
        isAvailable: (model) => !isModelLocked(model)
    };
}

/// Can this visitor use the model now, without signing up or upgrading?
function isModelAvailable(model) {
    return !_modelRestrictions[model.id];
}

/// Does it take an account or a plan to use? (A model that is only unavailable right now keeps
/// its place in the lists, greyed out.)
function isModelLocked(model) {
    const restriction = _modelRestrictions[model.id];
    return Boolean(restriction) && restriction !== 'unavailable';
}

const RESTRICTION_LABELS = { login: 'Sign up', upgrade: 'Upgrade', unavailable: 'Unavailable', missing: 'Offline' };

/// `available: false` in the model list: the supplier can't answer right now.
function applyAvailability() {
    _allModels.forEach((model) => {
        if (model.available === false) {
            _modelRestrictions[model.id] = _modelRestrictions[model.id] || 'unavailable';
        } else if (_modelRestrictions[model.id] === 'unavailable') {
            delete _modelRestrictions[model.id];
        }
    });
}

const AVAILABILITY_MAX_AGE_MS = 30000;
let _availabilityCheckedAt = 0;

/// Opening the picker asks again which models can answer, so a model greys out (or comes back)
/// without a page reload. The chosen model is never changed by this.
async function refreshAvailability() {
    if (_allModels.length === 0 || Date.now() - _availabilityCheckedAt < AVAILABILITY_MAX_AGE_MS) {
        return;
    }
    _availabilityCheckedAt = Date.now();
    try {
        const config = getConfig();
        const response = await fetch(config.api.baseUrl + config.api.modelsEndpoint);
        if (!response.ok) {
            return;
        }
        const available = new Map((await response.json()).data.map((m) => [m.id, m.available !== false]));
        let changed = false;
        _allModels.forEach((model) => {
            const now = available.get(model.id) !== false;
            if ((model.available !== false) !== now) {
                model.available = now;
                changed = true;
            }
        });
        if (!changed) {
            return;
        }
        applyAvailability();
        _modelsRev += 1;
        _renderedPickerKey = '';
        _renderedProviderKey = '';
        _allModels.forEach((model) => {
            const option = modelSelect.querySelector(`option[value="${CSS.escape(model.id)}"]`);
            if (!option) return;
            const restriction = _modelRestrictions[model.id];
            option.disabled = Boolean(restriction);
            option.textContent = restriction ? `${model.name} (${RESTRICTION_LABELS[restriction]})` : model.name;
        });
        renderModelPicker();
    } catch (_) {
        // The list already shown stays.
    }
}

/// Heading for the models (or categories) a visitor can't use yet, which are
/// listed last so the usable ones are easy to find.
function lockedGroupTitle(models) {
    return models.some((model) => _modelRestrictions[model.id] === 'login')
        ? 'Sign up to use'
        : 'Upgrade to use';
}

/// Does this model belong to this category filter?
function modelMatchesCategory(model, category, context) {
    const ctx = context || categoryContext();
    const definition = CATEGORY_DEFINITIONS.find((entry) => entry.value === category);
    return definition ? definition.match(model, ctx) : false;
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

function formatHostSuffix(modelName, host) {
    const trimmedHost = String(host || '').trim();
    let rest = String(modelName || '');
    if (rest.includes(': ')) {
        rest = rest.split(': ').slice(1).join(': ');
    }
    rest = rest.trim();
    if (!trimmedHost || !rest) {
        return rest;
    }
    const bySuffix = ` by ${trimmedHost}`;
    if (rest.toLowerCase().endsWith(bySuffix.toLowerCase())) {
        rest = rest.slice(0, rest.length - bySuffix.length).trimEnd();
    }
    const exactParen = ` (${trimmedHost})`;
    if (rest.toLowerCase().endsWith(exactParen.toLowerCase())) {
        return `${rest.slice(0, rest.length - exactParen.length).trimEnd()} (${trimmedHost})`;
    }
    const split = splitFlatTrailingParen(rest);
    if (split) {
        const items = split.inner.split(',').map((item) => item.trim()).filter(Boolean);
        if (items.some((item) => hostMatchesParenItem(item, trimmedHost))) {
            const rebuilt = [];
            for (const item of items) {
                const next = hostMatchesParenItem(item, trimmedHost) ? trimmedHost : item;
                if (!rebuilt.some((existing) => existing.toLowerCase() === next.toLowerCase())) {
                    rebuilt.push(next);
                }
            }
            return `${split.before.trimEnd()} (${rebuilt.join(', ')})`;
        }
    }
    return `${rest} (${trimmedHost})`;
}

function stripProvider(modelName, providers) {
    let rest = String(modelName || '');
    if (rest.includes(': ')) {
        rest = rest.split(': ').slice(1).join(': ');
    }
    rest = rest.trim();
    if (!Array.isArray(providers) || providers.length !== 1) {
        return rest;
    }
    const host = String(providers[0] || '').trim();
    if (!host) {
        return rest;
    }
    const exactParen = ` (${host})`;
    if (rest.toLowerCase().endsWith(exactParen.toLowerCase())) {
        return rest.slice(0, rest.length - exactParen.length).trimEnd();
    }
    const split = splitFlatTrailingParen(rest);
    if (split) {
        let removed = false;
        const remaining = [];
        for (const item of split.inner.split(',').map((s) => s.trim()).filter(Boolean)) {
            if (hostMatchesParenItem(item, host)) {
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

function resolveFailoverSelection(servedBy, allModels, currentModel, currentFilter, context) {
    if (!servedBy || !servedBy.failed_over) {
        return {
            model: currentModel || '',
            provider: (servedBy && servedBy.provider) || '',
            nextFilter: currentFilter || '',
            nextProviders: [],
        };
    }
    const targetModel = servedBy.model || currentModel || '';
    const rawProvider = typeof servedBy.provider === 'string' ? servedBy.provider.trim() : '';
    const nextProviders = rawProvider
        ? [rawProvider]
        : (Array.isArray(servedBy.providers) ? servedBy.providers.map((p) => String(p || '').trim()).filter(Boolean) : []);
    const resolvedProvider = rawProvider || (nextProviders.length === 1 ? nextProviders[0] : (nextProviders[0] || ''));

    let nextFilter = currentFilter || '';
    const targetEntry = Array.isArray(allModels) ? allModels.find((m) => m.id === targetModel) : null;
    if (nextFilter) {
        if (isCategoryFilter(nextFilter)) {
            if (targetEntry && !modelMatchesCategory(targetEntry, nextFilter, context || categoryContext())) {
                nextFilter = '';
            }
        } else if (nextProviders.length > 0 && !nextProviders.includes(nextFilter)) {
            nextFilter = rawProvider || (nextProviders.length === 1 ? nextProviders[0] : '');
        }
    }

    return {
        model: targetModel,
        provider: resolvedProvider,
        nextFilter,
        nextProviders,
    };
}

function applyFailoverSelection(servedBy) {
    if (!servedBy || !servedBy.failed_over) {
        return { model: typeof modelSelect !== 'undefined' && modelSelect ? modelSelect.value : '', provider: '' };
    }
    const providerSelect = typeof document !== 'undefined' ? document.getElementById('provider-select') : null;
    const currentModel = typeof modelSelect !== 'undefined' && modelSelect ? modelSelect.value : '';
    const currentFilter = providerSelect ? providerSelect.value : '';
    const plan = resolveFailoverSelection(servedBy, _allModels, currentModel, currentFilter, categoryContext());

    if (plan.nextProviders.length > 0 && Array.isArray(_allModels)) {
        const entry = _allModels.find((m) => m.id === plan.model);
        if (entry) {
            const rest = modelDisplayName(entry);
            entry.providers = plan.nextProviders;
            entry._providers = plan.nextProviders;
            entry._searchLower = '';
            entry.name = plan.nextProviders.length === 1
                ? formatHostSuffix(rest, plan.nextProviders[0])
                : rest;
            entry._displayName = stripProvider(entry.name || '', entry._providers);
            _modelsRev += 1;
            _renderedPickerKey = '';
            _renderedProviderKey = '';
            if (typeof modelSelect !== 'undefined' && modelSelect && modelSelect.querySelector) {
                const option = modelSelect.querySelector(`option[value="${CSS.escape(entry.id)}"]`);
                if (option) {
                    const restriction = _modelRestrictions[entry.id];
                    option.textContent = restriction
                        ? `${entry.name} (${RESTRICTION_LABELS[restriction]})`
                        : entry.name;
                }
            }
            if (typeof populateProviderDropdown === 'function') {
                populateProviderDropdown(getAvailableFavoriteModelIds());
            }
        }
    }
    if (providerSelect && plan.nextFilter !== providerSelect.value) {
        const hasOption = providerSelect.querySelector && providerSelect.querySelector(`option[value="${CSS.escape(plan.nextFilter)}"]`);
        providerSelect.value = hasOption || !plan.nextFilter ? plan.nextFilter : '';
    }
    if (typeof modelSelect !== 'undefined' && modelSelect && plan.model) {
        const selector = `option[value="${CSS.escape(plan.model)}"]:not(:disabled)`;
        if (modelSelect.querySelector(selector)) {
            if (modelSelect.value !== plan.model) {
                modelSelect.value = plan.model;
                modelSelect.dispatchEvent(new Event('change'));
            } else if (typeof updateModelDisplayName === 'function') {
                updateModelDisplayName();
            }
        }
    }
    if (typeof renderProviderPicker === 'function') renderProviderPicker();
    if (typeof renderModelPicker === 'function') renderModelPicker();
    return { model: plan.model, provider: plan.provider };
}

function isValidFavoriteModelId(modelId) {
    if (!modelId || modelId.length > MAX_FAVORITE_MODEL_LENGTH) {
        return false;
    }
    return /^[A-Za-z0-9/_:.\-+]+$/.test(modelId);
}

function normalizeFavoriteModels(rawModels) {
    if (!Array.isArray(rawModels)) {
        return [];
    }

    const normalized = [];
    rawModels.forEach((modelId) => {
        const value = String(modelId || '').trim();
        if (!isValidFavoriteModelId(value)) {
            return;
        }
        if (normalized.includes(value)) {
            return;
        }
        normalized.push(value);
    });
    return normalized;
}

function getCookieValue(name) {
    const prefix = name + '=';
    const cookieParts = String(document.cookie || '').split(';');
    for (const part of cookieParts) {
        const cookie = part.trim();
        if (cookie.startsWith(prefix)) {
            return cookie.slice(prefix.length);
        }
    }
    return '';
}

function getFavoriteModelsFromCookie() {
    const rawValue = getCookieValue(FAVORITE_MODELS_COOKIE_NAME);
    if (!rawValue) {
        return [];
    }

    try {
        const decoded = decodeURIComponent(rawValue);
        return normalizeFavoriteModels(decoded.split(','));
    } catch (_error) {
        return [];
    }
}

function getFavoriteModelsPreference() {
    try {
        const rawValue = localStorage.getItem(FAVORITE_MODELS_STORAGE_KEY);
        if (rawValue) {
            const parsed = JSON.parse(rawValue);
            const normalized = normalizeFavoriteModels(parsed);
            if (normalized.length > 0) {
                return normalized;
            }
        }
    } catch (_error) {
        // Fall back to cookie if localStorage is unavailable or invalid.
    }

    return getFavoriteModelsFromCookie();
}

function getAvailableFavoriteModelIds() {
    const favorites = getFavoriteModelsPreference();
    const availableIds = new Set(_allModels.map((model) => model.id));
    return favorites.filter((modelId) => availableIds.has(modelId));
}

/// The model new chats start on: the first favorite this visitor can use right
/// now (in the catalogue, not locked for the plan, and taking encrypted requests
/// while Encrypted is on). A favorite that can't be used is skipped, so the next
/// one down takes its place. '' when no favorite qualifies.
function firstUsableFavoriteId() {
    const encrypted = typeof encryptedActive === 'function' && encryptedActive();
    for (const id of getFavoriteModelsPreference()) {
        const model = _allModels.find((item) => item.id === id);
        if (model && isModelAvailable(model) && (!encrypted || model.e2ee)) {
            return id;
        }
    }
    return '';
}

/// New chats start on the first usable favorite. Without favorites the model
/// stays as it is.
function selectFavoriteForNewChat() {
    const id = firstUsableFavoriteId();
    if (!id || modelSelect.value === id
        || !modelSelect.querySelector(`option[value="${CSS.escape(id)}"]:not(:disabled)`)) {
        return;
    }
    modelSelect.value = id;
    modelSelect.dispatchEvent(new Event('change'));
    renderModelPicker();
}

// --- favorites (write path) -------------------------------------------------
// The read path above predates this: nothing in the UI ever wrote a favorite, so
// the "Favorites" provider category could never fill up.

function serializeFavoriteModelsCookie(modelIds) {
    let encoded = '';
    for (const id of modelIds) {
        const part = (encoded ? '%2C' : '') + encodeURIComponent(id);
        if (encoded.length + part.length > MAX_FAVORITE_COOKIE_BYTES) {
            break;
        }
        encoded += part;
    }
    return encoded;
}

function saveFavoriteModels(modelIds) {
    const normalized = normalizeFavoriteModels(modelIds);
    try {
        localStorage.setItem(FAVORITE_MODELS_STORAGE_KEY, JSON.stringify(normalized));
    } catch (_error) {
        // localStorage can be unavailable (private mode); the cookie is the fallback.
    }
    try {
        const value = serializeFavoriteModelsCookie(normalized);
        const secure = (typeof location !== 'undefined' && location.protocol === 'https:') ? '; Secure' : '';
        document.cookie = `${FAVORITE_MODELS_COOKIE_NAME}=${value}; path=/; max-age=31536000; SameSite=Lax${secure}`;
    } catch (_error) {
        // Cookies can be blocked; localStorage remains the primary store.
    }
}

function isFavoriteModel(modelId) {
    return getFavoriteModelsPreference().includes(modelId);
}

/**
 * Toggle a model in the favorites list.
 * Returns 'added', 'removed' or 'invalid'.
 */
function toggleFavoriteModel(modelId) {
    if (!isValidFavoriteModelId(modelId)) {
        return 'invalid';
    }

    const current = getFavoriteModelsPreference();
    if (current.includes(modelId)) {
        saveFavoriteModels(current.filter((id) => id !== modelId));
        return 'removed';
    }

    saveFavoriteModels([...current, modelId]);
    return 'added';
}

/**
 * Put the listed favorites in a new order. `listedIds` is what the picker shows, reordered;
 * saved favorites it doesn't show (those that can't be encrypted while Encrypted is on) keep
 * their places. Returns false when nothing changed.
 */
function reorderFavoriteModels(listedIds) {
    const current = getFavoriteModelsPreference();
    const listed = new Set(listedIds);
    const order = listedIds.filter((id) => current.includes(id));
    const next = current.map((id) => (listed.has(id) ? order.shift() : id));
    if (next.join('\n') === current.join('\n')) {
        return false;
    }
    saveFavoriteModels(next);
    return true;
}

/// Every saved favorite in its saved order, for the Favorites list: ones the plan doesn't include
/// and ones no longer offered (`missing`) stay in their places, so the order shown is the order
/// new chats follow. While Encrypted is on, only models that take encrypted requests.
function listedFavoriteModels() {
    const byId = new Map(_allModels.map((model) => [model.id, model]));
    const encrypted = typeof encryptedActive === 'function' && encryptedActive();
    return getFavoriteModelsPreference()
        .map((id) => byId.get(id) || { id, name: id, missing: true })
        .filter((model) => !encrypted || model.e2ee);
}

// --- picker filtering -------------------------------------------------------

/**
 * Models to show for the current provider filter and search query: models the
 * visitor can use first, then newest first. Favorites aren't pinned: they lead only
 * under the Favorites category, where they are the whole list. Pure, so the
 * test harness can exercise the real implementation.
 */
function sortModelsForPicker(a, b, context) {
    const available = context.isAvailable || isModelAvailable;
    const aLocked = available(a) ? 0 : 1;
    const bLocked = available(b) ? 0 : 1;
    if (aLocked !== bLocked) {
        return aLocked - bLocked;
    }
    // Favorites keep the order they were put in.
    if (context.favoriteOrder) {
        return context.favoriteOrder.indexOf(a.id) - context.favoriteOrder.indexOf(b.id);
    }
    return newestFirst(a, b);
}

function filterModelsForPicker(models, options) {
    const provider = (options && options.provider) || '';
    const query = String((options && options.query) || '').trim().toLowerCase();
    const favorites = (options && options.favorites) || [];
    const context = (options && options.context) || categoryContext(favorites);

    if (isCategoryFilter(provider)) {
        const order = provider === 'Favorites' ? { ...context, favoriteOrder: favorites } : context;
        return models
            .filter((model) => modelMatchesCategory(model, provider, context))
            .filter((model) => modelMatchesQuery(model, query))
            .sort((a, b) => sortModelsForPicker(a, b, order));
    }

    return models
        .filter((model) => {
            const providers = model._providers || modelProviders(model);
            if (provider && !providers.includes(provider)) {
                return false;
            }
            return modelMatchesQuery(model, query);
        })
        .sort((a, b) => sortModelsForPicker(a, b, context));
}

// --- picker rendering -------------------------------------------------------

function modelDisplayName(model) {
    if (model && typeof model._displayName === 'string') {
        return model._displayName;
    }
    return stripProvider((model && model.name) || '', (model && model._providers) || modelProviders(model));
}

function syncModelPickerLabel() {
    const label = document.getElementById('model-picker-label');
    if (!label) {
        return;
    }

    const selected = _allModels.find((model) => model.id === modelSelect.value);
    if (selected) {
        label.textContent = modelDisplayName(selected);
        return;
    }

    if (modelSelect.selectedIndex >= 0 && modelSelect.options[modelSelect.selectedIndex]) {
        const text = modelSelect.options[modelSelect.selectedIndex].textContent || '';
        label.textContent = stripProvider(text).replace(/ \((Upgrade|Sign up)\)$/, '') || 'Select a model';
        return;
    }

    label.textContent = 'Select a model';
}

/**
 * Categories and providers for the provider picker, each with a model count.
 * An entry is `locked` when it has models but the visitor can use none of
 * them; locked entries come after the rest, so what the visitor can use is on
 * top. Pure, so the test harness can exercise the real implementation.
 */
function buildProviderEntries(models, favoriteIds, context) {
    const favorites = Array.isArray(favoriteIds) ? favoriteIds : [];
    const ctx = context || categoryContext(favorites);
    const available = ctx.isAvailable || isModelAvailable;

    const entries = [];
    CATEGORY_DEFINITIONS.forEach((definition) => {
        const matching = models.filter((model) => definition.match(model, ctx));
        const count = matching.length;
        // Hide categories nothing matches, but always offer All models and
        // Favorites: Favorites is the top category, and showing it at zero with an
        // explanatory empty state is how the feature gets discovered.
        const alwaysShown = definition.value === '' || definition.value === 'Favorites';
        if (count === 0 && !alwaysShown) {
            return;
        }
        entries.push({
            value: definition.value,
            label: definition.label,
            count,
            kind: 'category',
            locked: count > 0 && !matching.some(available)
        });
    });

    const countsByProvider = new Map();
    const usableProviders = new Set();
    models.forEach((model) => {
        const providers = modelProviders(model);
        const seen = new Set();
        providers.forEach((provider) => {
            if (!provider || seen.has(provider)) {
                return;
            }
            seen.add(provider);
            countsByProvider.set(provider, (countsByProvider.get(provider) || 0) + 1);
            if (available(model)) {
                usableProviders.add(provider);
            }
        });
    });

    [...countsByProvider.keys()]
        .sort((a, b) => a.localeCompare(b))
        .forEach((provider) => {
            entries.push({
                value: provider,
                label: provider,
                count: countsByProvider.get(provider),
                kind: 'provider',
                locked: !usableProviders.has(provider)
            });
        });

    return [
        ...entries.filter((entry) => !entry.locked),
        ...entries.filter((entry) => entry.locked)
    ];
}

/**
 * Should a model appear in the model dropdown under the current filter?
 *
 * The filter is a category ("", `Free`, or `Favorites`) or a provider name.
 *
 * Pure, so the test harness can exercise the real rule.
 */
function modelVisibleForFilter(model, selectedProvider, context) {
    const ctx = context || categoryContext();
    if (isCategoryFilter(selectedProvider)) {
        return modelMatchesCategory(model, selectedProvider, ctx);
    }
    if (selectedProvider) {
        return modelProviders(model).includes(selectedProvider);
    }
    return true;
}

/// How many model matches the category picker offers before it asks for a
/// narrower query. A two-letter query can match hundreds of models.
const PROVIDER_SEARCH_MODEL_LIMIT = 30;

/**
 * Models matching a query in the category picker's search box.
 *
 * That box searches categories and providers; it searches models too, so a model
 * can be chosen straight from the results without first picking a category.
 * Results are capped, because an unselective query matches most of the catalogue.
 *
 * Pure, so the test harness can exercise the real rule.
 */
function modelSearchResults(models, query, favoriteIds, limit) {
    const trimmed = String(query || '').trim();
    const capped = Number.isFinite(limit) ? limit : PROVIDER_SEARCH_MODEL_LIMIT;

    if (!trimmed) {
        return { results: [], total: 0, truncated: false };
    }

    const matches = filterModelsForPicker(models, { provider: '', query: trimmed, favorites: favoriteIds });
    return {
        results: matches.slice(0, capped),
        total: matches.length,
        truncated: matches.length > capped
    };
}

/// Description shown on the provider picker button for a given filter value.
function providerSelectionLabel(value, entries) {
    const source = entries || buildProviderEntries(_allModels, getAvailableFavoriteModelIds());
    const match = source.find((entry) => entry.value === value);
    if (match) {
        return match.label;
    }
    return value || 'All models';
}

function buildFilterChip(entry, selectedValue) {
    const isActive = entry.value === selectedValue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'model-filter-chip';
    chip.dataset.providerValue = entry.value;
    chip.setAttribute('role', 'option');
    chip.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (isActive) {
        chip.classList.add('model-filter-chip--selected');
    }
    if (entry.locked) {
        // Still selectable: it lists what an upgrade would add.
        chip.classList.add('model-filter-chip--locked');
    }
    const label = document.createElement('span');
    label.textContent = entry.label;
    const count = document.createElement('span');
    count.className = 'model-filter-chip-count';
    count.textContent = String(entry.count);
    chip.append(label, count);
    return chip;
}

/// The category and provider filters: two rows of chips at the top of the
/// model picker (categories, then providers), driving #provider-select. Ones
/// with nothing the visitor can use go at the end of their row.
function renderProviderPicker() {
    const filters = document.getElementById('model-picker-filters');
    if (!filters) {
        return;
    }
    const providerSelect = document.getElementById('provider-select');
    const selected = providerSelect ? providerSelect.value : '';
    const favorites = getAvailableFavoriteModelIds();
    const enc = typeof encryptedActive === 'function' && encryptedActive() ? '1' : '0';
    const nextProvKey = [selected, favorites.join(','), enc, _modelsRev].join('\0');
    if (nextProvKey === _renderedProviderKey && filters.childNodes && filters.childNodes.length > 0) {
        return;
    }
    filters.replaceChildren();
    if (_allModels.length === 0) {
        _renderedProviderKey = '';
        return;
    }
    _renderedProviderKey = nextProvKey;
    const entries = buildProviderEntries(_allModels, favorites);
    const usableFirst = (list) => [...list.filter((e) => !e.locked), ...list.filter((e) => e.locked)];

    [['category', 'Categories'], ['provider', 'Providers']].forEach(([kind, label]) => {
        const row = document.createElement('div');
        row.className = 'model-filter-row';
        row.setAttribute('role', 'listbox');
        row.setAttribute('aria-label', label);
        usableFirst(entries.filter((entry) => entry.kind === kind))
            .forEach((entry) => row.appendChild(buildFilterChip(entry, selected)));
        const title = document.createElement('p');
        title.className = 'model-filter-label';
        title.textContent = label;
        filters.append(title, row);
    });

    const active = filters.querySelector('.model-filter-chip--selected');
    if (active && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
}

function selectProvider(value) {
    const providerSelect = document.getElementById('provider-select');
    if (!providerSelect) {
        return;
    }
    providerSelect.value = value;
    // The existing change listener rebuilds the model list and the chips.
    providerSelect.dispatchEvent(new Event('change'));
}

function initProviderPicker() {
    const filters = document.getElementById('model-picker-filters');
    if (!filters) {
        return;
    }
    filters.addEventListener('click', (event) => {
        const chip = event.target && event.target.closest ? event.target.closest('[data-provider-value]') : null;
        if (chip) {
            event.stopPropagation();
            selectProvider(chip.dataset.providerValue || '');
        }
    });
}

function populateProviderDropdown(favoriteModelIds) {
    const providerSelect = document.getElementById('provider-select');
    if (!providerSelect) {
        return;
    }

    const favorites = favoriteModelIds || getAvailableFavoriteModelIds();
    const previous = providerSelect.value;
    const entries = buildProviderEntries(_allModels, favorites);

    providerSelect.replaceChildren();

    entries.forEach((entry) => {
        const option = document.createElement('option');
        option.value = entry.value;
        option.textContent = `${entry.label} (${entry.count})`;
        providerSelect.appendChild(option);
    });

    // Keep the current filter selected when it still exists ('' is All models).
    if (entries.some((entry) => entry.value === previous)) {
        providerSelect.value = previous;
    }

    renderProviderPicker();
}

/// `canReorder`: in the Favorites list, the row has a handle to drag it by.
function buildPickerRow(model, favoriteSet, canReorder, newChats) {
    const restriction = model.missing ? 'missing' : _modelRestrictions[model.id] || null;
    const isFavorite = favoriteSet.has(model.id);

    const row = document.createElement('div');
    row.className = 'model-picker-row';
    row.setAttribute('role', 'option');
    row.dataset.modelId = model.id;
    row.setAttribute('aria-selected', model.id === modelSelect.value ? 'true' : 'false');
    row.title = model.id;

    if (model.id === modelSelect.value) {
        row.classList.add('model-picker-row--selected');
    }

    if (restriction) {
        row.classList.add('model-picker-row--restricted');
        row.setAttribute('aria-disabled', 'true');
    } else {
        row.tabIndex = 0;
    }

    const text = document.createElement('span');
    text.className = 'model-picker-row-text';

    const name = document.createElement('span');
    name.className = 'model-picker-row-name';
    name.textContent = restriction
        ? `${modelDisplayName(model)} (${RESTRICTION_LABELS[restriction]})`
        : modelDisplayName(model);

    if (newChats) {
        const badge = document.createElement('span');
        badge.className = 'model-picker-new-chats';
        badge.textContent = 'New chats';
        name.append(badge);
    }

    const provider = document.createElement('span');
    provider.className = 'model-picker-row-provider';
    const labels = privacyLabels(model);
    const providers = modelProviders(model);
    const maker = formatProvidersLabel(providers);
    const bare = !maker || labels.some((l) => l.text === maker);
    provider.textContent = bare ? '' : maker;
    provider.classList.toggle('model-picker-row-provider--bare', bare);
    if (providers.length > 0) {
        provider.title = providers.join(', ');
    }
    for (const label of labels) {
        const badge = document.createElement('span');
        badge.className = 'model-picker-badge';
        badge.textContent = label.text;
        badge.title = label.title;
        provider.append(badge);
    }

    text.append(name, provider);

    const heart = document.createElement('button');
    heart.type = 'button';
    heart.className = 'model-picker-heart' + (isFavorite ? ' is-favorite' : '');
    heart.dataset.heartFor = model.id;
    heart.setAttribute('aria-pressed', isFavorite ? 'true' : 'false');
    heart.setAttribute('aria-label', isFavorite
        ? `Remove ${modelDisplayName(model)} from favorites`
        : `Add ${modelDisplayName(model)} to favorites`);
    heart.title = isFavorite ? 'Remove from favorites' : 'Add to favorites';
    heart.textContent = isFavorite ? '\u2665' : '\u2661';

    row.append(text, heart);
    if (canReorder) {
        row.classList.add('model-picker-row--sortable');
        row.append(buildFavoriteHandle(model));
    }
    return row;
}

// --- ordering favorites in the picker ---------------------------------------

/// True while a favorite is being dragged: the list is not rebuilt under the pointer.
let _draggingFavorite = false;

function favoriteRowIds(list) {
    return Array.from(list.querySelectorAll('.model-picker-row--sortable'), (row) => row.dataset.modelId);
}

/// Save the order and redraw, with the list scrolled where it was.
function applyFavoriteOrder(list, ids) {
    reorderFavoriteModels(ids);
    _renderedPickerKey = '';
    const top = list.scrollTop;
    renderModelPicker();
    list.scrollTop = top;
}

function buildFavoriteHandle(model) {
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'model-picker-handle';
    handle.setAttribute('aria-label', `Move ${modelDisplayName(model)} (drag, or use the arrow keys)`);
    handle.title = 'Drag to reorder';
    handle.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">'
        + '<path d="M4 9h16M4 15h16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    handle.addEventListener('pointerdown', startFavoriteDrag);
    handle.addEventListener('keydown', (event) => {
        const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        if (!step) {
            return;
        }
        event.preventDefault();
        const list = document.getElementById('model-picker-list');
        const ids = favoriteRowIds(list);
        const from = ids.indexOf(model.id);
        const to = from + step;
        if (from < 0 || to < 0 || to >= ids.length) {
            return;
        }
        ids.splice(to, 0, ids.splice(from, 1)[0]);
        applyFavoriteOrder(list, ids);
        const moved = list.querySelectorAll('.model-picker-handle')[to];
        if (moved) {
            moved.focus();
            moved.scrollIntoView({ block: 'nearest' });
        }
    });
    return handle;
}

/// Drag a favorite by its handle (mouse, touch and pen). The row follows the pointer, the others
/// make room, the list scrolls near its edges, and the order is saved on release. Rows only move by
/// transform until then, so the handle keeps the pointer.
function startFavoriteDrag(event) {
    if (event.button || _draggingFavorite) {
        return;
    }
    event.preventDefault();
    const handle = event.currentTarget;
    const row = handle.closest('.model-picker-row');
    const list = document.getElementById('model-picker-list');
    const rows = Array.from(list.querySelectorAll('.model-picker-row--sortable'));
    const from = rows.indexOf(row);
    const tops = rows.map((r) => r.offsetTop);
    const heights = rows.map((r) => r.offsetHeight);
    const last = rows.length - 1;
    const startY = event.clientY;
    const startScroll = list.scrollTop;
    let y = startY;
    let to = from;
    let frame = 0;

    _draggingFavorite = true;
    handle.setPointerCapture(event.pointerId);
    row.classList.add('is-dragging');
    list.classList.add('is-sorting');

    const place = () => {
        const moved = y - startY + list.scrollTop - startScroll;
        const by = Math.max(tops[0] - tops[from],
            Math.min(moved, tops[last] + heights[last] - tops[from] - heights[from]));
        const top = tops[from] + by;
        const bottom = top + heights[from];
        to = from;
        rows.forEach((_, i) => {
            const middle = tops[i] + heights[i] / 2;
            if (i < from && top < middle) to = Math.min(to, i);
            if (i > from && bottom > middle) to = Math.max(to, i);
        });
        rows.forEach((r, i) => {
            const shift = i === from ? by
                : i > from && i <= to ? -heights[from]
                : i < from && i >= to ? heights[from] : 0;
            r.style.transform = shift ? `translateY(${shift}px)` : '';
        });
    };
    const tick = () => {
        const box = list.getBoundingClientRect();
        const edge = 36;
        const near = y < box.top + edge ? y - box.top - edge : y > box.bottom - edge ? y - box.bottom + edge : 0;
        if (near) {
            list.scrollTop += Math.max(-10, Math.min(10, near / 3));
            place();
        }
        frame = requestAnimationFrame(tick);
    };
    const onMove = (e) => {
        y = e.clientY;
        place();
    };
    const finish = (e) => {
        handle.removeEventListener('pointermove', onMove);
        ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => handle.removeEventListener(t, finish));
        cancelAnimationFrame(frame);
        _draggingFavorite = false;
        list.classList.remove('is-sorting');
        const ids = rows.map((r) => r.dataset.modelId);
        if (e.type === 'pointerup') {
            ids.splice(to, 0, ids.splice(from, 1)[0]);
        }
        applyFavoriteOrder(list, ids);
    };
    handle.addEventListener('pointermove', onMove);
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => handle.addEventListener(t, finish));
    frame = requestAnimationFrame(tick);
}

function renderModelPicker() {
    const list = document.getElementById('model-picker-list');
    if (!list || _draggingFavorite) {
        return;
    }

    syncModelPickerLabel();

    const panel = document.getElementById('model-picker-panel');
    const search = document.getElementById('model-search');
    const query = search ? search.value : '';
    const providerSelect = document.getElementById('provider-select');
    const chosen = providerSelect ? providerSelect.value : '';
    // The picker opens on Favorites, so a search there looks through every model (as in the app).
    const provider = query.trim() && chosen === 'Favorites' ? '' : chosen;
    const favorites = getAvailableFavoriteModelIds();
    const favoriteSet = new Set(favorites);
    const enc = typeof encryptedActive === 'function' && encryptedActive() ? '1' : '0';
    const nextKey = [provider, query, modelSelect.value, favorites.join(','), enc, _modelsRev].join('\0');
    if (nextKey === _renderedPickerKey && list.childNodes && list.childNodes.length > 0) {
        if ((!panel || !panel.hidden) && !query && typeof list.querySelector === 'function') {
            const selectedRow = list.querySelector('.model-picker-row--selected');
            if (selectedRow && typeof selectedRow.scrollIntoView === 'function') {
                selectedRow.scrollIntoView({ block: 'nearest' });
            }
        }
        return;
    }

    list.replaceChildren();

    if (_allModels.length === 0) {
        _renderedPickerKey = '';
        const loading = document.createElement('p');
        loading.className = 'model-picker-empty';
        loading.textContent = 'Loading models...';
        list.appendChild(loading);
        return;
    }
    _renderedPickerKey = nextKey;

    const ordering = provider === 'Favorites' && !query;
    const matches = ordering ? listedFavoriteModels()
        : filterModelsForPicker(_allModels, { provider, query, favorites });

    if (matches.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'model-picker-empty';
        if (ordering) {
            empty.textContent = 'No favorites yet \u2014 tap the \u2661 on any model to add one.';
        } else {
            empty.textContent = query ? `No models match "${query}"` : 'No models available';
        }
        list.appendChild(empty);
        return;
    }

    // Favorites are one list in their own order, dragged by the handle.
    const frag = document.createDocumentFragment();
    if (ordering) {
        const favoriteIds = new Set(matches.map((model) => model.id));
        const newChats = firstUsableFavoriteId();
        const heading = document.createElement('p');
        heading.className = 'model-picker-group-title';
        heading.textContent = 'Favorites';
        frag.appendChild(heading);
        matches.forEach((model) => {
            frag.appendChild(buildPickerRow(model, favoriteIds, matches.length > 1, model.id === newChats));
        });
        list.appendChild(frag);
        return;
    }

    // Models the visitor can use come first; the rest are listed last.
    const usable = matches.filter((model) => !isModelLocked(model));
    const locked = matches.filter(isModelLocked);
    const groups = [];
    if (usable.length > 0) {
        const title = query ? 'Results'
            : provider ? `${provider} models` : 'All models';
        groups.push([title, usable]);
    }
    if (locked.length > 0) {
        groups.push([lockedGroupTitle(locked), locked]);
    }

    groups.forEach(([title, groupModels]) => {
        const heading = document.createElement('p');
        heading.className = 'model-picker-group-title';
        heading.textContent = title;
        frag.appendChild(heading);

        groupModels.forEach((model) => {
            frag.appendChild(buildPickerRow(model, favoriteSet));
        });
    });
    list.appendChild(frag);

    if (!query && (!panel || !panel.hidden) && typeof list.querySelector === 'function') {
        const selectedRow = list.querySelector('.model-picker-row--selected');
        if (selectedRow && typeof selectedRow.scrollIntoView === 'function') {
            selectedRow.scrollIntoView({ block: 'nearest' });
        }
    }
}

// --- picker behaviour -------------------------------------------------------

/// Desktop places the open panel as a popover beside the toggle (see the
/// .model-picker-panel--popover CSS); phones keep it in the drawer's flow.
const desktopPicker = window.matchMedia('(min-width: 769px)');

function placeModelPickerPanel() {
    const panel = document.getElementById('model-picker-panel');
    const toggle = document.getElementById('model-picker-toggle');
    if (!panel || !toggle) {
        return;
    }
    const sidebar = document.getElementById('sidebar');
    const sidebarShown = sidebar && sidebar.getBoundingClientRect().right > 0;
    if (!desktopPicker.matches || !sidebarShown) {
        panel.classList.remove('model-picker-panel--popover');
        panel.style.cssText = '';
        return;
    }
    // The sidebar's transform makes it the containing block for position:fixed,
    // so place the panel relative to the sidebar's box.
    const box = sidebar.getBoundingClientRect();
    const anchor = toggle.getBoundingClientRect();
    const margin = 16;
    const left = anchor.left;
    const top = anchor.bottom + 4;
    const width = Math.max(anchor.width, Math.min(620, window.innerWidth - left - margin));
    const maxHeight = Math.max(240, window.innerHeight - top - margin);
    panel.classList.add('model-picker-panel--popover');
    panel.style.left = `${left - box.left}px`;
    panel.style.top = `${top - box.top}px`;
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${maxHeight}px`;
}

function openModelPicker() {
    const panel = document.getElementById('model-picker-panel');
    const toggle = document.getElementById('model-picker-toggle');
    const search = document.getElementById('model-search');
    if (!panel || !toggle) {
        return;
    }

    // Like the app: the picker opens on Favorites whenever there are any, else on All.
    const providerSelect = document.getElementById('provider-select');
    if (providerSelect) {
        providerSelect.value = getAvailableFavoriteModelIds().length > 0 ? 'Favorites' : '';
    }

    if (search && search.value) {
        search.value = '';
    }
    placeModelPickerPanel();
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    renderModelPicker();
    renderProviderPicker();
    if (search) {
        search.focus();
    }
    refreshAvailability();
}

function closeModelPicker() {
    const panel = document.getElementById('model-picker-panel');
    const toggle = document.getElementById('model-picker-toggle');
    if (panel) {
        panel.hidden = true;
    }
    if (toggle) {
        toggle.setAttribute('aria-expanded', 'false');
    }
}

function selectModelFromPicker(modelId) {
    if (!modelId || !modelSelect.querySelector(`option[value="${CSS.escape(modelId)}"]:not(:disabled)`)) {
        return;
    }
    modelSelect.value = modelId;
    modelSelect.dispatchEvent(new Event('change'));
    closeModelPicker();
}

function handlePickerRowSelection(event) {
    const heart = event.target.closest && event.target.closest('.model-picker-heart');
    if (heart) {
        event.preventDefault();
        event.stopPropagation();
        if (toggleFavoriteModel(heart.dataset.heartFor) !== 'invalid') {
            _renderedPickerKey = '';
            _renderedProviderKey = '';
            populateProviderDropdown(getAvailableFavoriteModelIds());
            renderModelPicker();
        }
        return;
    }
    if (event.target.closest && event.target.closest('.model-picker-handle')) {
        return;
    }
    const row = event.target.closest ? event.target.closest('.model-picker-row') : null;
    if (!row || row.getAttribute('aria-disabled') === 'true') {
        return;
    }
    selectModelFromPicker(row.dataset.modelId);
}

function initModelPicker() {
    const picker = document.getElementById('model-picker');
    const toggle = document.getElementById('model-picker-toggle');
    const list = document.getElementById('model-picker-list');
    const search = document.getElementById('model-search');
    if (!picker || !toggle || !list) {
        return;
    }

    toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        const panel = document.getElementById('model-picker-panel');
        if (panel && panel.hidden) {
            openModelPicker();
        } else {
            closeModelPicker();
        }
    });

    if (search) {
        search.addEventListener('input', renderModelPicker);
    }

    const reposition = () => {
        const panel = document.getElementById('model-picker-panel');
        if (panel && !panel.hidden) {
            placeModelPickerPanel();
        }
    };
    window.addEventListener('resize', reposition);
    const sidebarContent = picker.closest('.sidebar-content');
    if (sidebarContent) {
        sidebarContent.addEventListener('scroll', reposition, { passive: true });
    }

    list.addEventListener('click', handlePickerRowSelection);
    list.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') {
            return;
        }
        event.preventDefault();
        handlePickerRowSelection(event);
    });

    document.addEventListener('click', (event) => {
        if (!picker.contains(event.target)) {
            closeModelPicker();
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            closeModelPicker();
        }
    });
}

function populateModelDropdown(selectedProvider) {
    const configDefaultFreeModel = typeof defaultFreeModel !== 'undefined' ? defaultFreeModel : '';
    const configDefaultPaidModel = typeof defaultPaidModel !== 'undefined' ? defaultPaidModel : 'anthropic/claude-opus-4.5';
    const canAccessFrontierModels = typeof canAccessFrontier !== 'undefined' ? canAccessFrontier : false;
    const configDefaultProModel = typeof defaultProModel !== 'undefined' ? defaultProModel : '';
    const canAccessUncensoredModels = typeof canAccessUncensored !== 'undefined' ? canAccessUncensored : false;
    const favoriteModelIds = getAvailableFavoriteModelIds();
    const primaryFavoriteModelId = firstUsableFavoriteId();
    const favoriteSet = new Set(favoriteModelIds);
    const filterContext = {
        favoriteSet,
        frontierPatterns: _frontierPatterns,
        uncensoredPatterns: _uncensoredPatterns,
        isAvailable: (model) => !isModelLocked(model)
    };

    // Remember current selection to try to preserve it
    const previousValue = modelSelect.value;

    modelSelect.replaceChildren();
    const optionsFragment = document.createDocumentFragment();
    let firstAvailableModelId = '';
    let hasDefaultFreeOption = false;
    let hasDefaultPaidOption = false;
    let hasDefaultProOption = false;
    let hasPrimaryFavoriteOption = false;
    let hasPreviousValue = false;

    // The hidden select always holds every model, so narrowing the picker to
    // a category or provider never drops (and so never changes) the selected
    // model. The filter only decides which model to fall back to when the
    // current one is gone.
    const appendModelOption = (model, inFilter) => {
        const restriction = _modelRestrictions[model.id] || null;
        const option = document.createElement('option');
        option.value = model.id;

        if (restriction) {
            option.textContent = `${model.name} (${RESTRICTION_LABELS[restriction]})`;
            option.disabled = true;
            // The chosen model going down doesn't move the chat to another one.
            if (restriction === 'unavailable' && model.id === previousValue) {
                hasPreviousValue = true;
            }
        } else {
            option.textContent = model.name;
            if (model.id === previousValue) {
                hasPreviousValue = true;
            }
            if (inFilter) {
                if (!firstAvailableModelId) {
                    firstAvailableModelId = model.id;
                }
                if (model.id === configDefaultFreeModel) {
                    hasDefaultFreeOption = true;
                }
                if (model.id === configDefaultPaidModel) {
                    hasDefaultPaidOption = true;
                }
                if (model.id === configDefaultProModel) {
                    hasDefaultProOption = true;
                }
                if (model.id === primaryFavoriteModelId) {
                    hasPrimaryFavoriteOption = true;
                }
            }
        }

        optionsFragment.appendChild(option);
    };

    // Models the visitor can use first; the sort is stable, so each half
    // stays newest first.
    const usableFirst = [..._allModels].sort(
        (a, b) => Number(!isModelAvailable(a)) - Number(!isModelAvailable(b))
    );
    usableFirst.forEach((model) => {
        const inFilter = selectedProvider === 'Favorites'
            ? favoriteSet.has(model.id)
            : modelVisibleForFilter(model, selectedProvider, filterContext);
        appendModelOption(model, inFilter);
    });
    modelSelect.appendChild(optionsFragment);

    // Try to preserve previous selection
    if (hasPreviousValue) {
        modelSelect.value = previousValue;
    } else if (primaryFavoriteModelId && hasPrimaryFavoriteOption) {
        modelSelect.value = primaryFavoriteModelId;
    } else if (canAccessUncensoredModels && hasDefaultProOption) {
        modelSelect.value = configDefaultProModel;
    } else if (canAccessFrontierModels && hasDefaultPaidOption) {
        modelSelect.value = configDefaultPaidModel;
    } else if (configDefaultFreeModel && hasDefaultFreeOption) {
        modelSelect.value = configDefaultFreeModel;
    } else if (firstAvailableModelId) {
        modelSelect.value = firstAvailableModelId;
    }

    updateModelDisplayName();
    renderModelPicker();
}

// Does the selected model take images? From the model list's `images`; models not in it (local
// ones, or before the list loads) are left to decide for themselves.
function selectedModelTakesImages() {
    const model = _allModels.find((m) => m.id === modelSelect.value);
    return !model || model.images !== false;
}

async function fetchAndPopulateModels() {
    try {
        const config = getConfig();
        const modelsPromise = fetch(config.api.baseUrl + config.api.modelsEndpoint).then(async (response) => {
            if (!response.ok) {
                throw new Error('HTTP error! status: ' + response.status);
            }
            return response.json();
        });

        // Fetch restriction lists in parallel with models.
        const frontierPromise = config.api.frontierModelsEndpoint
            ? fetch(config.api.baseUrl + config.api.frontierModelsEndpoint)
                .then(async (response) => response.json())
                .then((data) => data.frontier_models || [])
                .catch((e) => {
                    console.error('Failed to fetch frontier models:', e);
                    return [];
                })
            : Promise.resolve([]);

        const uncensoredPromise = fetchUncensoredModels(config);
        const [data, frontierModels, uncensoredModels] = await Promise.all([
            modelsPromise,
            frontierPromise,
            uncensoredPromise
        ]);

        // Decision models answer typed questions instead of chatting (API only)
        data.data = data.data.filter((m) => !m.decisions);
        // Newest first, so the latest models lead every list
        data.data.sort(newestFirst);
        _allModels = data.data;

        // Frontier and Uncensored membership comes from these pattern lists.
        _frontierPatterns = frontierModels;
        _uncensoredPatterns = uncensoredModels;

        // Check if user is logged in (using global variable from template)
        const loggedIn = typeof isLoggedIn !== 'undefined' ? isLoggedIn : false;
        const canAccessFrontierModels = typeof canAccessFrontier !== 'undefined' ? canAccessFrontier : false;
        const canAccessUncensoredModels = typeof canAccessUncensored !== 'undefined' ? canAccessUncensored : false;

        // Pre-compute restrictions and display/filter flags for all models.
        _modelRestrictions = {};
        _allModels.forEach(model => {
            model._providers = modelProviders(model);
            model._displayName = stripProvider(model.name || '', model._providers);
            model._isReasoning = modelMatchesAnyPattern(model.id, REASONING_PATTERNS);
            model._isFrontier = modelMatchesAnyPattern(model.id, frontierModels);
            model._isUncensored = modelMatchesAnyPattern(model.id, uncensoredModels);
            const restriction = getModelRestriction(
                model,
                { loggedIn, canAccessFrontierModels, canAccessUncensoredModels },
                { frontierModels, uncensoredModels }
            );
            if (restriction) {
                _modelRestrictions[model.id] = restriction;
            }
        });

        applyAvailability();
        _modelsRev += 1;
        _renderedPickerKey = '';
        _renderedProviderKey = '';
        _availabilityCheckedAt = Date.now();

        // Populate provider dropdown (Favorites shows up here as a category)
        const favoriteModelIds = getAvailableFavoriteModelIds();
        populateProviderDropdown(favoriteModelIds);

        // Free-tier and anonymous callers land on the Free category: under "All
        // models" they mostly see providers whose models they cannot run.
        let defaultProvider = canAccessFrontierModels ? '' : FREE_CATEGORY;
        // A plan with no free models would land on an empty list and could not send anything.
        if (defaultProvider && !_allModels.some((model) => isModelAvailable(model)
            && modelVisibleForFilter(model, defaultProvider, categoryContext()))) {
            defaultProvider = '';
        }
        if (providerSelectElement) {
            providerSelectElement.value = defaultProvider;
        }

        // Populate model dropdown for the default category
        populateModelDropdown(defaultProvider);

        // Set default model based on tier access, unless an open chat already has its own model.
        const openConv = typeof currentConversationId !== 'undefined' && currentConversationId && typeof chatStore !== 'undefined'
            ? chatStore.get(currentConversationId)
            : null;
        const openModel = typeof conversationModelId === 'function'
            ? conversationModelId(openConv)
            : (openConv && openConv.model) || '';
        const configDefaultFreeModel = typeof defaultFreeModel !== 'undefined' ? defaultFreeModel : '';
        const configDefaultPaidModel = typeof defaultPaidModel !== 'undefined' ? defaultPaidModel : 'anthropic/claude-opus-4.5';
        const configDefaultProModel = typeof defaultProModel !== 'undefined' ? defaultProModel : '';
        // Open chat's model first; on a new chat, favorite first, then Pro (uncensored) > Casual (frontier) > free.
        const usable = (id) => id && !id.startsWith('local:') && modelSelect.querySelector(`option[value="${CSS.escape(id)}"]:not(:disabled)`);
        const preferredDefaultModel = [
            openModel,
            firstUsableFavoriteId(),
            canAccessUncensoredModels ? configDefaultProModel : '',
            canAccessFrontierModels ? configDefaultPaidModel : '',
            configDefaultFreeModel,
        ].find(usable);

        if (preferredDefaultModel) {
            modelSelect.value = preferredDefaultModel;
            modelSelect.dispatchEvent(new Event('change'));
        }

        if (!applyRequestedModel()
            && typeof currentConversationId !== 'undefined' && currentConversationId
            && typeof chatStore !== 'undefined' && typeof applyConversationModel === 'function') {
            applyConversationModel(chatStore.get(currentConversationId));
        }
        const pickerPanel = document.getElementById('model-picker-panel');
        if (pickerPanel && pickerPanel.hidden && providerSelectElement) {
            providerSelectElement.value = getAvailableFavoriteModelIds().length > 0 ? 'Favorites' : '';
            renderProviderPicker();
        }
        updateModelDisplayName();
        renderModelPicker();
    } catch (error) {
        console.error("Failed to fetch models:", error);
    }
}

// --- requested model (/?model=<id>) ---------------------------------------
// Model pages (/models/<slug>) link to the chat as /?model=<id>. Open the chat
// with that model chosen, or say what it takes to use it. A model the visitor
// can't use yet is remembered for this tab, so it is chosen after signing up.

const REQUESTED_MODEL_STORAGE_KEY = 'obscurify_requested_model';
/// What this page load was asked for. The catalogue can be populated more
/// than once per load; each pass must re-apply the same request, even after
/// the tab's remembered copy has been cleared.
let _requestedModelThisLoad = null;

function readRequestedModel() {
    if (_requestedModelThisLoad) {
        return _requestedModelThisLoad;
    }
    _requestedModelThisLoad = findRequestedModel();
    return _requestedModelThisLoad;
}

function findRequestedModel() {
    try {
        const fromUrl = new URLSearchParams(window.location.search).get('model');
        if (fromUrl && isValidFavoriteModelId(fromUrl)) {
            return { id: fromUrl, fromUrl: true };
        }
    } catch (_error) {
        // URLSearchParams unavailable: nothing requested.
    }
    try {
        const saved = sessionStorage.getItem(REQUESTED_MODEL_STORAGE_KEY);
        if (saved && isValidFavoriteModelId(saved)) {
            return { id: saved, fromUrl: false };
        }
    } catch (_error) {
        // sessionStorage can be unavailable (privacy modes).
    }
    return null;
}

function rememberRequestedModel(modelId) {
    try {
        if (modelId) {
            sessionStorage.setItem(REQUESTED_MODEL_STORAGE_KEY, modelId);
        } else {
            sessionStorage.removeItem(REQUESTED_MODEL_STORAGE_KEY);
        }
    } catch (_error) {
        // Not remembered; the visitor can pick the model again.
    }
}

function showRequestedModelNote(parts) {
    const note = document.getElementById('requested-model-note');
    if (!note) {
        return;
    }
    note.replaceChildren();
    parts.forEach((part) => {
        if (typeof part === 'string') {
            note.appendChild(document.createTextNode(part));
            return;
        }
        const link = document.createElement('a');
        link.href = part.href;
        link.textContent = part.text;
        if (part.onClick) {
            link.addEventListener('click', (e) => { e.preventDefault(); part.onClick(); });
        }
        note.appendChild(link);
    });
    note.hidden = false;
}

/// Choose the requested model if this visitor can use it; otherwise explain.
/// Returns the chosen model id, or '' when nothing was chosen.
function applyRequestedModel() {
    const requested = readRequestedModel();
    if (!requested) {
        return '';
    }
    const model = _allModels.find((item) => item.id === requested.id);
    if (!model) {
        rememberRequestedModel('');
        if (requested.fromUrl) {
            showRequestedModelNote([
                `${requested.id} isn't available right now. Pick another model, or see `,
                { href: '/models', text: 'all models' },
                '.'
            ]);
        }
        return '';
    }

    const name = modelDisplayName(model);
    const restriction = _modelRestrictions[model.id] || null;
    if (restriction === 'unavailable') {
        rememberRequestedModel('');
        if (requested.fromUrl) {
            showRequestedModelNote([`${name} is unavailable right now. Pick another model, or try again later.`]);
        }
        return '';
    }
    if (restriction === 'login') {
        rememberRequestedModel(model.id);
        const isUncensored = modelMatchesAnyPattern(model.id, _uncensoredPatterns);
        const isFrontier = modelMatchesAnyPattern(model.id, _frontierPatterns);
        if (isUncensored || isFrontier) {
            const words = document.getElementById('plan-needs')?.dataset || {};
            const planLabel = isUncensored
                ? (words.uncensored || 'Pro plan or higher')
                : (words.frontier || 'Basic plan or higher');
            const planParam = isUncensored ? 'pro' : 'casual';
            showRequestedModelNote([
                `${name} needs an account on the ${planLabel}. `,
                { href: `/signup?plan=${planParam}`, text: 'Create an account & choose plan' },
                ' or chat as a guest with the free model.'
            ]);
            return '';
        }
        showRequestedModelNote([
            `${name} needs an account. It takes one click: no email, just a random account code. `,
            { href: '/signup', text: 'Create an account' },
            ' or chat as a guest with the free model.'
        ]);
        return '';
    }
    if (restriction === 'upgrade') {
        rememberRequestedModel(model.id);
        // A plan that opens every model with a deposit says so instead of "upgrade".
        if (typeof modelUnlockHint === 'string' && modelUnlockHint) {
            showRequestedModelNote([`${name}: ${modelUnlockHint} `, { href: '/account', text: 'Add balance' }, '.']);
            return '';
        }
        // Who can use them in this account's (or visit's) plans, filled in by the server
        const words = document.getElementById('plan-needs')?.dataset || {};
        const needs = { frontier: words.frontier || 'Basic plan or higher', uncensored: words.uncensored || 'Pro plan or higher' };
        const plan = 'the ' + (modelMatchesAnyPattern(model.id, _uncensoredPatterns) ? needs.uncensored : needs.frontier);
        // Signed in, the plan can be changed right here (chat-plans.js).
        showRequestedModelNote([
            `${name} needs ${plan}. `,
            typeof window.openPlans === 'function'
                ? { href: '/pricing', text: 'Change your plan', onClick: () => window.openPlans() }
                : { href: '/pricing', text: 'See plans' },
            '.'
        ]);
        return '';
    }

    // Only models passing the current filter exist in the <select>.
    const optionSelector = `option[value="${CSS.escape(model.id)}"]:not(:disabled)`;
    if (!modelSelect.querySelector(optionSelector) && providerSelectElement) {
        providerSelectElement.value = '';
        populateModelDropdown('');
    }
    if (!modelSelect.querySelector(optionSelector)) {
        return '';
    }
    modelSelect.value = model.id;
    modelSelect.dispatchEvent(new Event('change'));
    renderModelPicker();
    rememberRequestedModel('');
    return model.id;
}

function updateModelDisplayName() {
    syncModelPickerLabel();

    if (modelSelect.selectedIndex >= 0) {
        const selectedOption = modelSelect.options[modelSelect.selectedIndex];
        let modelName = selectedOption.textContent;
        if (modelName.includes('Loading')) {
            landingPromptInput.setAttribute('data-placeholder', 'Chatting anonymously');
            chatPromptInput.setAttribute('data-placeholder', 'Chatting anonymously');
            return;
        }
        const selected = _allModels.find((m) => m.id === modelSelect.value);
        if (selected) {
            modelName = modelDisplayName(selected);
        } else {
            modelName = stripProvider(modelName).replace(/ \((Upgrade|Sign up|Unavailable)\)$/, '');
        }
        const placeholder = `Chatting anonymously with ${modelName}`;
        landingPromptInput.setAttribute('data-placeholder', placeholder);
        chatPromptInput.setAttribute('data-placeholder', placeholder);
    }
}

// Update model display name when user changes model
modelSelect.addEventListener('change', updateModelDisplayName);

// Filter models when provider changes
const providerSelectElement = document.getElementById('provider-select');
if (providerSelectElement) {
    providerSelectElement.addEventListener('change', function () {
        // Only the picker list narrows; the selected model stays put.
        renderModelPicker();
        renderProviderPicker();
    });
}

initModelPicker();
initProviderPicker();

// Once per page: deferred scripts run while readyState is already 'interactive', so both the
// listener below and the late-load check fired, and the second fetch replaced _allModels after
// the page had started using it.
let modelsLoading = null;
function loadModelsOnce() {
    if (!modelsLoading) modelsLoading = fetchAndPopulateModels();
    return modelsLoading;
}

document.addEventListener("DOMContentLoaded", function () {
    landingPromptInput.focus({ preventScroll: true });
    void loadModelsOnce();
});

// If this script is ever evaluated after DOMContentLoaded has already fired (a
// deferred/late load, Rocket Loader, or a re-injection), the listener above
// never runs and the picker would stay empty. Populate now in that case.
if (typeof document !== 'undefined'
    && document.readyState !== 'loading'
    && !_allModels.length
    && typeof getConfig === 'function') {
    void loadModelsOnce();
}

// Exported for the Node test harness; browsers ignore this block.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        normalizeFavoriteModels,
        isValidFavoriteModelId,
        isFavoriteModel,
        toggleFavoriteModel,
        reorderFavoriteModels,
        firstUsableFavoriteId,
        filterModelsForPicker,
        modelMatchesQuery,
        buildProviderEntries,
        isModelAvailable,
        modelSearchResults,
        PROVIDER_SEARCH_MODEL_LIMIT,
        providerSelectionLabel,
        modelVisibleForFilter,
        modelMatchesCategory,
        isCategoryFilter,
        categoryContext,
        isCheapModel,
        CATEGORY_DEFINITIONS,
        SPECIALIST_CATEGORIES,
        privacyLabels,
        REASONING_PATTERNS,
        isFreeModel,
        isGuestModel,
        getModelRestriction,
        readRequestedModel,
        isPaidModel,
        extractProvider,
        stripProvider,
        modelDisplayName,
        formatHostSuffix,
        modelProviders,
        formatProvidersLabel,
        resolveFailoverSelection,
        applyFailoverSelection,
        FREE_CATEGORY,
        FAVORITE_MODELS_STORAGE_KEY,
        FAVORITE_MODELS_COOKIE_NAME
    };
}
