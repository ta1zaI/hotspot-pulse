const { fetchTikTokTrends } = require('../connectors/tiktok');
const { fetchWeiboTrends } = require('../connectors/weibo');
const { fetchXTrends } = require('../connectors/x');
const { fetchRedditTrends } = require('../connectors/reddit');
const { fetchGamerskyTrends } = require('../connectors/gamersky');
const { fetchThreeDmTrends } = require('../connectors/threeDm');
const { fetchYystvTrends } = require('../connectors/yystv');
const { fetchGcoresTrends } = require('../connectors/gcores');
const { fetchBilibiliDailyTrends } = require('../connectors/bilibiliDaily');
const { fetchBilibiliWeeklyTrends } = require('../connectors/bilibiliWeekly');
const { fetchGameresTrends } = require('../connectors/gameres');
const { fetchNadianshiTrends } = require('../connectors/nadianshi');
const { fetchGamelookTrends } = require('../connectors/gamelook');
const { fetchAiHotTrends } = require('../connectors/aihot');
const { fetchSteamTrends } = require('../connectors/steam');
const { fetchImdbMovieTrends } = require('../connectors/imdb');
const {
  fetchDoubanMovieTrends,
  fetchDoubanNowPlayingTrends,
  fetchDoubanTvTrends
} = require('../connectors/douban');
const { aggregateTrends } = require('./aggregator');
const { loadEnv } = require('./env');
const { readSnapshot, readSourceCache, writeSnapshot, writeSourceCache } = require('./store');
const { CATEGORY_REGISTRY, PLATFORM_REGISTRY, classifyTrend, getPlatformMeta } = require('./taxonomy');

loadEnv();

const CONNECTORS = [
  { ...PLATFORM_REGISTRY.weibo, run: fetchWeiboTrends },
  { ...PLATFORM_REGISTRY.steam, run: fetchSteamTrends },
  { ...PLATFORM_REGISTRY.imdb_movie, run: fetchImdbMovieTrends },
  { ...PLATFORM_REGISTRY.gamersky, run: fetchGamerskyTrends },
  { ...PLATFORM_REGISTRY.threedm, run: fetchThreeDmTrends },
  { ...PLATFORM_REGISTRY.yystv, run: fetchYystvTrends },
  { ...PLATFORM_REGISTRY.gcores, run: fetchGcoresTrends },
  { ...PLATFORM_REGISTRY.gameres, run: fetchGameresTrends },
  { ...PLATFORM_REGISTRY.nadianshi, run: fetchNadianshiTrends },
  { ...PLATFORM_REGISTRY.gamelook, run: fetchGamelookTrends },
  { ...PLATFORM_REGISTRY.aihot, run: fetchAiHotTrends },
  { ...PLATFORM_REGISTRY.bilibili_daily, run: fetchBilibiliDailyTrends },
  { ...PLATFORM_REGISTRY.bilibili_weekly, run: fetchBilibiliWeeklyTrends },
  { ...PLATFORM_REGISTRY.douban_nowplaying, run: fetchDoubanNowPlayingTrends },
  { ...PLATFORM_REGISTRY.douban_movie, run: fetchDoubanMovieTrends },
  { ...PLATFORM_REGISTRY.douban_tv, run: fetchDoubanTvTrends },
  { ...PLATFORM_REGISTRY.x, run: fetchXTrends },
  // Reddit is off: public RSS ended on 2026-11-13 and the Trends API Reddit boards stopped
  // updating (last snapshot 2026-10-27). Set REDDIT_ENABLED=1 to bring it back.
  ...(process.env.REDDIT_ENABLED === '1' ? [{ ...PLATFORM_REGISTRY.reddit, run: fetchRedditTrends }] : []),
  { ...PLATFORM_REGISTRY.tiktok, run: fetchTikTokTrends }
];

async function collectTrends({ region = 'global', onProgress = null } = {}) {
  const connectors = activeConnectors();
  const previousSnapshot = await readSnapshot();
  const sourceCache = await readSourceCache();
  let completed = 0;

  onProgress?.({
    phase: 'running',
    total: connectors.length,
    completed,
    current: '',
    connectors: []
  });

  const settled = await Promise.all(
    connectors.map(async (connector) => {
      onProgress?.({
        phase: 'running',
        total: connectors.length,
        completed,
        current: connector.label
      });

      try {
        const rows = await connector.run({ region: connector.id === 'weibo' ? 'cn' : region });
        // An empty chart is a failed refresh, not a valid result: keep the last good data instead.
        if (!Array.isArray(rows) || !rows.length) {
          throw new Error(`${connector.label} 本次未返回任何条目`);
        }
        const result = {
          status: 'fulfilled',
          connector,
          items: rows
        };
        completed += 1;
        onProgress?.({
          phase: 'running',
          total: connectors.length,
          completed,
          current: connector.label,
          connector: {
            id: connector.id,
            label: connector.label,
            status: 'live',
            itemCount: result.items.length
          }
        });
        return result;
      } catch (error) {
        completed += 1;
        onProgress?.({
          phase: 'running',
          total: connectors.length,
          completed,
          current: connector.label,
          connector: {
            id: connector.id,
            label: connector.label,
            status: 'error',
            message: error.message || String(error)
          }
        });

        return {
          status: 'rejected',
          connector,
          error
        };
      }
    })
  );

  const errors = [];
  const items = [];
  const connectorStatuses = [];

  for (const result of settled) {
    if (result.status === 'fulfilled') {
      const enrichedItems = result.items.map(enrichTrendItem);
      const liveItems = enrichedItems.filter(isSuccessfulItem);
      const cachedItems = cachedItemsForConnector(sourceCache, result.connector.id);
      if (!liveItems.length && cachedItems) {
        // Sample rows (e.g. sample-fallback) must not replace the last real chart.
        items.push(...cachedItems);
        connectorStatuses.push(toCachedConnectorStatus(
          result.connector,
          cachedItems,
          enrichedItems[0]?.sourceMessage || 'source returned sample rows only'
        ));
        continue;
      }
      items.push(...enrichedItems);
      if (liveItems.length) {
        sourceCache[result.connector.id] = {
          updatedAt: new Date().toISOString(),
          items: liveItems
        };
      }
      connectorStatuses.push(toConnectorStatus(result.connector, enrichedItems));
    } else {
      const message = result.error?.message || String(result.error);
      const previousItems = cachedItemsForConnector(sourceCache, result.connector.id)
        || previousItemsForConnector(previousSnapshot, result.connector.id);
      errors.push(`${result.connector.label}: ${message}`);
      if (previousItems.length) {
        items.push(...previousItems);
        connectorStatuses.push(toCachedConnectorStatus(result.connector, previousItems, message));
      } else {
        connectorStatuses.push({
          ...result.connector,
          status: 'error',
          sourceType: 'error',
          itemCount: 0,
          message
        });
      }
    }
  }

  const clusters = aggregateTrends(items.filter(includeInAggregate));
  const snapshot = {
    generatedAt: new Date().toISOString(),
    region,
    items,
    clusters,
    errors,
    connectors: connectorStatuses
    ,
    platformGroups: [
      { id: 'domestic', label: '国内' },
      { id: 'overseas', label: '海外' }
    ],
    categories: Object.entries(CATEGORY_REGISTRY)
      .map(([id, value]) => ({ id, label: value.label, order: value.order }))
      .sort((a, b) => a.order - b.order)
  };

  await writeSnapshot(snapshot);
  await writeSourceCache(sourceCache);
  return snapshot;
}

function activeConnectors() {
  const configured = String(process.env.ACTIVE_PLATFORMS || '').trim();
  if (!configured) return CONNECTORS;

  const ids = new Set(
    configured
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );
  return CONNECTORS.filter((connector) => ids.has(connector.id));
}

function previousItemsForConnector(snapshot, platformId) {
  return (snapshot?.items || []).filter((item) => item.platform === platformId && isSuccessfulItem(item));
}

function cachedItemsForConnector(cache, platformId) {
  const items = cache?.[platformId]?.items?.filter(isSuccessfulItem);
  return Array.isArray(items) && items.length ? items : null;
}

function isSuccessfulItem(item) {
  return ['api', 'public-page', 'public-api', 'custom-json', 'rss', 'public-proxy'].includes(item?.sourceType);
}

function includeInAggregate(item) {
  return ![
    'steam',
    'imdb_movie',
    'bilibili_daily',
    'bilibili_weekly',
    'douban_nowplaying',
    'douban_movie',
    'douban_tv',
    'reddit',
    'tiktok',
    'x'
  ].includes(item.platform);
}

function enrichTrendItem(item) {
  const platform = getPlatformMeta(item.platform);

  return {
    ...item,
    platformLabel: platform.label,
    platformGroup: platform.group,
    platformGroupLabel: platform.groupLabel,
    category: classifyTrend(item.title, item.category, item.platform)
  };
}

function toConnectorStatus(connector, items) {
  const sourceTypes = [...new Set(items.map((item) => item.sourceType || 'sample'))];
  const hasLive = sourceTypes.some((sourceType) =>
    ['api', 'public-page', 'public-api', 'custom-json', 'rss', 'public-proxy'].includes(sourceType)
  );
  const hasFallback = sourceTypes.some((sourceType) => sourceType.includes('fallback'));

  return {
    id: connector.id,
    label: connector.label,
    group: connector.group,
    groupLabel: connector.groupLabel,
    market: connector.market,
    type: connector.type,
    typeLabel: connector.typeLabel,
    status: hasLive ? 'live' : hasFallback ? 'fallback' : 'sample',
    sourceType: sourceTypes.join(', '),
    itemCount: items.length,
    message: items[0]?.sourceMessage || ''
  };
}

function toCachedConnectorStatus(connector, items, errorMessage) {
  return {
    id: connector.id,
    label: connector.label,
    group: connector.group,
    groupLabel: connector.groupLabel,
    market: connector.market,
    type: connector.type,
    typeLabel: connector.typeLabel,
    status: 'fallback',
    sourceType: 'stale-cache',
    itemCount: items.length,
    message: `Using last successful data. Latest refresh failed: ${errorMessage}`
  };
}

module.exports = {
  collectTrends,
  CONNECTORS,
  activeConnectors
};
