// Shared client for https://trendsapi.ai (free plan: 100 requests a month, 1 request per 10 rows).
// IMDb, Reddit and the TikTok backup all draw from the same key, so every board here has a refresh
// interval, the stored cache is reused between runs, and a local monthly budget stops calls early.
const { createTrend } = require('./shared');
const { requestJson } = require('./request');
const { readSourceCache, readJson, writeJson } = require('../services/store');

const ENDPOINT = 'https://api.trendsapi.ai/api';
const DAY_MS = 24 * 60 * 60 * 1000;
const memory = new Map();
const pending = new Map();
// Boards found stale are not requested again until their refresh interval passes.
const staleUntil = new Map();

function monthlyBudget() {
  return Math.max(0, Number(process.env.TRENDS_API_MONTHLY_BUDGET || 90));
}

function currentMonth(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

function requestCost(limit) {
  return Math.ceil(limit / 10);
}

async function readUsage(now = Date.now()) {
  const usage = await readJson('trends-api-usage', null);
  const month = currentMonth(now);
  return usage?.month === month ? usage : { month, used: 0, calls: [] };
}

async function recordUsage(type, charged, now = Date.now()) {
  const usage = await readUsage(now);
  usage.used += charged;
  usage.calls = [...(usage.calls || []), { at: new Date(now).toISOString(), type, charged }].slice(-60);
  await writeJson('trends-api-usage', usage);
  return usage;
}

// Trends API answers 401 missing_api_key / 403 invalid_api_key; other errors come inside HTTP 200.
function describeTrendsApiError(error, label) {
  if (error.errorCode === 'invalid_api_key') {
    return `${label}：Trends API 拒绝了 TRENDS_API_KEY（invalid_api_key：密钥填错或已在 trendsapi.ai/account 重新生成，请到账号页复制当前密钥）`;
  }
  if (error.errorCode === 'missing_api_key') return `${label}：Trends API 未收到 TRENDS_API_KEY`;
  return `${label}：${error.message}`;
}

function unwrapEnvelope(payload, label) {
  if (payload && Object.hasOwn(payload, 'statusCode')) {
    const body = typeof payload.body === 'string' ? safeJson(payload.body) : payload.body;
    if (Number(payload.statusCode) !== 200) {
      const code = typeof body?.error === 'string' ? `，${body.error}` : '';
      throw new Error(`${label}数据服务请求失败（${payload.statusCode}${code}）`);
    }
    if (!body) throw new Error(`${label}数据服务返回了无法解析的内容`);
    return body;
  }
  return payload;
}

// Rows are documented as [rank, keyword]; objects are accepted too so a format change does not
// silently empty a board.
function boardRows(payload, { type, label, maxRank = Infinity }) {
  payload = unwrapEnvelope(payload, label);
  if (payload?.type !== type) throw new Error(`${label}数据服务返回了错误的榜单类型`);
  const rows = payload.data || payload.trends;
  if (!Array.isArray(rows)) throw new Error(`${label}数据服务未返回榜单`);
  const stamp = payload.as_of_ts || payload.timestamp;
  const sourceUpdatedAt = Number.isFinite(Date.parse(stamp)) ? new Date(stamp).toISOString() : null;
  const seen = new Set();
  const result = rows.flatMap((row) => {
    const rank = Number(Array.isArray(row) ? row[0] : row?.rank);
    const raw = Array.isArray(row) ? row[1] : row?.title ?? row?.keyword ?? row?.name;
    const title = typeof raw === 'string' ? raw.trim() : '';
    const extra = Array.isArray(row) ? {} : row;
    if (!Number.isInteger(rank) || rank < 1 || rank > maxRank || !title || seen.has(rank)) return [];
    seen.add(rank);
    return [{ rank, title, extra }];
  }).sort((a, b) => a.rank - b.rank);
  if (!result.length) throw new Error(`${label}数据服务返回了空榜单`);
  return { rows: result, sourceUpdatedAt };
}

function isFreshBoardCache(items, { region, tag, maxAgeMs }, now = Date.now()) {
  return Array.isArray(items) && items.length > 0 && items.every((item) => {
    const age = now - Date.parse(item.capturedAt);
    return item.region === region && item.tags?.includes(tag) && age >= 0 && age < maxAgeMs;
  });
}

// Fetches one board at most once per maxAgeMs, shared across concurrent callers.
async function loadBoard({ platform, type, limit, region, maxAgeMs, maxSourceAgeMs = 3 * DAY_MS, label, extraBody = {}, toItems }) {
  const cacheKey = `${platform}:${region}`;
  const cacheOptions = { region, tag: 'trends-api', maxAgeMs };
  if (isFreshBoardCache(memory.get(cacheKey), cacheOptions)) return memory.get(cacheKey);
  if (pending.has(cacheKey)) return pending.get(cacheKey);
  const stale = staleUntil.get(cacheKey);
  if (stale && stale.until > Date.now()) throw new Error(stale.message);

  const job = (async () => {
    const stored = (await readSourceCache())[platform]?.items;
    if (isFreshBoardCache(stored, cacheOptions)) return stored;

    const key = String(process.env.TRENDS_API_KEY || '').trim();
    if (!key) throw new Error(`${label}尚未配置 TRENDS_API_KEY`);

    const cost = requestCost(limit);
    const usage = await readUsage();
    if (usage.used + cost > monthlyBudget()) {
      throw new Error(`${label}：本月 Trends API 本地预算已用 ${usage.used}/${monthlyBudget()} 次，暂停请求以免超出免费额度`);
    }

    let payload;
    try {
      payload = await requestJson(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ mode: 'get_top_trends', type, limit, ...extraBody })
      }, 65000);
    } catch (error) {
      throw new Error(describeTrendsApiError(error, label));
    }
    // Failed calls are free; a delivered board is charged even if parsing it fails later.
    const body = unwrapEnvelope(payload, label);
    await recordUsage(type, Number(body?.requests_charged) || cost);
    const items = toItems(body);
    try {
      assertFreshSource(items, { maxSourceAgeMs, label });
    } catch (error) {
      staleUntil.set(cacheKey, { until: Date.now() + maxAgeMs, message: error.message });
      throw error;
    }
    return items;
  })();

  pending.set(cacheKey, job);
  try {
    const items = await job;
    memory.set(cacheKey, items);
    return items;
  } finally {
    pending.delete(cacheKey);
  }
}

// A board the provider stopped updating must not be shown as today's chart.
function assertFreshSource(items, { maxSourceAgeMs, label }, now = Date.now()) {
  const stamp = Date.parse(items[0]?.sourceUpdatedAt);
  if (!Number.isFinite(stamp) || now - stamp <= maxSourceAgeMs) return;
  const days = Math.floor((now - stamp) / DAY_MS);
  throw new Error(`${label}：数据源停在 ${new Date(stamp).toISOString().slice(0, 10)}（${days} 天未更新），不作为当前榜单发布`);
}

function boardTrend({ platform, region, title, rank, url, category, tags, summary, type, sourceUpdatedAt, note = '' }) {
  return {
    ...createTrend({
      platform, title, rank, region, url, category,
      tags: [...tags, 'trends-api'],
      summary,
      sourceType: 'public-api',
      sourceMessage: `${type} via Trends API (trendsapi.ai)${note}.${sourceUpdatedAt ? ` Source timestamp: ${sourceUpdatedAt}.` : ''}`
    }),
    sourceUpdatedAt
  };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function resetTrendsApiMemory() {
  memory.clear();
  pending.clear();
  staleUntil.clear();
}

module.exports = {
  DAY_MS,
  boardRows,
  boardTrend,
  isFreshBoardCache,
  loadBoard,
  readUsage,
  requestCost,
  resetTrendsApiMemory,
  unwrapEnvelope
};
