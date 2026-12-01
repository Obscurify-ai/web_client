// WebMCP (webmachinelearning.github.io/webmcp): tools an AI agent built into the browser can call on
// this site. Read-only on purpose: they search and read public pages, the model list and the plans.
// None can read or send a chat, touch the account, or spend money; the agent driving the browser
// is often a cloud model, and a chat is none of its business.
(function () {
  'use strict';
  var mc = document.modelContext || navigator.modelContext;
  if (!mc || typeof mc.registerTool !== 'function') return;

  var text = function (t) { return { content: [{ type: 'text', text: t }] }; };
  var json = function (v) { return text(JSON.stringify(v, null, 2)); };
  var get = function (path, accept) {
    return fetch(path, { headers: { Accept: accept || 'application/json' }, credentials: 'omit' }).then(function (r) {
      if (!r.ok) throw new Error(path + ' answered ' + r.status);
      return accept && accept.indexOf('json') < 0 ? r.text() : r.json();
    });
  };
  var perMillion = function (perToken) { return perToken ? Math.round(perToken * 1e6 * 1000) / 1000 : 0; };

  var tools = [
    {
      name: 'search_site',
      description: 'Search Obscurify.ai tutorials, guides and blog posts with keywords or a question. Returns the matching passages in Markdown, each with its page address.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Keywords or a natural-language question, e.g. "private sessions with Claude Code"' } },
        required: ['query']
      },
      execute: function (input) {
        return get('/.well-known/search?q=' + encodeURIComponent(String(input.query || '').slice(0, 500)), 'text/markdown').then(text);
      }
    },
    {
      name: 'list_models',
      description: 'List the AI models Obscurify.ai offers, with price per million tokens (USD), context length and features. Filter by kind and/or words in the id or name.',
      inputSchema: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['any', 'uncensored', 'frontier', 'tools', 'images', 'zero_retention'], description: 'Only models of this kind (default any)' },
          search: { type: 'string', description: 'Words that must appear in the model id or name, e.g. "deepseek"' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Most models to return (default 25)' }
        }
      },
      execute: function (input) {
        var kind = input.kind || 'any';
        var listed = kind === 'uncensored' ? get('/uncensored_models').then(function (j) { return j.uncensored_models; })
          : kind === 'frontier' ? get('/frontier_models').then(function (j) { return j.frontier_models; })
          : Promise.resolve(null);
        return Promise.all([get('/v1/models'), listed]).then(function (r) {
          var only = r[1] ? new Set(r[1]) : null;
          var words = String(input.search || '').toLowerCase().split(/\s+/).filter(Boolean);
          var models = r[0].data.filter(function (m) {
            if (!m.available) return false;
            if (only && !only.has(m.id)) return false;
            if (kind === 'tools' && !m.tools) return false;
            if (kind === 'images' && !m.images) return false;
            if (kind === 'zero_retention' && (m.categories || []).indexOf('Zero retention') < 0) return false;
            var hay = (m.id + ' ' + (m.name || '')).toLowerCase();
            return words.every(function (w) { return hay.indexOf(w) >= 0; });
          });
          var limit = Math.min(Math.max(parseInt(input.limit, 10) || 25, 1), 100);
          return json({
            total: models.length,
            models: models.slice(0, limit).map(function (m) {
              return {
                id: m.id,
                name: m.name,
                input_per_million: perMillion(m.pricing && m.pricing.prompt),
                output_per_million: perMillion(m.pricing && m.pricing.completion),
                context_length: m.context_length,
                tools: !!m.tools,
                images: !!m.images,
                categories: m.categories || [],
                page: location.origin + '/models/' + m.id.toLowerCase().replace(/[^a-z0-9.\-\/_]/g, '-')
              };
            })
          });
        });
      }
    },
    {
      name: 'get_plans',
      description: 'The Obscurify.ai plans: monthly and yearly price (USD), included credit and what each plan adds.',
      inputSchema: { type: 'object', properties: {} },
      execute: function () {
        return get('/available_tiers').then(function (j) {
          return json(j.tiers.map(function (t) {
            return { name: t.name, monthly_fee: t.monthly_fee, annual_fee: t.yearly ? t.annual_fee : null, included_credit: t.included_credit, description: t.description, points: t.points, terms: t.terms };
          }));
        });
      }
    },
    {
      name: 'read_page',
      description: 'Read an Obscurify.ai page as Markdown, by its path on this site (e.g. "/pricing", "/tutorials/private_sessions", "/llms.txt" for the map of every page).',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Path starting with "/"' } },
        required: ['path']
      },
      execute: function (input) {
        var path = String(input.path || '');
        // This site's public pages only: no other origin, no account or admin pages.
        if (!/^\/(?!\/)/.test(path) || /^\/(admin|account|affiliate|u\/|sync\/|api\/|v1\/)/.test(path)) {
          return Promise.resolve(text('Only public pages of this site, by a path starting with "/".'));
        }
        return get(path, 'text/markdown').then(text);
      }
    }
  ];

  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  tools.forEach(function (tool) {
    tool.annotations = { readOnlyHint: true };
    try {
      Promise.resolve(mc.registerTool(tool, controller ? { signal: controller.signal } : undefined)).catch(function () {});
    } catch (e) { /* an older build with another shape: no tools, nothing breaks */ }
  });
  if (controller) addEventListener('pagehide', function () { controller.abort(); });
})();
