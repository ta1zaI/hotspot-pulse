const { fetchRssTrends } = require('./rss');
const { requestText } = require('./request');
const { createTrend } = require('./shared');

const GAMERSKY_NEWS_URL = 'https://www.gamersky.com/news/';

function parseGamerskyNews(html, { region = 'cn', limit = 20 } = {}) {
  const items = [];
  const seen = new Set();
  for (const match of String(html).matchAll(/<a\b[^>]*href="(https:\/\/www\.gamersky\.com\/news\/\d+\/\d+\.shtml)"[^>]*>([^<>]+)<\/a>/gi)) {
    const [, url, rawTitle] = match;
    const title = rawTitle.trim();
    if (!title || seen.has(url)) continue;
    seen.add(url);
    items.push(createTrend({ platform: 'gamersky', region, category: 'gaming',
      title, url, rank: items.length + 1, sourceType: 'public-page',
      tags: ['gamersky', 'gaming'],
      sourceMessage: '游民星空官网新闻列表：' + GAMERSKY_NEWS_URL }));
    if (items.length === limit) break;
  }
  return items;
}

async function fetchGamerskyTrends({ region = 'cn' } = {}) {
  // The official page is tried first; GAMERSKY_RSS_URL only changes the backup feed.
  // Set GAMERSKY_SOURCE=rss to skip the page entirely.
  if (String(process.env.GAMERSKY_SOURCE || 'page-first').toLowerCase() !== 'rss') {
    try {
      const html = await requestText(GAMERSKY_NEWS_URL, { headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' } }, 8000);
      const items = parseGamerskyNews(html, { region });
      if (items.length) return items;
    } catch {
      // Use the existing feeds when the official page is unavailable.
    }
  }
  return fetchRssTrends({
    platform: 'gamersky',
    region,
    category: 'gaming',
    limit: 20,
    sourceMessagePrefix: 'Gamersky RSSHub',
    sources: [
      process.env.GAMERSKY_RSS_URL || 'https://rsshub.rssforever.com/gamersky/news',
      'https://rsshub.ktachibana.party/gamersky/news',
      'https://rsshub.noxussj.top/gamersky/news'
    ]
  });
}

module.exports = {
  fetchGamerskyTrends,
  parseGamerskyNews
};
