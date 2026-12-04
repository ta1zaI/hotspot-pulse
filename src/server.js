const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs/promises');
const path = require('path');
const { loadEnv } = require('./services/env');

loadEnv();

const { collectTrends } = require('./services/collector');
const {
  readAllDailyHistory,
  listDailyHistory,
  readDaily,
  readDailyHistory,
  readManualLinks,
  readSnapshot,
  writeDailyHistory,
  writeDaily,
  writeManualLinks
} = require('./services/store');
const {
  buildDaily,
  buildUsedDailyIndex,
  createManualLink,
  serializeUsedDailyIndex,
  suggestDailyPickIds
} = require('./services/daily');
const { parseManualLink } = require('./services/linkParser');
const { toPublicSnapshot } = require('./services/publicSnapshot');
const { etagMatches } = require('./services/httpCache');

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '';
const REFRESH_INTERVAL_MINUTES = Number(process.env.REFRESH_INTERVAL_MINUTES || 30);
const DAILY_HISTORY_RETENTION_DAYS = Number(process.env.DAILY_HISTORY_RETENTION_DAYS || 365);
const FEISHU_PUSH_TIMEOUT_MS = Number(process.env.FEISHU_PUSH_TIMEOUT_MS || 15000);
const PUBLIC_DIR = path.join(process.cwd(), 'public');
// Browsers and the CDN may reuse /api/trends for a minute; the snapshot only changes every 30.
const PUBLIC_TRENDS_CACHE = process.env.PUBLIC_TRENDS_CACHE || 'public, max-age=60, stale-while-revalidate=300';
const ADMIN_COOKIE = 'hp_admin';
const ADMIN_SESSION_HOURS = 12;
let refreshPromise = null;
let refreshState = emptyRefreshState();
// The public /api/trends body is built once per snapshot, then served from memory.
let publicTrendsCache = null;
let snapshotGeneration = 0;
const staticCache = new Map();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === '/api/trends') {
      return sendPublicTrends(req, res);
    }

    if (url.pathname === '/api/refresh-status') {
      return sendJson(res, 200, refreshState);
    }

    if (url.pathname === '/api/refresh' && req.method === 'POST') {
      const waitForFreshSnapshot = url.searchParams.get('wait') === '1';
      if (waitForFreshSnapshot) {
        const freshSnapshot = await refresh();
        return sendJson(res, 200, {
          ...toPublicSnapshot(freshSnapshot),
          refreshStatus: 'completed',
          refreshRequestedAt: new Date().toISOString()
        }, req);
      }

      const snapshot = await readSnapshot();
      if (snapshot) {
        const status = refreshPromise ? 'already-running' : 'started';
        refreshInBackground();
        // The browser polls /api/refresh-status and reloads /api/trends, so no snapshot is resent here.
        return sendJson(res, 200, {
          refreshStatus: status,
          refreshRequestedAt: new Date().toISOString()
        });
      }

      const freshSnapshot = await refresh();
      return sendJson(res, 200, toPublicSnapshot(freshSnapshot), req);
    }

    if (url.pathname === '/api/admin/session') {
      return sendJson(res, 200, { authenticated: isAdmin(req) });
    }

    if (url.pathname === '/api/admin/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!process.env.ADMIN_PASSWORD) {
        return sendJson(res, 503, { error: '服务器还没有配置 ADMIN_PASSWORD。' });
      }
      if (String(body.password || '') !== process.env.ADMIN_PASSWORD) {
        return sendJson(res, 401, { error: '管理员密码不正确。' });
      }

      setAdminCookie(res);
      return sendJson(res, 200, { authenticated: true });
    }

    if (url.pathname === '/api/admin/logout' && req.method === 'POST') {
      clearAdminCookie(res);
      return sendJson(res, 200, { authenticated: false });
    }

    if (url.pathname === '/api/daily') {
      if (req.method === 'GET') {
        const date = url.searchParams.get('date');
        if (date) {
          return sendJson(res, 200, (await readDailyHistory(date)) || emptyDaily(date));
        }

        return sendJson(res, 200, (await readDaily()) || emptyDaily());
      }

      if (req.method === 'POST') {
        requireAdmin(req);
        const body = await readJsonBody(req);
        const snapshot = (await readSnapshot()) || (await refresh());
        const manualLinks = await readManualLinks();
        const usedIndex = await getUsedDailyIndex();
        const daily = buildDaily({
          snapshot,
          manualLinks,
          selectedIds: Array.isArray(body.selectedIds) ? body.selectedIds : [],
          usedIndex
        });
        await writeDaily(daily);
        await archiveDailySnapshot(daily);
        return sendJson(res, 200, daily);
      }
    }

    if (url.pathname === '/api/daily/archive' && req.method === 'POST') {
      requireAdmin(req);
      const daily = (await readDaily()) || emptyDaily();
      await archiveDailySnapshot(daily);
      return sendJson(res, 200, {
        ok: true,
        date: daily.date,
        message: `已保存 ${daily.date} 的历史日报。`
      });
    }

    if (url.pathname === '/api/daily-history') {
      return sendJson(res, 200, {
        retentionDays: DAILY_HISTORY_RETENTION_DAYS,
        entries: await listDailyHistory()
      });
    }

    if (url.pathname === '/api/daily-used') {
      const usedIndex = await getUsedDailyIndex();
      return sendJson(res, 200, serializeUsedDailyIndex(usedIndex));
    }

    if (url.pathname === '/api/daily/suggestions' && req.method === 'POST') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const snapshot = (await readSnapshot()) || (await refresh());
      const usedIndex = await getUsedDailyIndex();
      const historyDailies = await getHabitDailies();
      const selectedIds = Array.isArray(body.selectedIds) ? body.selectedIds : [];
      const excludeIds = Array.isArray(body.excludeIds) ? body.excludeIds : [];
      const targetCount = Math.max(1, Math.min(20, Number(body.targetCount) || 10));
      const limit = Math.max(0, targetCount - selectedIds.length);
      const ids = suggestDailyPickIds({
        snapshot,
        selectedIds,
        excludeIds,
        usedIndex,
        dailies: historyDailies,
        limit
      });

      return sendJson(res, 200, {
        ids,
        targetCount,
        addedCount: ids.length,
        selectedCount: selectedIds.length,
        message: ids.length
          ? `已按历史选择习惯加入 ${ids.length} 条热点。`
          : '没有找到可补入的未发布热点。'
      });
    }

    if (url.pathname === '/api/daily/push' && req.method === 'POST') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const daily = (await readDaily()) || emptyDaily();
      const archive = await archiveDailySnapshot(daily);
      const result = await pushFeishuDaily(daily, req, body.target);
      return sendJson(res, 200, {
        ...result,
        archived: true,
        archivedDate: archive.date,
        message: `${result.message} 历史已自动保存：${archive.date}。`
      });
    }

    if (url.pathname === '/api/manual-links') {
      requireAdmin(req);

      if (req.method === 'GET') {
        return sendJson(res, 200, await readManualLinks());
      }

      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const links = await readManualLinks();
        const item = createManualLink(body);
        links.unshift(item);
        await writeManualLinks(links.slice(0, 100));
        return sendJson(res, 200, item);
      }

      if (req.method === 'DELETE') {
        await writeManualLinks([]);
        return sendJson(res, 200, { ok: true });
      }
    }

    const manualImageMatch = url.pathname.match(/^\/api\/manual-links\/([^/]+)\/image$/);
    if (manualImageMatch && req.method === 'DELETE') {
      requireAdmin(req);
      const manualId = decodeURIComponent(manualImageMatch[1]);
      const links = await readManualLinks();
      const index = links.findIndex((item) => item.id === manualId);
      if (index === -1) {
        throw statusError(404, '没有找到这条手动热点。');
      }

      links[index] = { ...links[index], image: '' };
      await writeManualLinks(links);
      return sendJson(res, 200, links[index]);
    }

    if (url.pathname === '/api/manual-links/parse' && req.method === 'POST') {
      requireAdmin(req);
      const body = await readJsonBody(req);
      const parsed = await parseManualLink(body.input || body.url || '');
      return sendJson(res, 200, parsed);
    }

    if (url.pathname === '/health') {
      return sendJson(res, 200, { ok: true });
    }

    return serveStatic(url.pathname, req, res);
  } catch (error) {
    sendJson(res, error.statusCode || 500, {
      error: error.message || 'Unexpected server error'
    });
  }
});

async function refresh() {
  if (!refreshPromise) {
    updateRefreshState({
      phase: 'starting',
      startedAt: new Date().toISOString(),
      completedAt: '',
      total: 0,
      completed: 0,
      current: '',
      connectors: [],
      error: ''
    });

    refreshPromise = collectTrends({ onProgress: updateRefreshState })
      .then((snapshot) => {
        snapshotGeneration += 1;
        publicTrendsCache = null;
        updateRefreshState({
          phase: 'completed',
          completedAt: new Date().toISOString(),
          total: snapshot.connectors?.length || refreshState.total,
          completed: snapshot.connectors?.length || refreshState.completed,
          current: '',
          connectors: snapshot.connectors || refreshState.connectors,
          error: ''
        });
        return snapshot;
      })
      .catch((error) => {
        updateRefreshState({
          phase: 'error',
          completedAt: new Date().toISOString(),
          current: '',
          error: error.message || String(error)
        });
        throw error;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

function emptyRefreshState() {
  return {
    phase: 'idle',
    startedAt: '',
    completedAt: '',
    total: 0,
    completed: 0,
    current: '',
    connectors: [],
    error: ''
  };
}

function updateRefreshState(update = {}) {
  const connectors = Array.isArray(update.connectors)
    ? update.connectors
    : update.connector
      ? mergeConnectorProgress(refreshState.connectors, update.connector)
      : refreshState.connectors;

  refreshState = {
    ...refreshState,
    ...update,
    connectors
  };
  delete refreshState.connector;
}

function mergeConnectorProgress(connectors = [], connector) {
  const next = [...connectors];
  const index = next.findIndex((item) => item.id === connector.id);
  if (index === -1) next.push(connector);
  else next[index] = { ...next[index], ...connector };
  return next;
}

function refreshInBackground() {
  refresh().catch((error) => {
    console.warn(`Background trend refresh failed: ${error.message}`);
  });
}

async function readStaticFile(filePath) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw Object.assign(new Error('Not a file'), { code: 'ENOENT' });
  const cached = staticCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const body = await fs.readFile(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
  }[ext] || 'application/octet-stream';
  const entry = {
    body,
    contentType,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    etag: `"${crypto.createHash('sha1').update(body).digest('base64url')}"`,
    compressible: ext !== '' && contentType !== 'application/octet-stream' && body.length > 1024,
    encoded: {}
  };
  staticCache.set(filePath, entry);
  return entry;
}

async function serveStatic(requestPath, req, res) {
  const safePath = requestPath === '/' ? '/index.html' : requestPath;
  const filePath = path.normalize(path.join(PUBLIC_DIR, safePath));

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  try {
    const entry = await readStaticFile(filePath);
    const headers = {
      'Content-Type': entry.contentType,
      // Revalidate cheaply with ETag so a deploy is visible on the next page load.
      'Cache-Control': 'no-cache',
      ETag: entry.etag,
      Vary: 'Accept-Encoding'
    };
    if (etagMatches(req.headers['if-none-match'], entry.etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    const encoding = entry.compressible ? pickEncoding(req) : '';
    if (!encoding) {
      res.writeHead(200, headers);
      return res.end(entry.body);
    }
    entry.encoded[encoding] ||= compress(entry.body, encoding);
    res.writeHead(200, { ...headers, 'Content-Encoding': encoding });
    res.end(entry.encoded[encoding]);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return sendText(res, 404, 'Not found');
    }
    throw error;
  }
}

function sendJson(res, status, body, req = null) {
  const json = JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  };
  // Large bodies are compressed here too, so the app stays light without a reverse proxy.
  const encoding = req && json.length > 8192 ? pickEncoding(req) : '';
  if (!encoding) {
    res.writeHead(status, headers);
    return res.end(json);
  }
  res.writeHead(status, { ...headers, 'Content-Encoding': encoding, Vary: 'Accept-Encoding' });
  res.end(compress(Buffer.from(json), encoding));
}

async function sendPublicTrends(req, res) {
  if (!publicTrendsCache) {
    const generation = snapshotGeneration;
    const snapshot = (await readSnapshot()) || (await refresh());
    const body = Buffer.from(JSON.stringify(toPublicSnapshot(snapshot)));
    const built = {
      body,
      etag: `"${crypto.createHash('sha1').update(body).digest('base64url')}"`,
      encoded: {}
    };
    // A refresh that finished meanwhile wins; never store a body older than it.
    if (generation === snapshotGeneration) publicTrendsCache = built;
    return writeTrends(req, res, built);
  }
  return writeTrends(req, res, publicTrendsCache);
}

function writeTrends(req, res, cache) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    // Cloudflare answers a conditional request with a full 200, so a short shared cache saves the
    // transfer where a 304 cannot. The admin refresh asks for a cache-busted URL afterwards.
    'Cache-Control': PUBLIC_TRENDS_CACHE,
    ETag: cache.etag,
    Vary: 'Accept-Encoding'
  };
  if (etagMatches(req.headers['if-none-match'], cache.etag)) {
    res.writeHead(304, headers);
    return res.end();
  }
  const encoding = pickEncoding(req);
  if (!encoding) {
    res.writeHead(200, headers);
    return res.end(cache.body);
  }
  cache.encoded[encoding] ||= compress(cache.body, encoding);
  res.writeHead(200, { ...headers, 'Content-Encoding': encoding });
  res.end(cache.encoded[encoding]);
}

function pickEncoding(req) {
  const accepted = String(req.headers['accept-encoding'] || '');
  if (/\bbr\b/.test(accepted)) return 'br';
  if (/\bgzip\b/.test(accepted)) return 'gzip';
  return '';
}

// Compressed once per snapshot and cached, so a higher brotli level costs nothing per request.
function compress(buffer, encoding) {
  return encoding === 'br'
    ? zlib.brotliCompressSync(buffer, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } })
    : zlib.gzipSync(buffer, { level: 6 });
}

function sendText(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
    if (Buffer.concat(chunks).length > 1024 * 1024) {
      throw statusError(413, '请求内容太大。');
    }
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw statusError(400, '请求 JSON 格式不正确。');
  }
}

function requireAdmin(req) {
  if (!isAdmin(req)) {
    throw statusError(401, '需要管理员密码。');
  }
}

function isAdmin(req) {
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return false;

  const token = parseCookies(req.headers.cookie || '')[ADMIN_COOKIE];
  if (!token) return false;

  const [expiresAt, signature] = token.split('.');
  if (!expiresAt || !signature || Number(expiresAt) < Date.now()) return false;

  const expected = signAdminSession(expiresAt);
  if (signature.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function setAdminCookie(res) {
  const expiresAt = String(Date.now() + ADMIN_SESSION_HOURS * 60 * 60 * 1000);
  const token = `${expiresAt}.${signAdminSession(expiresAt)}`;
  res.setHeader(
    'Set-Cookie',
    `${ADMIN_COOKIE}=${token}; Path=/; Max-Age=${ADMIN_SESSION_HOURS * 60 * 60}; HttpOnly; SameSite=Lax`
  );
}

function clearAdminCookie(res) {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`);
}

function signAdminSession(expiresAt) {
  return crypto.createHmac('sha256', process.env.ADMIN_PASSWORD || '').update(expiresAt).digest('base64url');
}

function parseCookies(cookieHeader) {
  return Object.fromEntries(
    cookieHeader
      .split(';')
      .map((part) => part.trim().split('='))
      .filter(([key, value]) => key && value)
  );
}

function statusError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function archiveDailySnapshot(daily) {
  const date = daily?.date || new Date().toISOString().slice(0, 10);
  await writeDailyHistory(daily, DAILY_HISTORY_RETENTION_DAYS);
  return { date };
}

async function getUsedDailyIndex() {
  const today = new Date().toISOString().slice(0, 10);
  const histories = await readAllDailyHistory();
  const current = await readDaily();
  const dailies = current?.date && current.date !== today ? [current, ...histories] : histories;
  return buildUsedDailyIndex(dailies, { excludeDate: today });
}

async function getHabitDailies() {
  const histories = await readAllDailyHistory();
  const current = await readDaily();
  return current?.items?.length ? [current, ...histories] : histories;
}

function emptyDaily(date = new Date().toISOString().slice(0, 10)) {
  return {
    date,
    updatedAt: '',
    selectedIds: [],
    itemCount: 0,
    manualCount: 0,
    platformCount: 0,
    items: [],
    sections: [],
    summary: '今日日报还没有选择热点。'
  };
}

async function pushFeishuDaily(daily, req, target = 'prod') {
  const channel = target === 'test' ? 'test' : 'prod';
  const webhookEnv = channel === 'test' ? 'FEISHU_TEST_BOT_WEBHOOK' : 'FEISHU_BOT_WEBHOOK';
  const webhook = process.env[webhookEnv];
  if (!webhook) {
    throw statusError(503, `服务器还没有配置 ${webhookEnv}。`);
  }

  const dailyUrl = process.env.PUBLIC_DAILY_URL || `${originFromRequest(req)}/daily.html`;
  const channelLabel = channel === 'test' ? '测试群' : '正式群';
  const dailyDate = daily.date || new Date().toISOString().slice(0, 10);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FEISHU_PUSH_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
      msg_type: 'post',
      content: {
        post: {
          zh_cn: {
            title: '今日热点日报已更新',
            content: [
              [{ tag: 'text', text: `日期：${dailyDate}` }],
              [{ tag: 'a', text: '查看日报', href: dailyUrl }]
            ]
          }
        }
      }
      })
    });
  } catch (error) {
    if (error.name === 'AbortError') {
      throw statusError(504, `Feishu ${channelLabel} push timed out. Please try again.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const text = await response.text();
  if (!response.ok) {
    throw statusError(502, `飞书${channelLabel}推送失败：${response.status} ${text}`);
  }

  try {
    const payload = JSON.parse(text);
    if (payload.code && payload.code !== 0) {
      throw statusError(502, `飞书${channelLabel}推送失败：${payload.msg || text}`);
    }
  } catch (error) {
    if (error.statusCode) throw error;
  }

  return { ok: true, target: channel, message: `飞书日报链接已推送到${channelLabel}。` };
}

function originFromRequest(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

server.listen(PORT, HOST || undefined, async () => {
  const hostLabel = HOST || 'localhost';
  console.log(`Hotspot Pulse is running at http://${hostLabel}:${PORT}`);
  try {
    await refresh();
    console.log('Initial trend snapshot generated.');
  } catch (error) {
    console.warn(`Initial trend snapshot failed: ${error.message}`);
  }

  setInterval(
    () => {
      refresh().catch((error) => {
        console.warn(`Scheduled trend refresh failed: ${error.message}`);
      });
    },
    Math.max(1, REFRESH_INTERVAL_MINUTES) * 60 * 1000
  );
});
