const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseRedditHotPosts, fetchRedditTrends } = require('../src/connectors/reddit');
const { setStoreAdapter } = require('../src/services/store');
const { resetTrendsApiMemory } = require('../src/connectors/trendsApi');
const { parseCreativeCenterHashtags, fetchTikTokTrends } = require('../src/connectors/tiktok');
const { requestJson } = require('../src/connectors/request');

// Live shape of a Trends API board: [rank, title] rows inside an optional {statusCode, body} envelope.
const asOf = new Date(Math.floor(Date.now() / 3600000) * 3600000 - 3600000).toISOString();
const hotPosts = { type: 'Reddit Hot Posts', as_of_ts: asOf, count: 3, requests_charged: 1,
  data: [[2, 'Second & more'], [1, 'First post'], [1, 'Duplicate rank'], [0, 'bad'], [3, '  ']] };

test('Reddit hot posts keep provider ranks, never invent scores and link to a Reddit search', () => {
  const items = parseRedditHotPosts({ statusCode: 200, body: JSON.stringify(hotPosts) });
  assert.deepEqual(items.map((item) => [item.rank, item.title]), [[1, 'First post'], [2, 'Second & more']]);
  assert.equal(items[0].heat, null);
  assert.equal(items[0].url, 'https://www.reddit.com/search/?q=First%20post');
  assert.equal(items[0].sourceUpdatedAt, asOf);
  assert.match(items[0].sourceMessage, /Reddit Hot Posts via Trends API/);
  const linked = parseRedditHotPosts({ type: 'Reddit Hot Posts', data: [
    { rank: 1, title: 'Obj', subreddit: 'movies', url: '/r/movies/comments/abc/x/' },
    { rank: 2, title: 'Evil', url: 'javascript:alert(1)' }
  ] });
  assert.equal(linked[0].url, 'https://www.reddit.com/r/movies/comments/abc/x/');
  assert.match(linked[0].summary, /^r\/movies/);
  assert.match(linked[1].url, /^https:\/\/www\.reddit\.com\/search/);
  assert.throws(() => parseRedditHotPosts({ type: 'IMDb MOVIEmeter', data: [[1, 'x']] }), /错误的榜单类型/);
  assert.throws(() => parseRedditHotPosts({ statusCode: 429, body: '{"error":"monthly_limit_reached"}' }), /monthly_limit_reached/);
});

function useTrendsApi(t, { usage = null, cache = {} } = {}) {
  const previous = process.env.TRENDS_API_KEY;
  process.env.TRENDS_API_KEY = 'test-trends-key';
  const writes = {};
  resetTrendsApiMemory();
  setStoreAdapter({
    readJson: async (key, fallback) => key === 'source-cache' ? cache : key === 'trends-api-usage' ? (writes[key] || usage) : fallback,
    writeJson: async (key, value) => { writes[key] = value; }
  });
  t.after(() => {
    setStoreAdapter(null);
    resetTrendsApiMemory();
    if (previous === undefined) delete process.env.TRENDS_API_KEY;
    else process.env.TRENDS_API_KEY = previous;
  });
  return writes;
}

test('Reddit uses the shared Trends API key, records usage and reuses the board instead of calling again', async (t) => {
  const writes = useTrendsApi(t);
  let calls = 0;
  t.mock.method(global, 'fetch', async (url, options) => {
    calls += 1;
    assert.equal(url, 'https://api.trendsapi.ai/api');
    assert.equal(options.headers.Authorization, 'Bearer test-trends-key');
    assert.deepEqual(JSON.parse(options.body), { mode: 'get_top_trends', type: 'Reddit Hot Posts', limit: 10 });
    return Response.json(hotPosts);
  });
  const [first, second] = await Promise.all([fetchRedditTrends(), fetchRedditTrends()]);
  assert.equal(first.length, 2);
  assert.equal(second[0].capturedAt, first[0].capturedAt);
  await fetchRedditTrends();
  assert.equal(calls, 1);
  assert.equal(writes['trends-api-usage'].used, 1);
  assert.equal(JSON.stringify(writes).includes('test-trends-key'), false);
});

test('Trends API calls stop at the local monthly budget, before any request is made', async (t) => {
  useTrendsApi(t, { usage: { month: new Date().toISOString().slice(0, 7), used: 90, calls: [] } });
  t.mock.method(global, 'fetch', async () => { throw new Error('should not be called'); });
  await assert.rejects(fetchRedditTrends(), /本地预算已用 90\/90/);
});

test('TikTok accepts the new API format and rejects empty or failed responses', () => {
  const rows = parseCreativeCenterHashtags({ BaseResp: { StatusCode: 0 }, items: [
    { hashtagName: 'Cinema', rankIndex: 1, vv: 123 },
    { hashtagName: 'cinema', rankIndex: 2 }, null, { hashtagID: '3' }
  ] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rankIndex, 1);
  assert.throws(() => parseCreativeCenterHashtags({ BaseResp: { StatusCode: 1 }, items: rows }));
  assert.throws(() => parseCreativeCenterHashtags({ BaseResp: { StatusCode: 0 }, items: [] }));
});

test('TikTok uses the new request fields and throws on failure instead of returning samples', async (t) => {
  pinEnv(t, { TIKTOK_SOURCE: 'creative-center', TIKTOK_COOKIE: undefined });
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.match(url, /KnowledgeAPI\/GetHashtagList$/);
    assert.equal(options.method, 'POST');
    assert.equal(JSON.parse(options.body).timeRange, 7);
    return new Response(JSON.stringify({ BaseResp: { StatusCode: 0 }, items: [{ hashtagName: 'film', rankIndex: 2, vv: 55, publishCnt: 100 }] }));
  });
  const items = await fetchTikTokTrends();
  assert.equal(items[0].rank, 2);
  assert.equal(items[0].heat, 55);
  global.fetch = async () => new Response('Unavailable', { status: 503 });
  await assert.rejects(fetchTikTokTrends(), /503/);
});

test('Transport fallback preserves JSON body and authorization without shell interpolation', async (t) => {
  const http = require('node:http');
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.end(JSON.stringify({ authorization: req.headers.authorization, body: JSON.parse(body) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.mock.method(global, 'fetch', async () => { throw new Error('Simulated TLS transport failure'); });
  try {
    const body = { text: 'a "quote" and a \\slash and $()' };
    const result = await requestJson(`http://127.0.0.1:${server.address().port}/`, {
      method: 'POST', headers: { Authorization: 'Bearer test-only', 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    }, 2000);
    assert.equal(result.authorization, 'Bearer test-only');
    assert.deepEqual(result.body, body);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

function pinEnv(t, values) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

// These tests cover the Creative Center paging logic, which is no longer the default source.
function useTikTokTestSession(t) {
  pinEnv(t, { TIKTOK_COOKIE: 'sessionid=test-session-only', TIKTOK_SOURCE: 'creative-center' });
}

test('TikTok sends the configured session, follows pagination, and returns more than 30 rows without leaking cookies', async (t) => {
  useTikTokTestSession(t);
  const pages = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(options.headers.Cookie, 'sessionid=test-session-only');
    const { page, limit } = JSON.parse(options.body);
    pages.push(page);
    const items = Array.from({ length: page === 1 ? limit : 15 }, (_, i) => ({
      hashtagName: `topic${(page - 1) * limit + i + 1}`, rankIndex: (page - 1) * limit + i + 1
    }));
    return Response.json({ BaseResp: { StatusCode: 0 }, items, pagination: { hasMore: page === 1, totalCount: 35 } });
  });
  const items = await fetchTikTokTrends();
  assert.deepEqual(pages, [1, 2]);
  assert.equal(items.length, 35);
  assert.equal(items.at(-1).rank, 35);
  assert.match(items[0].sourceMessage, /authenticated chart/);
  assert.equal(JSON.stringify(items).includes('test-session-only'), false);
});

test('TikTok does not publish a partial chart when a later page fails or a session expires', async (t) => {
  useTikTokTestSession(t);
  const items = Array.from({ length: 20 }, (_, i) => ({ hashtagName: `topic${i}`, rankIndex: i + 1 }));
  t.mock.method(global, 'fetch', async (url, options) => JSON.parse(options.body).page === 1
    ? Response.json({ BaseResp: { StatusCode: 0 }, items, pagination: { hasMore: true } })
    : new Response('Expired', { status: 401 }));
  await assert.rejects(fetchTikTokTrends(), /401/);
  global.fetch = async () => Response.json({ BaseResp: { StatusCode: 0 }, items: items.slice(0, 3) });
  await assert.rejects(fetchTikTokTrends(), /TIKTOK_COOKIE/);
});

test('TikTok stops on a server repeating the same page instead of looping indefinitely', async (t) => {
  useTikTokTestSession(t);
  let requests = 0;
  t.mock.method(global, 'fetch', async () => {
    requests += 1;
    return Response.json({ BaseResp: { StatusCode: 0 },
      items: Array.from({ length: 20 }, (_, i) => ({ hashtagName: `topic${i}`, rankIndex: i + 1 })),
      pagination: { hasMore: true }
    });
  });
  await assert.rejects(fetchTikTokTrends(), /分页/);
  assert.equal(requests, 2);
});

test('A Trends API board the provider stopped updating is rejected, so the last good chart stays', async (t) => {
  const writes = useTrendsApi(t);
  t.mock.method(global, 'fetch', async () => Response.json({ ...hotPosts, as_of_ts: '2026-10-27T20:01:34Z' }));
  await assert.rejects(fetchRedditTrends(), /数据源停在 2026-10-27/);
  assert.equal(writes['trends-api-usage'].used, 1);
});

test('A stale board is not requested again within its refresh interval', async (t) => {
  useTrendsApi(t);
  let calls = 0;
  t.mock.method(global, 'fetch', async () => { calls += 1; return Response.json({ ...hotPosts, as_of_ts: '2026-10-27T20:01:34Z' }); });
  await assert.rejects(fetchRedditTrends(), /数据源停在/);
  await assert.rejects(fetchRedditTrends(), /数据源停在/);
  assert.equal(calls, 1);
});
