/**
 * Category picker: Free as the default, the extra categories, counts and search.
 *
 * These exercise the real implementation from chat-models.js.
 */

const { assert, assertEqual, describe, it } = require('./harness');
const {
    buildProviderEntries,
    providerSelectionLabel,
    filterModelsForPicker,
    modelVisibleForFilter,
    modelMatchesCategory,
    isCategoryFilter,
    isFreeModel,
    isCheapModel,
    modelSearchResults,
    PROVIDER_SEARCH_MODEL_LIMIT,
    FREE_CATEGORY,
    privacyLabels,
    modelDisplayName,
    formatHostSuffix,
    modelProviders,
    formatProvidersLabel,
    resolveFailoverSelection
} = require('../chat/chat-models');

const models = [
    { id: 'anthropic/claude-opus-4.8:thinking', name: 'Claude Opus 4.8 (Thinking) (Anthropic)', providers: ['Anthropic'], pricing: { prompt: 0.000015, completion: 0.000075 } },
    { id: 'google/gemini-3.1', name: 'Gemini 3.1 (Google)', providers: ['Google'], pricing: { prompt: 0.000001, completion: 0.000002 } },
    { id: 'openai/gpt-5-nano', name: 'GPT-5 Nano (OpenAI)', providers: ['OpenAI'], pricing: { prompt: 0, completion: 0 } },
    { id: 'cohere/north-mini-code:free', name: 'North Mini Code (free) (Cohere)', providers: ['Cohere'], pricing: { prompt: 0, completion: 0 } },
    { id: 'thedrummer/rocinante-12b-v1.1', name: 'Rocinante 12B (TheDrummer)', providers: ['TheDrummer'], pricing: { prompt: 0.0000002, completion: 0.0000004 }, categories: ['Writing', 'Roleplay'] },
    { id: 'z-ai/glm-5.3-uncensored', name: 'GLM 5.3 Uncensored', providers: ['Heabsy', 'Kitani'], pricing: { prompt: 0.0000003, completion: 0.0000006 } },
    { id: 'tencent/hy-mt2-7b', name: 'Hy-MT2 7B (Tencent)', providers: ['Tencent'], pricing: { prompt: 0.0000003, completion: 0.000001 }, categories: ['Zero retention', 'Translation'] }
];

const FRONTIER = ['*opus-4.8*'];
const UNCENSORED = ['*uncensored*'];

function context(favorites = [], frontierPatterns = FRONTIER, uncensoredPatterns = UNCENSORED) {
    return {
        favoriteSet: new Set(favorites),
        frontierPatterns,
        uncensoredPatterns
    };
}

const ids = (list) => list.map((model) => model.id);

describe('Category List', () => {
    it('leads with Favorites, then All, Free, Cheap…each with a count', () => {
        const entries = buildProviderEntries(models, ['openai/gpt-5-nano'], context(['openai/gpt-5-nano']));
        const categories = entries.filter((entry) => entry.kind === 'category');

        assertEqual(
            categories.map((entry) => entry.value),
            ['Favorites', '', 'Free', 'Cheap', 'Reasoning', 'Uncensored', 'Roleplay', 'Frontier', 'Zero retention', 'Writing', 'Translation'],
            'Favorites is the top category, specialist use cases after Frontier'
        );
        assertEqual(categories[0].count, 1, 'Favorites counts favourites');
        assertEqual(categories[1].count, 7, 'All models counts everything');
        assertEqual(categories[2].count, 2, 'Free counts zero-priced models');
        assertEqual(categories[3].count, 3, 'Cheap includes the free ones and the cheap paid model');
        assertEqual(categories[4].count, 1, 'Reasoning counts thinking models');
        assertEqual(categories[5].count, 1, 'Uncensored follows the API patterns');
        assertEqual(categories[6].count, 1, 'Roleplay counts roleplay fine-tunes');
        assertEqual(categories[7].count, 1, 'Frontier follows the API patterns');
        assertEqual(categories[8].count, 1, 'Zero retention follows the server tags');
        assertEqual(categories[9].count, 1, 'Writing follows the server tags');
        assertEqual(categories[10].count, 1, 'Translation follows the server tags');
    });

    it('hides specialist categories no model is tagged with', () => {
        const values = buildProviderEntries(models, [], context()).map((entry) => entry.value);

        assertEqual(values.includes('Legal'), false, 'no legal model, no Legal');
        assertEqual(values.includes('Documents'), false, 'no document model, no Documents');
    });

    it('always offers Favorites, first, even with none set', () => {
        const categories = buildProviderEntries(models, [], context([], [], []))
            .filter((entry) => entry.kind === 'category');

        assertEqual(categories[0].value, 'Favorites', 'Favorites still leads the list');
        assertEqual(categories[0].count, 0, 'and reports zero favourites');
    });

    it('hides the categories that match nothing', () => {
        const values = buildProviderEntries(models, [], context([], [], []))
            .map((entry) => entry.value);

        assertEqual(values.includes('Frontier'), false, 'empty Frontier hidden');
        assertEqual(values.includes('Uncensored'), false, 'empty Uncensored hidden');
        assertEqual(values.slice(0, 3), ['Favorites', '', 'Free'], 'the always-relevant ones stay');
    });

    it('keeps hosting providers after the categories, alphabetically with counts across multi-host models', () => {
        const providers = buildProviderEntries(models, [], context()).filter((entry) => entry.kind === 'provider');

        assertEqual(
            providers.map((entry) => entry.label),
            ['Anthropic', 'Cohere', 'Google', 'Heabsy', 'Kitani', 'OpenAI', 'Tencent', 'TheDrummer'],
            'providers come from hosting providers and are sorted'
        );
        assertEqual(providers[0].count, 1, 'each provider counts models it hosts');
        assertEqual(modelVisibleForFilter(models[5], 'Heabsy', context()), true, 'multi-host matches first host');
        assertEqual(modelVisibleForFilter(models[5], 'Kitani', context()), true, 'multi-host matches second host');
    });

    it('formats multi-host subtitles and leaves undisclosed hosts blank', () => {
        assertEqual(formatProvidersLabel([]), '');
        assertEqual(formatProvidersLabel(['Phala']), 'Phala');
        assertEqual(formatProvidersLabel(['Aoru AI', 'ArliAI']), 'Aoru AI, ArliAI');
        assertEqual(formatProvidersLabel(['Kitani', 'Heabsy', 'Entrim', 'Astorias']), 'Kitani, Heabsy +2');
        assertEqual(modelProviders({ id: 'x/y', name: 'DeepSeek: Model', providers: [] }), [], 'explicit empty providers kept empty');
    });

    it('updates selected model and provider filter when failover happens', () => {
        const plan = resolveFailoverSelection(
            { model: 'cohere/north-mini-code:free', provider: 'Cohere', providers: ['Cohere'], failed_over: true },
            models,
            'openai/gpt-5-nano',
            'OpenAI',
            context()
        );
        assertEqual(plan.model, 'cohere/north-mini-code:free');
        assertEqual(plan.provider, 'Cohere');
        assertEqual(plan.nextFilter, 'Cohere');
    });

    it('formats and strips host suffixes without duplicating parentheticals', () => {
        assertEqual(
            modelDisplayName({ name: 'GLM 5.3 Flash Uncensored Roleplay (RouterHub)', providers: ['RouterHub'] }),
            'GLM 5.3 Flash Uncensored Roleplay'
        );
        assertEqual(
            modelDisplayName({ name: 'Kimi K3.1 Pro Uncensored (Astorias, Non-ZDR)', providers: ['Astorias'] }),
            'Kimi K3.1 Pro Uncensored (Non-ZDR)'
        );
        assertEqual(
            modelDisplayName({ name: 'DeepSeek V4.1 Flash 1017 Uncensored TEE (Thinking) (Phala)', providers: ['Phala'] }),
            'DeepSeek V4.1 Flash 1017 Uncensored TEE (Thinking)'
        );
        assertEqual(
            modelDisplayName({ name: 'Ling 3.1 Flash (Ant Ling (via Novita))', providers: ['Ant Ling (via Novita)'] }),
            'Ling 3.1 Flash'
        );
        assertEqual(
            formatHostSuffix('Qwen4 35B A3B Heretic (Creekside)', 'Creekside Compute'),
            'Qwen4 35B A3B Heretic (Creekside Compute)'
        );
        assertEqual(
            formatHostSuffix('Qwen 3.8 27B Uncensored Fast by Heabsy', 'Heabsy'),
            'Qwen 3.8 27B Uncensored Fast (Heabsy)'
        );
    });

    it('labels the current selection for the picker button', () => {
        const entries = buildProviderEntries(models, [], context());

        assertEqual(providerSelectionLabel(FREE_CATEGORY, entries), FREE_CATEGORY, 'Free label');
        assertEqual(providerSelectionLabel('', entries), 'All models', 'All label');
        assertEqual(providerSelectionLabel('Roleplay', entries), 'Roleplay', 'category label');
        assertEqual(providerSelectionLabel('Google', entries), 'Google', 'provider label');
    });

    it('recognises category filters but not provider names', () => {
        assertEqual(isCategoryFilter(FREE_CATEGORY), true, 'Free is a category');
        assertEqual(isCategoryFilter('Cheap'), true, 'Cheap is a category');
        assertEqual(isCategoryFilter(''), true, 'the unfiltered value is a category');
        assertEqual(isCategoryFilter('Google'), false, 'a provider is not a category');
    });
});

describe('Category Rules', () => {
    it('treats zero-priced models as free and cheap', () => {
        assertEqual(isFreeModel(models[2]), true, 'free model is free');
        assertEqual(isCheapModel(models[2]), true, 'free model is also cheap');
        assertEqual(isCheapModel(models[4]), true, 'sub-dollar model is cheap');
        assertEqual(isCheapModel(models[1]), false, 'expensive model is not cheap');
    });

    it('matches roleplay fine-tunes but not general models', () => {
        assertEqual(modelMatchesCategory(models[4], 'Roleplay', context()), true, 'rocinante is roleplay');
        assertEqual(modelMatchesCategory(models[1], 'Roleplay', context()), false, 'gemini is not roleplay');
    });

    it('labels zero-retention and TEE models', () => {
        const texts = (model) => privacyLabels(model).map((label) => label.text);
        assertEqual(texts(models[6]), ['ZDR'], 'hy-mt2 is labelled ZDR');
        assertEqual(texts({ id: 'tee/glm-5.3', categories: ['Zero retention', 'TEE'] }), ['ZDR', 'TEE'], 'both labels');
        assertEqual(texts(models[1]), [], 'no label without the tag');
    });

    it('puts a model in every category the server tagged it with', () => {
        assertEqual(modelMatchesCategory(models[4], 'Writing', context()), true, 'rocinante is also a writing model');
        assertEqual(modelMatchesCategory(models[6], 'Translation', context()), true, 'hy-mt2 is translation');
        assertEqual(modelMatchesCategory(models[6], 'Writing', context()), false, 'but not writing');
    });

    it('matches reasoning models', () => {
        assertEqual(modelMatchesCategory(models[0], 'Reasoning', context()), true, 'thinking variant is reasoning');
        assertEqual(modelMatchesCategory(models[1], 'Reasoning', context()), false, 'plain model is not');
    });

    it('matches uncensored and frontier from the API pattern lists', () => {
        assertEqual(modelMatchesCategory(models[5], 'Uncensored', context()), true, 'uncensored pattern matches');
        assertEqual(modelMatchesCategory(models[0], 'Frontier', context()), true, 'frontier pattern matches');
        assertEqual(modelMatchesCategory(models[1], 'Frontier', context()), false, 'non-frontier model excluded');
    });
});

describe('Filtering by Category', () => {
    it('returns only free models for Free', () => {
        assertEqual(
            ids(filterModelsForPicker(models, { provider: FREE_CATEGORY, context: context() })).sort(),
            ['cohere/north-mini-code:free', 'openai/gpt-5-nano'],
            'only zero-priced models'
        );
    });

    it('returns the cheap set for Cheap', () => {
        assertEqual(
            ids(filterModelsForPicker(models, { provider: 'Cheap', context: context() })).sort(),
            ['cohere/north-mini-code:free', 'openai/gpt-5-nano', 'thedrummer/rocinante-12b-v1.1'],
            'free plus sub-dollar models'
        );
    });

    it('returns roleplay models for Roleplay', () => {
        assertEqual(
            ids(filterModelsForPicker(models, { provider: 'Roleplay', context: context() })),
            ['thedrummer/rocinante-12b-v1.1'],
            'roleplay fine-tunes only'
        );
    });

    it('combines a category with a search query', () => {
        assertEqual(
            ids(filterModelsForPicker(models, { provider: 'Cheap', query: 'nano', context: context() })),
            ['openai/gpt-5-nano'],
            'the query narrows the category'
        );
    });

    it('does not leak paid models into Free', () => {
        const freeIds = ids(filterModelsForPicker(models, { provider: FREE_CATEGORY, context: context() }));

        assertEqual(freeIds.some((id) => id.startsWith('anthropic/')), false, 'paid Anthropic model excluded');
        assertEqual(freeIds.some((id) => id.startsWith('google/')), false, 'paid Google model excluded');
    });
});

describe('Model Visibility Under a Filter', () => {
    it('includes free models and excludes paid ones in the Free category', () => {
        assertEqual(modelVisibleForFilter(models[2], FREE_CATEGORY, context()), true, 'free model is listed');
        assertEqual(modelVisibleForFilter(models[0], FREE_CATEGORY, context()), false, 'paid model is not');
    });

    it('keeps favourites listed under a filter', () => {
        // Regression: favourites were skipped under any filter, which left the
        // Free default with an empty model select.
        assertEqual(
            modelVisibleForFilter(models[2], FREE_CATEGORY, context(['openai/gpt-5-nano'])),
            true,
            'a favourite free model still appears under Free'
        );
    });

    it('lists favourites with everything else when nothing is filtered', () => {
        assertEqual(
            modelVisibleForFilter(models[2], '', context(['openai/gpt-5-nano'])),
            true,
            'favourite stays in its place in All models'
        );
        assertEqual(modelVisibleForFilter(models[0], '', context()), true, 'non-favourites still listed');
    });

    it('filters by provider name', () => {
        assertEqual(modelVisibleForFilter(models[0], 'Anthropic', context()), true, 'matching provider listed');
        assertEqual(modelVisibleForFilter(models[1], 'Anthropic', context()), false, 'other provider excluded');
    });
});

describe('Category Picker Model Search', () => {
    it('finds models by display name and by id', () => {
        const byName = modelSearchResults(models, 'gemini', []);
        assertEqual(ids(byName.results), ['google/gemini-3.1'], 'matches the display name');
        assertEqual(byName.total, 1, 'total counts every match');
        assertEqual(byName.truncated, false, 'a short list needs no truncation note');

        const byId = modelSearchResults(models, 'rocinante-12b', []);
        assertEqual(ids(byId.results), ['thedrummer/rocinante-12b-v1.1'], 'matches the id');
    });

    it('searches the whole catalogue, not just one category', () => {
        // The point of the search: reach a model without first picking its category.
        const result = modelSearchResults(models, 'claude', []);
        assertEqual(ids(result.results), ['anthropic/claude-opus-4.8:thinking'], 'paid model found with no category filter');
    });

    it('lists nothing for an empty query', () => {
        assertEqual(modelSearchResults(models, '', []).results.length, 0, 'empty query lists no models');
        assertEqual(modelSearchResults(models, '   ', []).results.length, 0, 'whitespace is not a query');
    });

    it('does not pin favourites to the top of the matches', () => {
        const result = modelSearchResults(models, 'e', ['google/gemini-3.1'], 100);
        assertEqual(ids(result.results), ids(modelSearchResults(models, 'e', [], 100).results), 'same order as with no favourites');
    });

    it('caps a broad query and reports how many matched', () => {
        const many = Array.from({ length: 60 }, (unused, index) => ({
            id: `vendor-${index}/model-${index}`,
            name: `Vendor ${index}: Model ${index}`,
            pricing: { prompt: 0.000001, completion: 0.000002 }
        }));

        const result = modelSearchResults(many, 'model', []);
        assertEqual(result.results.length, PROVIDER_SEARCH_MODEL_LIMIT, 'lists one page of matches');
        assertEqual(result.total, 60, 'counts every match');
        assertEqual(result.truncated, true, 'flags that the list was cut short');

        const explicit = modelSearchResults(models, 'o', [], 2);
        assertEqual(explicit.results.length, 2, 'respects an explicit limit');
        assertEqual(explicit.truncated, true, 'still flags truncation');
    });
});
describe('Non-token prices', () => {
    for (const model of [
        { pricing: { prompt: 0, completion: 0, request: '0.13' } },
        { is_free: false, pricing: { prompt: 0, completion: 0, audio_output: 0.01 } }
    ]) {
        assert(!isFreeModel(model), 'zero token prices alone do not make a model free');
        assert(!isCheapModel(model), 'a separate charge cannot qualify as cheap on token prices alone');
    }
});
