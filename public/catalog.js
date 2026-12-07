/** 无 DOM 依赖的目录索引与搜索逻辑，便于在 Node 中做离线回归。 */
export function buildCatalog(rows) {
  const entries = [];
  const byId = new Map();
  const barcodes = new Map();
  for (const row of rows) {
    const entry = {
      row,
      hay: `${row.n ?? ''} ${row.py ?? ''} ${row.bc ?? ''}`.toLowerCase()
    };
    entries.push(entry);
    if (row.rec) byId.set(row.rec, row);
    if (row.bc) {
      const hits = barcodes.get(row.bc) ?? [];
      hits.push(entry);
      barcodes.set(row.bc, hits);
    }
  }
  return { entries, byId, barcodes };
}

export function queryCatalog(catalog, { query = '', brand = '', category = '' } = {}) {
  const raw = query.trim();
  const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
  const matchesFilters = ({ row }) =>
    (!brand || row.br === brand) && (!category || row.c === category);

  // 完整数字条码直接走 Map，无需为每一次扫码扫描整张价目表。
  if (/^\d{6,}$/.test(raw)) {
    const hits = (catalog.barcodes.get(raw) ?? []).filter(matchesFilters);
    if (hits.length) return { rows: hits.map(({ row }) => row), exact: true };
  }

  const result = [];
  for (const entry of catalog.entries) {
    if (!matchesFilters(entry)) continue;
    if (tokens.length && !tokens.every((token) => entry.hay.includes(token))) continue;
    result.push(entry.row);
  }
  return { rows: result, exact: false };
}

/** 用写接口返回的权威记录替换本地缓存；新增记录追加到末尾。 */
export function applySavedRow(rows, saved) {
  if (!saved || typeof saved !== 'object' || !saved.rec || !saved.n) {
    throw new Error('保存接口返回的商品数据不完整，请刷新后重试');
  }
  const next = rows.slice();
  const index = next.findIndex((row) => row.rec === saved.rec);
  if (index < 0) next.push(saved);
  else next[index] = saved;
  return next;
}

export function addOption(options, value) {
  return value && !options.includes(value) ? [...options, value] : options;
}
