/**
 * Model favorites (heart toggle) and picker search filtering.
 *
 * These exercise the real implementation from chat-models.js rather than a
 * re-implementation: the module exports its pure helpers for the Node harness.
 */

const { assert, assertEqual, describe, it } = require('./harness');
const {
    normalizeFavoriteModels,
    isValidFavoriteModelId,
    isFavoriteModel,
    toggleFavoriteModel,
    filterModelsForPicker,
    FAVORITE_MODELS_STORAGE_KEY
} = require('../chat/chat-models');

const models = [
    { id: 'anthropic/claude-opus-4.5', name: 'Anthropic: Claude Opus 4.5', providers: ['Anthropic'], pricing: { prompt: 1, completion: 1 } },
    { id: 'google/gemini-3.1', name: 'Google: Gemini 3.1', providers: ['Google'], pricing: { prompt: 1, completion: 1 } },
    { id: 'openai/gpt-5-nano', name: 'OpenAI: GPT-5 Nano', providers: ['OpenAI'], pricing: { prompt: 0, completion: 0 } },
    { id: 'z-ai/glm-5.3-flash-uncensored', name: 'GLM 5.3 Flash Uncensored', providers: ['Heabsy', 'Kitani'], pricing: { prompt: 1, completion: 1 } }
];

function resetFavorites() {
    delete global.localStorage.data[FAVORITE_MODELS_STORAGE_KEY];
    global.document.cookie = '';
}

describe('Model Favorites Storage', () => {
    it('accepts sane model ids and rejects ones that would corrupt the cookie', () => {
        assertEqual(isValidFavoriteModelId('anthropic/claude-opus-4.5'), true, 'valid model id accepted');
        assertEqual(isValidFavoriteModelId('vendor/model:thinking'), true, 'colons are allowed');
        assertEqual(isValidFavoriteModelId('bad id,with,commas'), false, 'spaces and commas rejected');
        assertEqual(isValidFavoriteModelId(''), false, 'empty rejected');
        assertEqual(isValidFavoriteModelId('a'.repeat(201)), false, 'over-long rejected');
    });

    it('normalizes and dedupes the stored list without a count cap', () => {
        assertEqual(normalizeFavoriteModels(['a/b', 'a/b', ' c/d ']), ['a/b', 'c/d'], 'dupes and padding removed');
        assertEqual(normalizeFavoriteModels('not-an-array'), [], 'non-array rejected');

        const many = Array.from({ length: 50 }, (_, i) => `m/${i}`);
        assertEqual(normalizeFavoriteModels(many), many, 'all favorites kept without cap');
    });

    it('toggles a favorite on and off, persisting it', () => {
        resetFavorites();

        assertEqual(isFavoriteModel('google/gemini-3.1'), false, 'not a favorite to start');
        assertEqual(toggleFavoriteModel('google/gemini-3.1'), 'added', 'first toggle adds');
        assertEqual(isFavoriteModel('google/gemini-3.1'), true, 'model is now a favorite');
        assertEqual(
            JSON.parse(global.localStorage.data[FAVORITE_MODELS_STORAGE_KEY]),
            ['google/gemini-3.1'],
            'written to localStorage'
        );

        assertEqual(toggleFavoriteModel('google/gemini-3.1'), 'removed', 'second toggle removes');
        assertEqual(isFavoriteModel('google/gemini-3.1'), false, 'model is no longer a favorite');
    });

    it('keeps several favorites and preserves their order', () => {
        resetFavorites();

        toggleFavoriteModel('openai/gpt-5-nano');
        toggleFavoriteModel('google/gemini-3.1');

        assertEqual(
            JSON.parse(global.localStorage.data[FAVORITE_MODELS_STORAGE_KEY]),
            ['openai/gpt-5-nano', 'google/gemini-3.1'],
            'favorites accumulate in click order'
        );
    });

    it('allows favoriting more than 20 models and keeps the cookie within browser size limits', () => {
        resetFavorites();

        for (let i = 0; i < 35; i++) {
            assertEqual(toggleFavoriteModel(`m/${i}`), 'added', `added m/${i}`);
        }
        assertEqual(isFavoriteModel('m/34'), true, '35th favorite stored');
        assertEqual(JSON.parse(global.localStorage.data[FAVORITE_MODELS_STORAGE_KEY]).length, 35, 'all 35 stored');

        // Many long model IDs: localStorage holds them all while the no-JS cookie stays under 4 KiB.
        resetFavorites();
        const huge = Array.from({ length: 200 }, (_, i) => `provider-name/very-long-model-identifier-${String(i).padStart(3, '0')}`);
        huge.forEach((id) => assertEqual(toggleFavoriteModel(id), 'added', `added ${id}`));
        assertEqual(JSON.parse(global.localStorage.data[FAVORITE_MODELS_STORAGE_KEY]), huge, 'all 200 in localStorage');
        const cookiePart = global.document.cookie.split(';')[0];
        assert(cookiePart.length <= 4096, `cookie stays within 4 KiB (${cookiePart.length})`);
        const cookieIds = decodeURIComponent(cookiePart.split('=')[1]).split(',');
        assert(cookieIds.length > 20 && cookieIds.length < huge.length, `cookie carries leading prefix (${cookieIds.length})`);
        assertEqual(cookieIds, huge.slice(0, cookieIds.length), 'cookie preserves leading order');
    });

    it('ignores an invalid id', () => {
        resetFavorites();

        assertEqual(toggleFavoriteModel('bad id'), 'invalid', 'invalid id reported');
        assertEqual(isFavoriteModel('bad id'), false, 'nothing stored');
    });
});

describe('Picker Search and Provider Filter', () => {
    it('matches on model name and id, case-insensitively', () => {
        assertEqual(
            filterModelsForPicker(models, { query: 'gemini' }).map((m) => m.id),
            ['google/gemini-3.1'],
            'matches by name'
        );
        assertEqual(
            filterModelsForPicker(models, { query: 'GPT-5' }).map((m) => m.id),
            ['openai/gpt-5-nano'],
            'matches by id, ignoring case'
        );
        assertEqual(filterModelsForPicker(models, { query: 'zzz' }), [], 'no match returns nothing');
    });

    it('filters by the selected provider', () => {
        assertEqual(
            filterModelsForPicker(models, { provider: 'Google' }).map((m) => m.id),
            ['google/gemini-3.1'],
            'only that provider returns'
        );
        assertEqual(
            filterModelsForPicker(models, { provider: 'Nobody' }),
            [],
            'unknown provider returns nothing'
        );
    });

    it('shows only favorites for the Favorites category', () => {
        assertEqual(
            filterModelsForPicker(models, { provider: 'Favorites', favorites: ['openai/gpt-5-nano'] }).map((m) => m.id),
            ['openai/gpt-5-nano'],
            'favorites only'
        );
        assertEqual(
            filterModelsForPicker(models, { provider: 'Favorites' }),
            [],
            'no favorites means an empty category'
        );
    });

    it('leaves favorites in their place outside the Favorites category', () => {
        const result = filterModelsForPicker(models, { favorites: ['openai/gpt-5-nano'] });

        assertEqual(result.map((m) => m.id), filterModelsForPicker(models, {}).map((m) => m.id), 'same order as with no favorites');
        assertEqual(result.length, 4, 'every model is still listed');
    });

    it('matches multi-host models under every hosting provider they run on', () => {
        assertEqual(
            filterModelsForPicker(models, { provider: 'Heabsy' }).map((m) => m.id),
            ['z-ai/glm-5.3-flash-uncensored'],
            'matches first host'
        );
        assertEqual(
            filterModelsForPicker(models, { provider: 'Kitani' }).map((m) => m.id),
            ['z-ai/glm-5.3-flash-uncensored'],
            'matches second host'
        );
    });

    it('applies the provider filter and the search query together', () => {
        assertEqual(
            filterModelsForPicker(models, { provider: 'Anthropic', query: 'opus' }).map((m) => m.id),
            ['anthropic/claude-opus-4.5'],
            'both filters applied'
        );
    });

    it('still finds favorites when searching', () => {
        const result = filterModelsForPicker(models, { query: 'nano', favorites: ['openai/gpt-5-nano'] });
        assertEqual(result.map((m) => m.id), ['openai/gpt-5-nano'], 'favorite matches the query');
    });
});