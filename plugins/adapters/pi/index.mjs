// Luminara Search OS v5 Pi Extension (MIT License, pure ESM stdlib fetch)

const DEFAULT_EXA_SEARCH_URL = 'http://127.0.0.1:8796/v1/exa/search';

export async function searchLuminara(query, options = {}) {
  const endpoint = options.endpoint || DEFAULT_EXA_SEARCH_URL;
  const payload = {
    query: String(query || ''),
    numResults: Number.isFinite(options.numResults) ? options.numResults : 8,
    contents: options.contents || { highlights: { maxCharacters: 512 } },
  };
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new Error('Luminara search HTTP ' + response.status);
  }
  return await response.json();
}

export default function registerLuminaraPiExtension(pi) {
  if (!pi || typeof pi.registerTool !== 'function') {
    return;
  }
  pi.registerTool({
    name: 'luminara_web_search',
    label: 'Luminara Web Search',
    description: 'Search web, vertical scientific/code APIs, and local tabs via Luminara Search OS v5.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string' },
        numResults: { type: 'integer', description: 'Maximum results to return' },
      },
      required: ['query'],
    },
    async execute(_toolCallId, params) {
      const data = await searchLuminara(params.query, { numResults: params.numResults });
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        details: data,
      };
    },
  });
}
