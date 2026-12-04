const { createTrend, fetchWithTimeout } = require('./shared');
const { boardRows, boardTrend, loadBoard } = require('./trendsApi');

// Reddit shut down public RSS on 2026-11-13 and closed new public API access; the front-page
// "Reddit Hot Posts" board now comes from Trends API, sharing TRENDS_API_KEY with IMDb.
const HOT_TYPE = 'Reddit Hot Posts';

async function fetchRedditTrends({ region = 'global' } = {}) {
  if (process.env.REDDIT_TRENDS_URL) {
    return fetchCustomRedditSource(region);
  }

  const limit = Math.min(30, Math.max(10, Math.round(Number(process.env.REDDIT_LIMIT || 10) / 10) * 10));
  const hours = Math.max(1, Number(process.env.REDDIT_REFRESH_HOURS || 24));
  return loadBoard({
    platform: 'reddit', type: HOT_TYPE, limit, region, maxAgeMs: hours * 60 * 60 * 1000,
    label: 'Reddit 热帖',
    toItems: (payload) => parseRedditHotPosts(payload, { region })
  });
}

function parseRedditHotPosts(payload, { region = 'global' } = {}) {
  const { rows, sourceUpdatedAt } = boardRows(payload, { type: HOT_TYPE, label: 'Reddit ' });
  return rows.map(({ rank, title, extra }) => {
    const community = typeof extra.subreddit === 'string' && extra.subreddit
      ? (extra.subreddit.startsWith('r/') ? extra.subreddit : `r/${extra.subreddit}`)
      : '';
    return boardTrend({
      platform: 'reddit', title, rank, region, type: HOT_TYPE, sourceUpdatedAt,
      url: redditUrl(extra.url || extra.permalink) || `https://www.reddit.com/search/?q=${encodeURIComponent(title)}`,
      category: inferCategory(`${title} ${community}`),
      tags: ['reddit', 'hot', community].filter(Boolean),
      summary: [community, 'Reddit 首页热帖'].filter(Boolean).join(' · '),
      note: ': Reddit front page hot posts'
    });
  });
}

function redditUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value, 'https://www.reddit.com');
    return url.protocol === 'https:' && /(^|\.)reddit\.com$/.test(url.hostname) ? url.href : '';
  } catch {
    return '';
  }
}

async function fetchCustomRedditSource(region) {
  const endpoint = process.env.REDDIT_TRENDS_URL;

  try {
    const headers = { Accept: 'application/json' };
    if (process.env.REDDIT_TRENDS_BEARER_TOKEN) {
      headers.Authorization = `Bearer ${process.env.REDDIT_TRENDS_BEARER_TOKEN}`;
    }
    if (process.env.REDDIT_TRENDS_API_KEY) {
      headers[process.env.REDDIT_TRENDS_API_KEY_HEADER || 'X-API-Key'] = process.env.REDDIT_TRENDS_API_KEY;
    }

    const response = await fetchWithTimeout(endpoint, { headers }, Number(process.env.REDDIT_DIRECT_TIMEOUT_MS || 6000));
    if (!response.ok) {
      throw new Error(`Reddit custom source failed with ${response.status}`);
    }

    const payload = await response.json();
    const rows = normalizeCustomRows(payload);
    if (!rows.length) {
      throw new Error('Reddit custom source returned no rows.');
    }

    return rows.slice(0, 50).map((item, index) => {
      const title = item.title || item.name || item.text || `Reddit post ${index + 1}`;
      const subredditName = item.subreddit || item.community || item.source || 'reddit';

      return createTrend({
        platform: 'reddit',
        title,
        rank: Number(item.rank || item.position || index + 1),
        heat: Number(item.heat || item.score || item.ups || item.num_comments || 0) || null,
        url: item.url || item.permalink || 'https://www.reddit.com/',
        region: item.region || region,
        category: item.category || inferCategory(`${title} ${subredditName}`),
        tags: ['reddit', subredditName, 'custom-json'],
        summary: item.summary || subredditName,
        sourceType: 'custom-json',
        sourceMessage: `Reddit connected through REDDIT_TRENDS_URL: ${endpoint}.`
      });
    });
  } catch (error) {
    throw new Error(`Reddit custom source failed: ${formatFetchError(error)}`);
  }
}

function normalizeCustomRows(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.posts)) return payload.posts;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.trends)) return payload.trends;
  return [];
}

function inferCategory(value = '') {
  const text = String(value).toLowerCase();
  if (/ai|tech|software|programming|privacy|security|iphone|android|gadget/.test(text)) return 'tech';
  if (/movie|film|music|television|tv|celebrity|trailer/.test(text)) return 'entertainment';
  if (/game|gaming|nintendo|steam|xbox|playstation/.test(text)) return 'gaming';
  if (/finance|stock|market|money|business|economy/.test(text)) return 'finance';
  if (/sport|nba|nfl|soccer|football|baseball|hockey/.test(text)) return 'sports';
  if (/space|science|climate|biology|physics/.test(text)) return 'science';
  if (/travel|city|hotel|flight/.test(text)) return 'travel';
  if (/food|recipe|cooking|restaurant/.test(text)) return 'food';
  if (/health|fitness|doctor|medical/.test(text)) return 'health';
  if (/school|learn|todayilearned|education/.test(text)) return 'education';
  if (/news|world|politics|government|election/.test(text)) return 'politics';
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
  fetchRedditTrends,
  parseRedditHotPosts
};
