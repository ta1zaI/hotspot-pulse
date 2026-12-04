const { execFile } = require('child_process');
const { XMLParser } = require('fast-xml-parser');
const { createTrend, fetchWithTimeout } = require('./shared');

async function fetchRssTrends({
  platform,
  region = 'cn',
  sources,
  category = 'gaming',
  limit = 30,
  sourceMessagePrefix = 'RSS source',
  parallel = false,
  timeoutMs = 15000
}) {
  if (parallel) {
    const settled = await Promise.allSettled(
      sources.map((endpoint) => readSource(endpoint, { platform, region, category, limit, sourceMessagePrefix, timeoutMs }))
    );
    const fulfilled = settled.find((result) => result.status === 'fulfilled');
    if (fulfilled) return fulfilled.value;
    throw new Error(settled.map((result, index) =>
      `${sources[index]}: ${result.reason?.message || String(result.reason)}`
    ).join(' | '));
  }

  const errors = [];
  for (const endpoint of sources) {
    try {
      return await readSource(endpoint, { platform, region, category, limit, sourceMessagePrefix, timeoutMs });
    } catch (error) {
      errors.push(`${endpoint}: ${error.message}`);
    }
  }

  throw new Error(errors.join(' | '));
}

async function readSource(endpoint, { platform, region, category, limit, sourceMessagePrefix, timeoutMs }) {
  const xml = await fetchRssText(endpoint, timeoutMs);
  const rows = parseRssItems(xml);

  if (!rows.length) {
    throw new Error('RSS source returned no items.');
  }

  return rows.slice(0, limit).map((item, index) =>
    createTrend({
      platform,
      title: item.title,
      rank: index + 1,
      heat: null,
      url: item.link,
      region,
      category,
      tags: [platform, 'rss', category],
      summary: item.description,
      sourceType: 'rss',
      sourceMessage: `${sourceMessagePrefix}: ${endpoint}.`
    })
  );
}

async function fetchRssText(endpoint, timeoutMs = 15000) {
  try {
    const response = await fetchWithTimeout(
      endpoint,
      {
        headers: {
          Accept: 'application/rss+xml,text/xml,application/xml',
          'User-Agent': 'Mozilla/5.0'
        }
      },
      timeoutMs
    );

    if (!response.ok) {
      throw new Error(`RSS request failed with ${response.status}`);
    }

    return await response.text();
  } catch (error) {
    return fetchRssTextWithCurl(endpoint, error, timeoutMs);
  }
}

function fetchRssTextWithCurl(endpoint, originalError, timeoutMs) {
  return new Promise((resolve, reject) => {
    const curlTimeout = Math.max(5, Math.ceil(timeoutMs / 1000));
    execFile(
      'curl',
      [
        '--location',
        '--silent',
        '--show-error',
        '--max-time',
        String(curlTimeout),
        '--user-agent',
        'Mozilla/5.0',
        '--header',
        'Accept: application/rss+xml,text/xml,application/xml',
        endpoint
      ],
      { timeout: (curlTimeout + 2) * 1000, maxBuffer: 10 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`${originalError.message} | curl fallback failed: ${(stderr || error.message).trim()}`));
          return;
        }

        resolve(stdout);
      }
    );
  });
}

function parseRssItems(xml) {
  try {
    // No cdataPropName: CDATA is merged into the text value. Using the same name as
    // textNodeName turned every CDATA title into [{ text }] and yystv parsed as 0 items.
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      removeNSPrefix: true,
      textNodeName: 'text',
      parseTagValue: false,
      processEntities: false
    });
    const parsed = parser.parse(xml);
    const rssItems = asArray(parsed?.rss?.channel?.item || parsed?.rdf?.item);
    const atomItems = asArray(parsed?.feed?.entry);
    const rows = rssItems.length ? rssItems.map(fromRssItem) : atomItems.map(fromAtomEntry);
    return rows.filter((item) => item.title && item.link);
  } catch {
    return parseRssItemsWithRegex(xml);
  }
}

function fromRssItem(item) {
  return {
    title: cleanNodeText(item.title),
    link: cleanNodeText(item.link || item.guid),
    description: cleanNodeText(item.description || item.encoded || item.summary || '')
  };
}

function fromAtomEntry(item) {
  return {
    title: cleanNodeText(item.title),
    link: atomLink(item.link),
    description: cleanNodeText(item.summary || item.content || '')
  };
}

function atomLink(link) {
  if (Array.isArray(link)) {
    const alternate = link.find((item) => !item.rel || item.rel === 'alternate') || link[0];
    return cleanNodeText(alternate?.href || alternate);
  }
  return cleanNodeText(link?.href || link);
}

function cleanNodeText(value = '') {
  // Descriptions may hold raw HTML (CDATA) or entity-escaped HTML; strip tags in both forms.
  return stripTags(decodeXml(stripTags(nodeText(value)))).replace(/\s+/g, ' ').trim();
}

// Accept every shape the parser can produce: string, number, { text }, or arrays of those.
function nodeText(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(nodeText).join('');
  if (typeof value === 'object') return nodeText(value.text ?? value['#text'] ?? '');
  return String(value);
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function parseRssItemsWithRegex(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((match) => {
    const block = match[1];
    return {
      title: decodeXml(readTag(block, 'title')).trim(),
      link: decodeXml(readTag(block, 'link')).trim(),
      description: decodeXml(stripTags(readTag(block, 'description'))).trim()
    };
  }).filter((item) => item.title && item.link);
}

function readTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
  if (!match) return '';
  return match[1].replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '');
}

function stripTags(value = '') {
  return value.replace(/<[^>]+>/g, '');
}

function decodeXml(value = '') {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, code) => safeCodePoint(Number(code)));
}

function safeCodePoint(code) {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

module.exports = {
  fetchRssTrends,
  parseRssItems
};
