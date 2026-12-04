const { execFile } = require('child_process');
const { createTrend, fetchWithTimeout } = require('./shared');

const DEFAULT_NOWPLAYING_CITIES = [
  'beijing',
  'shanghai',
  'guangzhou',
  'shenzhen',
  'chengdu',
  'hangzhou',
  'wuhan',
  'nanjing'
];

async function fetchDoubanMovieTrends({ region = 'cn' } = {}) {
  return fetchDoubanSubjects({
    platform: 'douban_movie',
    region,
    type: 'movie',
    tag: '热门',
    sourceMessage: 'Douban public movie search subjects API.'
  });
}

async function fetchDoubanNowPlayingTrends({ region = 'cn' } = {}) {
  const cities = nowPlayingCities();
  const settled = await Promise.allSettled(cities.map(fetchNowPlayingCity));
  const cityItems = settled
    .filter((result) => result.status === 'fulfilled')
    .flatMap((result) => result.value);

  if (!cityItems.length) {
    const error = settled.find((result) => result.status === 'rejected')?.reason;
    throw error || new Error('Douban nowplaying request returned no items');
  }

  const items = mergeNowPlayingItems(cityItems);

  return items.map((item, index) =>
    createTrend({
      platform: 'douban_nowplaying',
      title: item.title,
      rank: index + 1,
      heat: Number(item.voteCount) || parseRate(item.score),
      url: item.subjectId
        ? `https://movie.douban.com/subject/${item.subjectId}/`
        : 'https://movie.douban.com/cinema/nowplaying/',
      region,
      category: 'entertainment',
      tags: ['douban', 'movie', 'nowplaying', ...item.cities],
      summary: [
        item.score && item.score !== '0' ? `豆瓣评分 ${item.score}` : '',
        `覆盖 ${item.cityCount} 城`,
        item.release ? `${item.release} 上映` : '',
        item.duration || '',
        item.region || ''
      ]
        .filter(Boolean)
        .join(' · '),
      sourceType: 'public-page',
      sourceMessage:
        cities.length > 1
          ? `Douban public nowplaying pages, ${cities.length} cities merged.`
          : `Douban public nowplaying page, city ${cities[0]}.`
    })
  );
}

async function fetchNowPlayingCity(city) {
  const endpoint = `https://movie.douban.com/cinema/nowplaying/${encodeURIComponent(city)}/`;
  const response = await fetchWithTimeout(
    endpoint,
    {
      headers: {
        Accept: 'text/html',
        Referer: 'https://movie.douban.com/cinema/nowplaying/',
        'User-Agent': 'Mozilla/5.0'
      }
    },
    15000
  );

  if (!response.ok) {
    throw new Error(`Douban nowplaying request failed with ${response.status}`);
  }

  const html = await response.text();
  return parseNowPlayingItems(html).map((item) => ({ ...item, city }));
}

// The douban TV page (movie.douban.com/tv/) is driven by the rexxar "recent_hot" API.
// search_subjects now returns empty lists for several TV tags, so it is only a backup.
const DOUBAN_TV_HOT_TYPES = [
  ['tv', '综合'],
  ['tv_domestic', '国产剧'],
  ['tv_american', '欧美剧'],
  ['tv_korean', '韩剧'],
  ['tv_japanese', '日剧']
];

async function fetchDoubanTvTrends({ region = 'cn' } = {}) {
  const errors = [];
  try {
    const items = await fetchDoubanTvRecentHot(region);
    if (items.length) return items;
    errors.push('recent_hot: no items');
  } catch (error) {
    errors.push(`recent_hot: ${error.message}`);
  }

  try {
    const items = await fetchDoubanTvBySearchTags(region);
    if (items.length) return items;
    errors.push('search_subjects: no items');
  } catch (error) {
    errors.push(`search_subjects: ${error.message}`);
  }

  throw new Error(`豆瓣剧集所有入口均未返回条目（${errors.join('; ')}）`);
}

async function fetchDoubanTvRecentHot(region) {
  const seen = new Set();
  const items = [];
  const failures = [];
  // Fetch the categories together, then merge in the fixed order above.
  const results = await Promise.allSettled(DOUBAN_TV_HOT_TYPES.map(([type]) => fetchDoubanJson(
    `https://m.douban.com/rexxar/api/v2/subject/recent_hot/tv?start=0&limit=${type === 'tv' ? 20 : 6}&category=tv&type=${type}`,
    'tv'
  )));

  for (const [index, [type, label]] of DOUBAN_TV_HOT_TYPES.entries()) {
    const result = results[index];
    if (result.status === 'rejected') {
      failures.push(`${type}: ${result.reason?.message || result.reason}`);
      continue;
    }
    for (const item of parseDoubanRecentHot(result.value, { region, label })) {
      const key = item.subjectId || normalizeKey(item.title);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...item, rank: items.length + 1 });
      if (items.length >= 30) return items;
    }
  }

  if (!items.length && failures.length) throw new Error(failures.join(' | '));
  return items;
}

function parseDoubanRecentHot(payload, { region = 'cn', label = '综合' } = {}) {
  const rows = Array.isArray(payload?.items) ? payload.items : [];
  return rows.flatMap((row, index) => {
    const title = typeof row?.title === 'string' ? row.title.trim() : '';
    const id = /^\d+$/.test(String(row?.id || '')) ? String(row.id) : '';
    if (!title || !id) return [];
    const rating = Number(row.rating?.value) || 0;
    const trend = createTrend({
      platform: 'douban_tv',
      title,
      rank: index + 1,
      heat: rating ? Math.round(rating * 1000) : null,
      url: `https://movie.douban.com/subject/${id}/`,
      region,
      category: 'entertainment',
      tags: ['douban', 'tv', label],
      summary: [
        rating ? `豆瓣评分 ${rating}` : '暂无评分',
        row.episodes_info || '',
        row.card_subtitle ? String(row.card_subtitle).split(' / ').slice(0, 3).join(' / ') : ''
      ].filter(Boolean).join(' · '),
      sourceType: 'public-api',
      sourceMessage: `豆瓣近期热门剧集（movie.douban.com/tv 同源 recent_hot 接口，${DOUBAN_TV_HOT_TYPES.length} 个分类合并）。`
    });
    return [{ ...trend, subjectId: id }];
  });
}

async function fetchDoubanTvBySearchTags(region) {
  const tags = ['热门', '国产剧', '美剧', '韩剧', '日剧'];
  const seen = new Set();
  const items = [];

  for (const tag of tags) {
    const rows = await fetchDoubanSubjects({
      platform: 'douban_tv',
      region,
      type: 'tv',
      tag,
      limit: 10,
      sourceMessage: `Douban public TV search subjects API, tag ${tag}.`
    });

    for (const item of rows) {
      const key = normalizeKey(item.title);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...item, rank: items.length + 1 });
      if (items.length >= 30) return items;
    }
  }

  return items;
}

async function fetchDoubanSubjects({
  platform,
  region,
  type,
  tag,
  limit = 30,
  sourceMessage
}) {
  const endpoint = `https://movie.douban.com/j/search_subjects?type=${encodeURIComponent(type)}&tag=${encodeURIComponent(tag)}&sort=recommend&page_limit=${limit}&page_start=0`;
  const payload = await fetchDoubanJson(endpoint, type);
  const rows = Array.isArray(payload.subjects) ? payload.subjects : [];

  return rows.map((item, index) =>
    createTrend({
      platform,
      title: item.title,
      rank: index + 1,
      heat: parseRate(item.rate),
      url: item.url,
      region,
      category: 'entertainment',
      tags: ['douban', type],
      summary: [
        item.rate ? `豆瓣评分 ${item.rate}` : '',
        item.is_new ? '新上榜' : ''
      ]
        .filter(Boolean)
        .join(' · '),
      sourceType: 'public-api',
      sourceMessage
    })
  );
}

async function fetchDoubanJson(endpoint, type) {
  const headers = {
    Accept: 'application/json',
    Referer: type === 'tv' ? 'https://movie.douban.com/tv/' : 'https://movie.douban.com/explore',
    'User-Agent': 'Mozilla/5.0'
  };

  try {
    const response = await fetchWithTimeout(endpoint, { headers }, 15000);

    if (!response.ok) {
      throw Object.assign(new Error(`Douban ${type} request failed with ${response.status}`), { httpStatus: response.status });
    }

    return await response.json();
  } catch (error) {
    // curl only helps when Node's network stack failed; an HTTP refusal would just be repeated.
    if (error.httpStatus) throw error;
    return fetchDoubanJsonWithCurl(endpoint, headers, error);
  }
}

function fetchDoubanJsonWithCurl(endpoint, headers, originalError) {
  const args = [
    '--location',
    '--silent',
    '--show-error',
    '--max-time',
    '45',
    '--user-agent',
    headers['User-Agent']
  ];

  for (const [name, value] of Object.entries(headers)) {
    if (name === 'User-Agent') continue;
    args.push('--header', `${name}: ${value}`);
  }

  args.push(endpoint);

  return new Promise((resolve, reject) => {
    execFile('curl', args, { timeout: 55000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`${originalError.message} | curl fallback failed: ${(stderr || error.message).trim()}`));
        return;
      }

      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`${originalError.message} | curl fallback returned non-JSON response`));
      }
    });
  });
}

function parseRate(rate) {
  const value = Number(rate);
  return Number.isFinite(value) ? Math.round(value * 1000) : null;
}

function parseNowPlayingItems(html) {
  const rows = [];
  const itemPattern = /<li\b(?=[^>]*class="list-item")(?=[^>]*data-category="nowplaying")([\s\S]*?)>/g;
  let match;

  while ((match = itemPattern.exec(html))) {
    const attrs = parseAttributes(match[1]);
    const title = attrs['data-title'];
    if (!title) continue;

    rows.push({
      title,
      score: attrs['data-score'],
      release: attrs['data-release'],
      duration: attrs['data-duration'],
      region: attrs['data-region'],
      voteCount: attrs['data-votecount'],
      subjectId: attrs['data-subject'] || attrs.id
    });
  }

  return rows.slice(0, 30);
}

function mergeNowPlayingItems(items) {
  const groups = new Map();

  for (const item of items) {
    const key = item.subjectId || normalizeKey(item.title);
    const current = groups.get(key) || {
      ...item,
      cities: [],
      cityCount: 0
    };

    if (!current.cities.includes(item.city)) {
      current.cities.push(item.city);
      current.cityCount += 1;
    }

    if (Number(item.voteCount) > Number(current.voteCount || 0)) {
      current.voteCount = item.voteCount;
    }

    if (Number(item.score) > Number(current.score || 0)) {
      current.score = item.score;
    }

    groups.set(key, current);
  }

  return [...groups.values()]
    .sort((a, b) => {
      const cityDelta = b.cityCount - a.cityCount;
      if (cityDelta) return cityDelta;
      return Number(b.voteCount || 0) - Number(a.voteCount || 0);
    })
    .slice(0, 30);
}

function nowPlayingCities() {
  const configured = process.env.DOUBAN_NOWPLAYING_CITIES || process.env.DOUBAN_NOWPLAYING_CITY;
  if (!configured || configured === 'all') return DEFAULT_NOWPLAYING_CITIES;

  const cities = configured
    .split(',')
    .map((city) => city.trim())
    .filter(Boolean);

  return cities.length ? cities : DEFAULT_NOWPLAYING_CITIES;
}

function parseAttributes(value) {
  const attrs = {};
  const attrPattern = /([\w-]+)="([^"]*)"/g;
  let match;

  while ((match = attrPattern.exec(value))) {
    attrs[match[1]] = decodeHtml(match[2]);
  }

  return attrs;
}

function decodeHtml(value) {
  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function normalizeKey(value) {
  return String(value).toLowerCase().replace(/\s+/g, '');
}

module.exports = {
  fetchDoubanMovieTrends,
  fetchDoubanNowPlayingTrends,
  fetchDoubanTvTrends,
  parseDoubanRecentHot
};
