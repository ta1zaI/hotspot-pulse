const { createTrend, fetchWithTimeout } = require('./shared');

// AI HOT moved to aihot.news; /api/public/* was retired on 2026-10-31 (Beijing time).
// Current open endpoint, documented at https://aihot.news/llms.txt and /openapi-v1.json.
const DEFAULT_ENDPOINT = 'https://aihot.news/api/v1/items';

const CATEGORY_MAP = {
  'ai-models': 'tech',
  'ai-products': 'tech',
  industry: 'tech',
  paper: 'science',
  tip: 'general',
  opinion: 'general'
};

async function fetchAiHotTrends({ region = 'cn' } = {}) {
  const limit = Math.min(100, Math.max(1, Number(process.env.AIHOT_LIMIT || 50)));
  const endpoint = aiHotEndpoint(limit);

  try {
    const response = await fetchWithTimeout(
      endpoint,
      {
        headers: {
          Accept: 'application/json',
          // The open API rejects uncompressed requests with HTTP 406.
          'Accept-Encoding': 'gzip, deflate, br',
          'User-Agent': 'HotspotPulse/0.1'
        }
      },
      20000
    );

    if (!response.ok) {
      throw new Error(`AI HOT request failed with ${response.status}${await problemDetail(response)}`);
    }

    return parseAiHotItems(await response.json(), { region, limit, endpoint });
  } catch (error) {
    throw new Error(`AI HOT failed: ${error.message}`);
  }
}

function parseAiHotItems(payload, { region = 'cn', limit = 50, endpoint = DEFAULT_ENDPOINT } = {}) {
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  const items = rows.filter((item) => item && typeof item.title === 'string' && item.title.trim());

  if (!items.length) {
    throw new Error('AI HOT returned no items.');
  }

  return items.slice(0, limit).map((item, index) => {
    const source = item.source?.name || (typeof item.source === 'string' ? item.source : '') || 'AI HOT';
    const url = item.links?.original || item.links?.aihot || item.url || 'https://aihot.news/';
    const trend = createTrend({
      platform: 'aihot',
      title: item.title.trim(),
      rank: index + 1,
      heat: null,
      url,
      region,
      category: mapCategory(item.category),
      tags: ['aihot', 'ai', item.category, source].filter(Boolean),
      summary: item.summary || item.originalTitle || source,
      sourceType: 'public-api',
      sourceMessage: `AI HOT open API (aihot.news /api/v1/items): ${endpoint}.`
    });

    return {
      ...trend,
      capturedAt: parseDate(item.publishedAt) || trend.capturedAt,
      sourceName: source,
      aihotUrl: item.links?.aihot || '',
      externalId: item.id || ''
    };
  });
}

function aiHotEndpoint(limit) {
  const configured = String(process.env.AIHOT_API_URL || '').trim();
  // Ignore the retired endpoint so an old .env cannot keep the source broken.
  if (configured && !/\/api\/public\//.test(configured)) return configured;
  const params = new URLSearchParams({ mode: aiHotMode(), limit: String(limit) });
  return `${DEFAULT_ENDPOINT}?${params}`;
}

async function problemDetail(response) {
  try {
    const body = await response.json();
    const detail = body?.detail || body?.message || body?.error;
    return detail ? `: ${String(detail).slice(0, 160)}` : '';
  } catch {
    return '';
  }
}

function aiHotMode() {
  const mode = String(process.env.AIHOT_MODE || 'selected').trim();
  return mode === 'all' ? 'all' : 'selected';
}

function mapCategory(category) {
  return CATEGORY_MAP[category] || 'tech';
}

function parseDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

module.exports = {
  fetchAiHotTrends,
  parseAiHotItems,
  aiHotEndpoint
};
