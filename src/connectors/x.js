const { execFile } = require('child_process');
const { createTrend, fetchJsonWithPowerShell, fetchWithTimeout } = require('./shared');

async function fetchXTrends({ region = 'global' } = {}) {
  const source = (process.env.X_SOURCE || 'trends24').toLowerCase();

  if (source !== 'api') {
    return fetchTrends24(region);
  }

  const token = process.env.X_BEARER_TOKEN;

  if (!token) {
    return sampleXTrends(region, 'Set X_BEARER_TOKEN in .env to enable the official X trends API.');
  }

  const woeid = process.env.X_WOEID || '1';
  const endpoint = `https://api.x.com/2/trends/by/woeid/${encodeURIComponent(woeid)}`;

  try {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    };
    const response = await fetchXEndpoint(endpoint, headers);

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`X trends request failed with ${response.status}: ${body.slice(0, 160)}`);
    }

    const payload = await response.json();
    const trends = normalizeXTrends(payload);

    if (!trends.length) {
      throw new Error('X trends response did not include trend rows.');
    }

    return trends.slice(0, 30).map((item, index) => {
      const title = item.trend_name || item.name || item.query || item.title || `Trend ${index + 1}`;

      return createTrend({
        platform: 'x',
        title,
        rank: Number(item.rank || index + 1),
        heat: Number(item.tweet_count || item.post_count || item.volume || item.count) || null,
        url: item.url || `https://x.com/search?q=${encodeURIComponent(title)}`,
        region,
        category: inferCategory(title),
        tags: ['x', 'social'],
        summary: 'X platform trend from the official API.',
        sourceType: 'api',
        sourceMessage: `Official X trends API, WOEID ${woeid}.`
      });
    });
  } catch (error) {
    return sampleXTrends(region, `X API fallback: ${formatFetchError(error)}`, 'sample-fallback');
  }
}

const BROWSER_HEADERS = {
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36'
};

// Free X trend pages, tried in order. Trends24 sits behind a Cloudflare check that rejects Node's
// TLS fingerprint (HTTP 403) but accepts curl, so each page is fetched with fetch, then curl.
// When every page fails the error goes to the collector, which keeps the last good chart instead
// of showing sample rows.
async function fetchTrends24(region) {
  const slug = (process.env.X_TRENDS24_REGION || 'united-states').replace(/[^a-z0-9-]/gi, '') || 'united-states';
  const pages = [
    { name: 'trends24.in', url: `https://trends24.in/${slug}/`, parse: parseTrends24 },
    { name: 'getdaytrends.com', url: `https://getdaytrends.com/${slug}/`, parse: parseGetDayTrends }
  ];
  const errors = [];

  for (const page of pages) {
    try {
      const html = await fetchTrendPage(page.url);
      const trends = page.parse(html);
      if (!trends.length) throw new Error('page loaded, but no trend rows were found');
      return trends.slice(0, 30).map((item, index) =>
        createTrend({
          platform: 'x',
          title: item.title,
          rank: index + 1,
          heat: item.heat,
          url: item.url,
          region: slug || region,
          category: inferCategory(item.title),
          tags: ['x', page.name],
          summary: `X trend collected from the public ${page.name} page.`,
          sourceType: 'public-page',
          sourceMessage: `Free public trend source: ${page.name}/${slug}.`
        })
      );
    } catch (error) {
      errors.push(`${page.name}: ${formatFetchError(error)}`);
    }
  }

  throw new Error(`X trend pages unavailable: ${errors.join(' | ')}`);
}

async function fetchTrendPage(url) {
  try {
    const response = await fetchWithTimeout(url, { headers: BROWSER_HEADERS }, 15000);
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { httpStatus: response.status });
    return await response.text();
  } catch (error) {
    // Only a refused or failed transport is retried with curl; an empty page is handled by the parser.
    if (process.env.X_CURL_FALLBACK === '0') throw error;
    try {
      return await requestWithCurl(url, BROWSER_HEADERS, 20000);
    } catch (curlError) {
      throw new Error(`${error.message}; curl: ${curlError.message}`);
    }
  }
}

function parseGetDayTrends(html) {
  const table = String(html).match(/<table[^>]*class="[^"]*\branking\b[^"]*"[^>]*>([\s\S]*?)<\/table>/);
  if (!table) return [];
  const rows = [];
  const rowPattern = /<th[^>]*class="pos"[^>]*>\s*\d+\s*<\/th>\s*<td[^>]*class="main"[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>([\s\S]*?)<\/td>/g;
  let match;
  while ((match = rowPattern.exec(table[1])) !== null) {
    const title = decodeHtml(stripTags(match[1])).trim();
    if (!title) continue;
    const count = match[2].match(/([\d.]+)\s*([KM]?)\s*tweets/i);
    rows.push({
      title,
      url: `https://x.com/search?q=${encodeURIComponent(title)}`,
      heat: count ? Math.round(Number(count[1]) * ({ K: 1e3, M: 1e6 }[count[2].toUpperCase()] || 1)) : null
    });
  }
  return rows;
}

function parseTrends24(html) {
  const latestList = html.match(/<ol class=trend-card__list>([\s\S]*?)<\/ol>/);
  if (!latestList) return [];

  const rows = [];
  const linkPattern = /<a\s+href="([^"]+)"[^>]*class=trend-link[^>]*>([\s\S]*?)<\/a>[\s\S]*?<span class=tweet-count[^>]*data-count=(?:"([^"]*)"|([^\s>"]*))/g;
  let match;

  while ((match = linkPattern.exec(latestList[1])) !== null) {
    const title = decodeHtml(stripTags(match[2])).trim();
    if (!title) continue;

    rows.push({
      title,
      url: normalizeXSearchUrl(decodeHtml(match[1])),
      heat: parseHeat(match[3] ?? match[4])
    });
  }

  return rows;
}

function requestWithCurl(url, headers, timeoutMs) {
  const args = ['--location', '--silent', '--show-error', '--compressed', '--max-time', String(Math.ceil(timeoutMs / 1000)),
    '--write-out', '\n%{http_code}'];
  for (const [name, value] of Object.entries(headers)) args.push('--header', `${name}: ${value}`);
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile('curl', args, { timeout: timeoutMs + 2000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) return reject(new Error((stderr || error.message).trim()));
      const split = stdout.lastIndexOf('\n');
      const status = Number(stdout.slice(split + 1));
      if (status < 200 || status >= 300) return reject(new Error(`HTTP ${status}`));
      resolve(stdout.slice(0, split));
    });
  });
}

function normalizeXSearchUrl(url) {
  if (!url) return 'https://x.com/explore/tabs/trending';
  return url.replace('https://twitter.com/search', 'https://x.com/search');
}

async function fetchXEndpoint(endpoint, headers) {
  try {
    return await fetchWithTimeout(endpoint, { headers });
  } catch (error) {
    if (process.platform !== 'win32') {
      throw error;
    }

    return fetchJsonWithPowerShell(endpoint, headers);
  }
}

function normalizeXTrends(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.data?.trends)) return payload.data.trends;
  if (Array.isArray(payload?.trends)) return payload.trends;
  if (Array.isArray(payload?.results)) return payload.results;
  return [];
}

function sampleXTrends(region, message = '', sourceType = 'sample') {
  const rows = [
    ['#AIProducts', 325000, 'tech'],
    ['Open Source Security', 122000, 'tech'],
    ['Champions League Final', 890000, 'sports'],
    ['Global Markets', 211000, 'business'],
    ['New Movie Trailer', 456000, 'entertainment'],
    ['Climate Summit', 175000, 'world'],
    ['Productivity Apps', 94000, 'tech'],
    ['Space Launch', 266000, 'science']
  ];

  return rows.map(([title, heat, category], index) =>
    createTrend({
      platform: 'x',
      title,
      rank: index + 1,
      heat,
      url: `https://x.com/search?q=${encodeURIComponent(title)}`,
      region,
      category,
      tags: ['x', 'sample'],
      summary: 'Sample X trend shown until the official API is configured.',
      sourceType,
      sourceMessage: message
    })
  );
}

function stripTags(value = '') {
  return value.replace(/<[^>]+>/g, '');
}

function decodeHtml(value = '') {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function parseHeat(value = '') {
  const clean = String(value).replace(/[^\d]/g, '');
  return clean ? Number(clean) : null;
}

function inferCategory(title) {
  const value = title.toLowerCase();
  if (value.includes('ai') || value.includes('security') || value.includes('app')) return 'tech';
  if (value.includes('league') || value.includes('cup')) return 'sports';
  if (value.includes('market') || value.includes('stock')) return 'business';
  if (value.includes('movie') || value.includes('music')) return 'entertainment';
  return 'general';
}

function formatFetchError(error) {
  const cause = error.cause;
  const parts = [error.message];

  if (cause?.code) {
    parts.push(cause.code);
  }

  if (cause?.message && cause.message !== error.message) {
    parts.push(cause.message);
  }

  return parts.filter(Boolean).join(' / ');
}

module.exports = {
  fetchXTrends,
  parseTrends24,
  parseGetDayTrends
};
