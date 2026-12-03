/**
 * Tests for hybrid conversation search (BM25 + prefix + Recent) and model-written thread titles.
 */

const { assert, assertEqual, describe, it } = require('./harness');
const { ChatSearch, cleanTitle, initialPrompt, compactionPrompt, pickTitleModel } = require('../chat/chat-search');

describe('Conversation Search & Model Thread Titles', () => {
    const now = Date.now();
    const convs = [
        {
            id: 'c-old',
            title: 'Monero subaddress payout',
            updatedAt: now - 14 * 86400000,
            messages: [
                { role: 'user', content: 'Why does the wallet keep flickering when scanning blocks?' },
                { role: 'assistant', content: '<think>internal reasoning</think>Disable background refresh while syncing.' },
            ],
        },
        {
            id: 'c-new',
            title: 'Linux display notes',
            updatedAt: now - 60000,
            messages: [
                { role: 'user', content: 'Check Wayland config' },
                { role: 'assistant', content: 'The flickering monero indicator comes from the bar widget.' },
            ],
        },
    ];

    it('ranks word prefixes and weights title matches above body matches', () => {
        const hits = ChatSearch.keywordSync('monero flick', convs, false);
        assertEqual(hits.length, 2, 'Both conversations should match prefix "flick"');
        assertEqual(hits[0].id, 'c-old', 'Title match should win in default relevance order');
        assertEqual(hits[0].msg_idx, 0, 'Should locate the user message index');
        assertEqual(hits[0].you, true, 'User message should flag you=true');
    });

    it('ignores <think> reasoning blocks when indexing messages', () => {
        const hits = ChatSearch.keywordSync('internal reasoning', convs, false);
        assertEqual(hits.length, 0, 'Reasoning inside <think> should not be indexed');
    });

    it('sorts matching conversations newest first when Recent is on', () => {
        const hits = ChatSearch.keywordSync('monero flick', convs, true);
        assertEqual(hits[0].id, 'c-new', 'Recent mode should put the newer match first');
        assertEqual(hits[0].msg_idx, 1, 'Should locate assistant message index 1');
        assertEqual(hits[0].you, false, 'Assistant message should flag you=false');
    });

    it('cleans model-generated titles and strips thinking, quotes, and prefixes', () => {
        assertEqual(
            cleanTitle('<think>Let me pick a short title.</think>\nTitle: "Monero Wallet Flickering Fix."'),
            'Monero Wallet Flickering Fix',
            'Should strip <think>, Title:, quotes, and trailing period'
        );
        assertEqual(cleanTitle('ab'), '', 'Too-short title should be rejected');
    });

    it('uses non-thinking twin when conversation model ends with :thinking', () => {
        global._allModels = [{ id: 'tee/qwen3.8-27b-uncensored' }, { id: 'tee/qwen3.8-27b-uncensored:thinking' }];
        const picked = pickTitleModel('tee/qwen3.8-27b-uncensored:thinking');
        assertEqual(picked.model, 'tee/qwen3.8-27b-uncensored', 'Should switch to non-thinking twin');
        assertEqual(picked.maxTokens, 1024, 'Twin gets room in case it reasons anyway');

        const standalone = pickTitleModel('deepseek/r1:thinking');
        assertEqual(standalone.model, 'deepseek/r1:thinking', 'Keeps model when twin is absent');
        assertEqual(standalone.maxTokens, 1024, 'Gives room for reasoning when no twin exists');

        // Claude Opus 5.5 always reasons: at 80 it answered '' (finish length) and was billed.
        assertEqual(pickTitleModel('anthropic/claude-opus-5.5').maxTokens, 1024, 'Always-reasoning models get room to think');
    });

    it('builds initial and post-compaction title prompts with summary and context', () => {
        const init = initialPrompt('How do I bake sourdough?', 'Mix flour, water, and starter.');
        assert(init.includes('How do I bake sourdough?'), 'Initial prompt includes user turn');
        const retitle = compactionPrompt({
            title: 'Sourdough starter setup',
            compaction: { summary: 'Built a rye starter and moved on to shaping boules.', through: 8 },
            messages: [
                { role: 'user', content: 'Why did my crust burn at 500F?' },
                { role: 'assistant', content: 'Lower the oven to 450F after removing the lid.' },
            ],
        });
        assert(retitle.includes('<overall subject>: <current focus>'), 'Compaction prompt uses subject: focus format');
        assert(retitle.includes('Built a rye starter'), 'Compaction prompt includes summary');
    });
});
