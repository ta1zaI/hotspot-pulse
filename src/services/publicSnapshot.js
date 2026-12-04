// Builds the payload for GET /api/trends. The stored snapshot stays complete (daily building
// and suggestions read it directly); the browser only receives the fields it renders, and
// cluster sources become id references to the items list instead of duplicated objects.
const ITEM_FIELDS = [
  'id', 'platform', 'title', 'rank', 'heat', 'url', 'category', 'tags', 'sourceType',
  'capturedAt', 'platformLabel', 'platformGroup', 'platformGroupLabel'
];

function toPublicSnapshot(snapshot) {
  if (!snapshot) return snapshot;
  const items = (snapshot.items || []).map(pickItem);
  const itemIds = new Set(items.map((item) => item.id));
  const extraItems = [];

  const clusters = (snapshot.clusters || []).map((cluster) => {
    const sourceIds = [];
    for (const source of cluster.sources || []) {
      if (!source?.id) continue;
      if (!itemIds.has(source.id)) {
        // Keep the reference resolvable even if an older snapshot is out of sync.
        itemIds.add(source.id);
        extraItems.push(pickItem(source));
      }
      sourceIds.push(source.id);
    }
    return {
      id: cluster.id,
      canonicalTitle: cluster.canonicalTitle,
      category: cluster.category,
      score: cluster.score,
      platforms: cluster.platforms || [],
      platformGroups: cluster.platformGroups || [],
      sourceIds
    };
  });

  return {
    generatedAt: snapshot.generatedAt,
    region: snapshot.region,
    items: extraItems.length ? [...items, ...extraItems] : items,
    clusters,
    connectors: snapshot.connectors || [],
    platformGroups: snapshot.platformGroups || [],
    categories: snapshot.categories || [],
    schema: 2
  };
}

function pickItem(item) {
  const result = {};
  for (const field of ITEM_FIELDS) {
    if (item[field] !== undefined && item[field] !== null && item[field] !== '') result[field] = item[field];
  }
  return result;
}

module.exports = { toPublicSnapshot };
