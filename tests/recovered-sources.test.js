const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fetchAiHotTrends, parseAiHotItems, aiHotEndpoint } = require('../src/connectors/aihot');
const { fetchDoubanTvTrends, parseDoubanRecentHot } = require('../src/connectors/douban');
const { fetchGamerskyTrends, parseGamerskyNews } = require('../src/connectors/gamersky');
const { fetchImdbMovieTrends } = require('../src/connectors/imdb');
const { setStoreAdapter } = require('../src/services/store');
const { collectTrends } = require('../src/services/collector');
const { toPublicSnapshot } = require('../src/services/publicSnapshot');

function withEnv(t, values) {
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

// Shape copied from a live https://aihot.news/api/v1/items response (2026-12-04).
const aiHotPayload = {
  schemaVersion: 1,
  query: { mode: 'selected', window: '7d' },
  items: [
    {
      id: 'kpfau9nz82dhl4016wab9t01u',
      title: 'Qwen4-35B-A3B 支持 SGLang 本地运行',
      originalTitle: 'Qnow indeed!',
      summary: '千问官方转发 SGLang 的支持公告。',
      source: { name: 'X：通义千问 / Qwen (@Alibaba_Qwen)' },
      links: { aihot: 'https://aihot.news/items/kpfau9nz82dhl4016wab9t01u', original: 'https://x.com/Alibaba_Qwen/status/1' },
      publishedAt: '2026-12-04T02:53:54.000Z',
      category: 'ai-products'
    },
    { id: 'p2', title: '论文', links: { aihot: 'https://aihot.news/items/p2' }, publishedAt: 'bad', category: 'paper' },
    { id: 'empty', title: '   ' }
  ],
  page: { count: 3, hasMore: true }
};

test('AI HOT reads the v1 open API shape and keeps the original link and publish time', () => {
  const items = parseAiHotItems(aiHotPayload, { limit: 50 });
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://x.com/Alibaba_Qwen/status/1');
  assert.equal(items[0].aihotUrl, 'https://aihot.news/items/kpfau9nz82dhl4016wab9t01u');
  assert.equal(items[0].sourceName, 'X：通义千问 / Qwen (@Alibaba_Qwen)');
  assert.equal(items[0].capturedAt, '2026-12-04T02:53:54.000Z');
  assert.equal(items[0].sourceType, 'public-api');
  assert.equal(items[1].url, 'https://aihot.news/items/p2');
  assert.equal(items[1].category, 'science');
  assert.throws(() => parseAiHotItems({ items: [] }), /no items/);
});

test('AI HOT calls aihot.news v1 with compression and ignores the retired public endpoint', async (t) => {
  withEnv(t, { AIHOT_API_URL: 'https://aihot.virxact.com/api/public/items?mode=selected', AIHOT_MODE: undefined, AIHOT_LIMIT: '30' });
  assert.equal(aiHotEndpoint(30), 'https://aihot.news/api/v1/items?mode=selected&limit=30');
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url, 'https://aihot.news/api/v1/items?mode=selected&limit=30');
    assert.match(options.headers['Accept-Encoding'], /gzip/);
    return Response.json(aiHotPayload);
  });
  const items = await fetchAiHotTrends();
  assert.equal(items.length, 2);
  global.fetch = async () => Response.json({ detail: '/api/public/items 已于 2026 年 10 月 31 日停止服务' }, { status: 404 });
  await assert.rejects(fetchAiHotTrends(), /404: \/api\/public\/items 已于/);
});

// Shape copied from https://m.douban.com/rexxar/api/v2/subject/recent_hot/tv (2026-12-04).
function recentHot(rows) {
  return { category: 'tv', type: 'tv', total: rows.length, items: rows.map(([id, title, rating]) => ({
    id, title, rating: { value: rating, count: 10, max: 10 }, card_subtitle: '2026 / 中国大陆 / 剧情 古装 / 导演 / 演员',
    episodes_info: '26集全', is_new: false, type: 'tv'
  })) };
}

test('Douban TV parses the recent_hot list, links to subject pages and never invents a rating', () => {
  const items = parseDoubanRecentHot(recentHot([['35235320', '两京十五日', 0], ['1', '有分剧', 8.4], ['x', '坏 id', 7]]), { label: '综合' });
  assert.equal(items.length, 2);
  assert.equal(items[0].url, 'https://movie.douban.com/subject/35235320/');
  assert.equal(items[0].heat, null);
  assert.match(items[0].summary, /暂无评分 · 26集全 · 2026 \/ 中国大陆 \/ 剧情 古装/);
  assert.equal(items[1].heat, 8400);
  assert.equal(items[1].sourceType, 'public-api');
});

test('Douban TV merges categories without duplicates and falls back to search tags, then throws when empty', async (t) => {
  const requested = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    requested.push(String(url));
    assert.equal(options.headers.Referer, 'https://movie.douban.com/tv/');
    const type = new URL(url).searchParams.get('type');
    if (type === 'tv') return Response.json(recentHot([['1', 'A', 8], ['2', 'B', 0]]));
    if (type === 'tv_domestic') return Response.json(recentHot([['2', 'B', 0], ['3', 'C', 7]]));
    return new Response('blocked', { status: 403 });
  });
  const items = await fetchDoubanTvTrends();
  assert.deepEqual(items.map((item) => [item.rank, item.title]), [[1, 'A'], [2, 'B'], [3, 'C']]);
  assert.equal(requested.filter((url) => url.includes('recent_hot')).length, 5);

  global.fetch = async (url) => String(url).includes('recent_hot')
    ? Response.json({ items: [] })
    : Response.json({ subjects: [{ title: '备用剧', url: 'https://movie.douban.com/subject/9/', rate: '7.1' }] });
  const backup = await fetchDoubanTvTrends();
  assert.equal(backup[0].title, '备用剧');
  assert.match(backup[0].sourceMessage, /search subjects/);

  global.fetch = async (url) => String(url).includes('recent_hot') ? Response.json({ items: [] }) : Response.json({ subjects: [] });
  await assert.rejects(fetchDoubanTvTrends(), /豆瓣剧集所有入口均未返回条目/);
});

const gamerskyHtml = `
  <a href="https://www.gamersky.com/news/202612/2259810.shtml" target="_blank">转转发布道歉信</a>
  <a class="tt" href="https://www.gamersky.com/news/202612/2259810.shtml">转转发布道歉信</a>
  <a href="https://www.gamersky.com/news/202612/2259885.shtml"> FS社 &amp; 技术力 </a>
  <a href="https://www.gamersky.com/handbook/202612/1.shtml">攻略不算新闻</a>
  <a href="https://www.gamersky.com/news/202612/2259999.shtml"><img src="x.jpg"></a>`;

test('Gamersky parses the official news page, deduplicates links and skips non-news links', () => {
  const items = parseGamerskyNews(gamerskyHtml);
  assert.deepEqual(items.map((item) => item.title), ['转转发布道歉信', 'FS社 & 技术力']);
  assert.deepEqual(items.map((item) => item.rank), [1, 2]);
  assert.equal(items[0].sourceType, 'public-page');
  assert.equal(parseGamerskyNews(gamerskyHtml, { limit: 1 }).length, 1);
});

test('Gamersky tries the page first even when a backup RSS URL is configured, and falls back to RSS', async (t) => {
  withEnv(t, { GAMERSKY_RSS_URL: 'https://rss.example/gamersky', GAMERSKY_SOURCE: undefined });
  const calls = [];
  t.mock.method(global, 'fetch', async (url) => {
    calls.push(String(url));
    return new Response(gamerskyHtml);
  });
  const page = await fetchGamerskyTrends();
  assert.equal(page[0].sourceType, 'public-page');
  assert.deepEqual(calls, ['https://www.gamersky.com/news/']);

  global.fetch = async (url) => String(url) === 'https://www.gamersky.com/news/'
    ? new Response('<html>改版</html>')
    : new Response('<rss><channel><item><title>RSS 新闻</title><link>https://www.gamersky.com/news/1.shtml</link></item></channel></rss>');
  const rss = await fetchGamerskyTrends();
  assert.equal(rss[0].title, 'RSS 新闻');
  assert.equal(rss[0].sourceType, 'rss');
});

test('IMDb names a rejected Trends API key without echoing the key', async (t) => {
  withEnv(t, { TRENDS_API_KEY: 'test-key-not-real' });
  setStoreAdapter({ readJson: async (key, fallback) => (key === 'source-cache' ? {} : fallback), writeJson: async () => {} });
  t.after(() => setStoreAdapter(null));
  t.mock.method(global, 'fetch', async () => Response.json({ error: 'invalid_api_key', message: 'Invalid API key.' }, { status: 403 }));
  await assert.rejects(fetchImdbMovieTrends(), (error) => {
    assert.match(error.message, /invalid_api_key/);
    assert.equal(error.message.includes('test-key-not-real'), false);
    return true;
  });
});

test('Collector keeps the last good chart when a source returns nothing or only sample rows', async (t) => {
  withEnv(t, { ACTIVE_PLATFORMS: 'douban_tv' });
  const cached = [{ id: 'douban_tv:cn:a', platform: 'douban_tv', title: '缓存剧', rank: 1, sourceType: 'public-api', capturedAt: '2026-12-01T00:00:00Z' }];
  let written = null;
  setStoreAdapter({
    readJson: async (key) => key === 'source-cache' ? { douban_tv: { items: cached } } : null,
    writeJson: async (key, value) => { if (key === 'source-cache') written = value; }
  });
  t.after(() => setStoreAdapter(null));
  t.mock.method(global, 'fetch', async () => Response.json({ items: [], subjects: [] }));
  const snapshot = await collectTrends();
  assert.equal(snapshot.connectors[0].status, 'fallback');
  assert.equal(snapshot.connectors[0].itemCount, 1);
  assert.equal(snapshot.items[0].title, '缓存剧');
  assert.equal(written.douban_tv.items[0].title, '缓存剧');
});

test('Public trends payload drops unused fields and turns cluster sources into item references', () => {
  const item = {
    id: 'weibo:cn:a', platform: 'weibo', title: 'A', rank: 1, heat: 9, url: 'https://e/a', category: 'general',
    tags: ['weibo'], summary: 'x'.repeat(5000), sourceType: 'public-api', sourceMessage: 'long', capturedAt: 'now',
    platformLabel: '微博', platformGroup: 'domestic', platformGroupLabel: '国内', region: 'cn'
  };
  const orphan = { ...item, id: 'weibo:cn:orphan', title: 'Orphan' };
  const snapshot = {
    generatedAt: '2026-12-04T00:00:00Z', region: 'global', errors: ['secret-free error'],
    items: [item],
    clusters: [{ id: 'c1', canonicalTitle: 'A', category: 'general', score: 50, sources: [item, orphan],
      platforms: ['weibo'], platformGroups: ['domestic'], scoreParts: [{}], summary: 'long' }],
    connectors: [{ id: 'weibo', status: 'live' }], platformGroups: [], categories: []
  };
  const output = toPublicSnapshot(snapshot);
  assert.equal(output.items[0].summary, undefined);
  assert.equal(output.items[0].sourceMessage, undefined);
  assert.equal(output.items[0].url, 'https://e/a');
  assert.deepEqual(output.clusters[0].sourceIds, ['weibo:cn:a', 'weibo:cn:orphan']);
  assert.equal(output.clusters[0].sources, undefined);
  assert.equal(output.items[1].title, 'Orphan');
  assert.equal(output.errors, undefined);
  assert.equal(snapshot.clusters[0].sources.length, 2);
});

const { parseRssItems } = require('../src/connectors/rss');
const { fetchTikTokTrends, parseTrendsApiHashtags } = require('../src/connectors/tiktok');
const { resetTrendsApiMemory } = require('../src/connectors/trendsApi');

test('RSS keeps CDATA titles as text (yystv regression) and strips HTML from descriptions', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title><![CDATA[游研社]]></title>
    <item><title><![CDATA[高校作品亮相 & 嘉年华]]></title><link>https://www.yystv.cn/p/14699</link>
      <description><![CDATA[<p>12月18日至20日&#8230;</p>]]></description></item>
    <item><title>A &amp; B</title><link>https://e.com/2</link><description>&lt;b&gt;粗体&lt;/b&gt;</description></item>
    <item><title>123</title><link>https://e.com/3</link></item>
    <item><title><![CDATA[]]></title><link>https://e.com/4</link></item>
  </channel></rss>`;
  const rows = parseRssItems(xml);
  assert.deepEqual(rows.map((row) => row.title), ['高校作品亮相 & 嘉年华', 'A & B', '123']);
  assert.equal(rows[0].link, 'https://www.yystv.cn/p/14699');
  assert.equal(rows[0].description, '12月18日至20日…');
  assert.equal(rows[1].description, '粗体');
  const atom = parseRssItems(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html"><![CDATA[Atom 标题]]></title>
    <link rel="alternate" href="https://e.com/a"/><link rel="enclosure" href="https://e.com/a.jpg"/></entry></feed>`);
  assert.deepEqual(atom, [{ title: 'Atom 标题', link: 'https://e.com/a', description: '' }]);
});

test('TikTok publishes the Trends API daily board by default and only asks Creative Center on request', async (t) => {
  withEnv(t, { TIKTOK_COOKIE: 'sessionid=expired-test', TRENDS_API_KEY: 'k', TIKTOK_SOURCE: undefined, TIKTOK_TRENDS_URL: undefined, TIKTOK_CREATIVE_CENTER_COUNTRY: 'US' });
  resetTrendsApiMemory();
  setStoreAdapter({ readJson: async (key, fallback) => (key === 'source-cache' ? {} : fallback), writeJson: async () => {} });
  t.after(() => { setStoreAdapter(null); resetTrendsApiMemory(); });
  const bodies = [];
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    calls.push(String(url));
    if (String(url).includes('ads.tiktok.com')) {
      return Response.json({ BaseResp: { StatusCode: 0 }, items: [{ hashtagName: 'preview' }], pagination: { hasMore: false } });
    }
    bodies.push(JSON.parse(options.body));
    return Response.json({ type: 'TikTok Trending Hashtags', data: [[1, '#christmas'], [2, 'wrapped']] });
  });
  const items = await fetchTikTokTrends();
  assert.deepEqual(items.map((item) => item.title), ['#christmas', '#wrapped']);
  assert.equal(items[0].url, 'https://www.tiktok.com/tag/christmas');
  assert.match(items[0].sourceMessage, /daily board, not the Creative Center 7-day chart/);
  assert.deepEqual(bodies[0], { mode: 'get_top_trends', type: 'TikTok Trending Hashtags', limit: 20, country: 'US' });
  assert.equal(JSON.stringify(items).includes('expired-test'), false);
  // An expired session must not cost a doomed request on every collection run.
  assert.equal(calls.some((url) => url.includes('ads.tiktok.com')), false);

  process.env.TIKTOK_SOURCE = 'creative-center';
  await assert.rejects(fetchTikTokTrends(), /TIKTOK_COOKIE/);
  assert.throws(() => parseTrendsApiHashtags({ type: 'TikTok Trending Searches', data: [[1, 'x']] }), /错误的榜单类型/);

  // auto keeps the daily board first, so a stale cookie cannot block collection.
  process.env.TIKTOK_SOURCE = 'auto';
  resetTrendsApiMemory();
  calls.length = 0;
  assert.equal((await fetchTikTokTrends())[0].title, '#christmas');
  assert.equal(calls.some((url) => url.includes('ads.tiktok.com')), false);
});

const { fetchXTrends, parseTrends24, parseGetDayTrends } = require('../src/connectors/x');

test('X reads unquoted Trends24 counts, falls back to GetDayTrends and never publishes sample rows', async (t) => {
  withEnv(t, { X_SOURCE: undefined, X_TRENDS24_REGION: 'united-states', X_CURL_FALLBACK: '0' });
  const trends24 = `<ol class=trend-card__list><li><a href="https://twitter.com/search?q=Rams" class=trend-link>Rams</a>
    <span class=tweet-count data-count=41443>41K</span></li><li><a href="https://twitter.com/search?q=X" class=trend-link>X &amp; Y</a>
    <span class=tweet-count data-count="">-</span></li></ol>`;
  assert.deepEqual(parseTrends24(trends24).map((row) => [row.title, row.heat, row.url]), [
    ['Rams', 41443, 'https://x.com/search?q=Rams'], ['X & Y', null, 'https://x.com/search?q=X']
  ]);
  const getDay = `<table class="table ranking trends"><tbody><tr><th scope="row" class="pos">1</th><td class="main"><a class="string" href="/united-states/trend/Rams/">Rams</a>
    <div class="desc"><span class="small text-muted">42.7K tweets</span></div></td></tr>
    <tr><th scope="row" class="pos">2</th><td class="main"><a class="string" href="/x/">Chris Jones</a></td></tr></tbody></table>`;
  assert.deepEqual(parseGetDayTrends(getDay).map((row) => [row.title, row.heat]), [['Rams', 42700], ['Chris Jones', null]]);

  t.mock.method(global, 'fetch', async (url) => String(url).includes('getdaytrends')
    ? new Response(getDay) : new Response('<html>challenge</html>', { status: 403 }));
  const items = await fetchXTrends();
  assert.equal(items[0].sourceMessage, 'Free public trend source: getdaytrends.com/united-states.');
  assert.equal(items[0].heat, 42700);

  global.fetch = async () => new Response('<html>empty</html>');
  await assert.rejects(fetchXTrends(), /X trend pages unavailable/);
});

const { etagMatches } = require('../src/services/httpCache');

test('ETags match through proxy re-compression, which rewrites them to weak validators', () => {
  const strong = '"9oeZtLHYKBHXdD"';
  assert.equal(etagMatches(strong, strong), true);
  assert.equal(etagMatches(`W/${strong}`, strong), true);
  assert.equal(etagMatches(`W/${strong}`, `W/${strong}`), true);
  assert.equal(etagMatches(`"other", W/${strong}`, strong), true);
  assert.equal(etagMatches('"other"', strong), false);
  assert.equal(etagMatches(undefined, strong), false);
  assert.equal(etagMatches(strong, undefined), false);
});

test('Public payload still carries heat and capture time, but not the heavy prose fields', () => {
  const snapshot = {
    generatedAt: 'x', region: 'global',
    items: [{ id: 'a', platform: 'weibo', title: 'A', rank: 1, heat: 1187283, url: 'u', category: 'general',
      tags: ['weibo'], sourceType: 'public-api', capturedAt: '2026-12-04T06:22:50.534Z',
      summary: 'x'.repeat(4000), sourceMessage: 'y'.repeat(200), region: 'cn' }],
    clusters: [], connectors: [], platformGroups: [], categories: []
  };
  const [item] = toPublicSnapshot(snapshot).items;
  assert.equal(item.heat, 1187283);
  assert.equal(item.capturedAt, '2026-12-04T06:22:50.534Z');
  assert.equal(item.summary, undefined);
  assert.equal(item.sourceMessage, undefined);
});

const gameres = require('../src/connectors/gameres');

test('GameRes reads the portal articles API, preferring the original link for outbound posts', async (t) => {
  const payload = { code: 200, data: { next_cursor: 'x', list: [
    { id: 1, subject: '内链文章', url: '/901203792.html', summary: '<p>摘要</p>', views: 442, tags: [{ tname: '产品动态' }] },
    { id: 2, subject: '外链文章', url: '/wl?m=abc', wailian: 'https://mp.weixin.qq.com/s/abc', views: 3 },
    { id: 3, subject: '   ', url: '/901203793.html' },
    { id: 4, subject: '重复', url: '/901203792.html' },
    { id: 5, subject: '坏链接', url: 'javascript:alert(1)' }
  ] } };
  const items = gameres.parseGameresPortalArticles(payload);
  assert.deepEqual(items.map((item) => [item.rank, item.title]), [[1, '内链文章'], [2, '外链文章']]);
  assert.equal(items[0].url, 'https://www.gameres.com/901203792.html');
  assert.equal(items[1].url, 'https://mp.weixin.qq.com/s/abc');
  assert.equal(items[0].summary, '摘要');
  assert.equal(items[0].heat, null);
  assert.ok(items[0].tags.includes('产品动态'));
  assert.equal(items[0].sourceType, 'public-api');
  assert.throws(() => gameres.parseGameresPortalArticles({ data: { list: [] } }), /no rows/);
});

test('GameRes falls back to the homepage parser when the portal API fails', async (t) => {
  withEnv(t, { GAMERES_SOURCE: 'api-first', GAMERES_API_URL: undefined, GAMERES_HOME_URL: undefined });
  const home = `<a href="/901203780.html">首页文章标题够长</a><a href="/901203781.html">另一篇首页文章</a>`;
  t.mock.method(global, 'fetch', async (url) => String(url).includes('/api/v1/portal/articles')
    ? new Response('{"detail":"Not Found"}', { status: 404 })
    : new Response(home));
  const items = await gameres.fetchGameresTrends();
  assert.equal(items.length, 2);
  assert.equal(items[0].sourceType, 'public-page');

  global.fetch = async () => new Response('{"detail":"Not Found"}', { status: 404 });
  await assert.rejects(gameres.fetchGameresTrends(), /GameRes failed: api: portal articles failed with 404/);
});
