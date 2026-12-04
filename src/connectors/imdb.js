const { DAY_MS, boardRows, boardTrend, isFreshBoardCache, loadBoard } = require('./trendsApi');

// IMDb MOVIEmeter is a daily board; the site only needs a weekly refresh of the free top 10.
const CACHE_MS = 7 * DAY_MS;
const TYPE = 'IMDb MOVIEmeter';

function parseImdbFeed(payload, region = 'global') {
  const { rows, sourceUpdatedAt } = boardRows(payload, { type: TYPE, label: 'IMDb ', maxRank: 10 });
  return rows.map(({ rank, title }) => boardTrend({
    platform: 'imdb_movie', title, rank, region, type: TYPE, sourceUpdatedAt,
    url: `https://www.imdb.com/find/?q=${encodeURIComponent(title)}&s=tt`,
    category: 'entertainment', tags: ['imdb', 'movie'],
    summary: `IMDb 电影人气榜第 ${rank} 名`,
    note: ' (free top 10)'
  }));
}

function isFreshImdbCache(items, region, now = Date.now()) {
  return isFreshBoardCache(items, { region, tag: 'trends-api', maxAgeMs: CACHE_MS }, now);
}

async function fetchImdbMovieTrends({ region = 'global' } = {}) {
  return loadBoard({
    platform: 'imdb_movie', type: TYPE, limit: 10, region, maxAgeMs: CACHE_MS, maxSourceAgeMs: 8 * DAY_MS, label: 'IMDb 电影人气榜',
    toItems: (payload) => parseImdbFeed(payload, region)
  });
}

module.exports = { fetchImdbMovieTrends, parseImdbFeed, isFreshImdbCache };
