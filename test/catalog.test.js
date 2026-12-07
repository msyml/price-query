import test from 'node:test';
import assert from 'node:assert/strict';
import { addOption, applySavedRow, buildCatalog, queryCatalog } from '../public/catalog.js';

const rows = [
  { rec: 'rec1', n: '纯牛奶', py: 'cnn', br: '品牌甲', c: '饮品', bc: '690000001' },
  { rec: 'rec2', n: '矿泉水', py: 'kqs', br: '品牌乙', c: '饮品', bc: '690000002' },
  { rec: 'rec3', n: '面包', py: 'mb', br: '', c: '食品', bc: '' }
];

test('catalog keeps multi-token search, brand/category filters and blank fields', () => {
  const catalog = buildCatalog(rows);
  assert.deepEqual(queryCatalog(catalog, { query: ' 牛奶 CNN ' }).rows.map((row) => row.rec), ['rec1']);
  assert.deepEqual(queryCatalog(catalog, { query: 'kqs', category: '食品' }).rows, []);
  assert.deepEqual(queryCatalog(catalog, { category: '食品' }).rows.map((row) => row.rec), ['rec3']);
});

test('exact barcode lookup uses the index and respects active filters', () => {
  const catalog = buildCatalog(rows);
  assert.deepEqual(queryCatalog(catalog, { query: '690000002' }), { rows: [rows[1]], exact: true });
  assert.deepEqual(queryCatalog(catalog, { query: '690000002', brand: '品牌甲' }).rows, []);
  assert.equal(queryCatalog(catalog, { query: '69000000', brand: '品牌甲' }).exact, false);
});

test('saved server records update or insert locally without discarding other rows', () => {
  const original = rows.slice();
  const updated = { ...rows[0], n: '新牛奶', r: 3 };
  const afterUpdate = applySavedRow(rows, updated);
  assert.equal(afterUpdate[0], updated);
  assert.equal(afterUpdate.length, rows.length);
  assert.equal(rows[0].n, '纯牛奶');

  const inserted = { rec: 'rec4', n: '新品牌商品', br: '新品牌', c: '新分类' };
  const afterInsert = applySavedRow(rows, inserted);
  assert.equal(afterInsert.length, 4);
  assert.equal(afterInsert.at(-1), inserted);
  assert.deepEqual(addOption([], inserted.br), ['新品牌']);
  assert.deepEqual(addOption(['品牌甲'], '品牌甲'), ['品牌甲']);
  assert.deepEqual(original, rows);
});

test('incomplete write responses fail instead of poisoning the local catalog', () => {
  for (const row of [null, {}, { rec: 'rec4', n: '' }, { n: '无 ID' }]) {
    assert.throws(() => applySavedRow(rows, row), /数据不完整/);
  }
});

test('catalog construction and repeated indexed searches scale without rebuilding DOM data', () => {
  const manyRows = Array.from({ length: 5000 }, (_, i) => ({
    rec: `rec${i}`, n: `商品${i}`, py: `sp${i}`, br: `品牌${i % 20}`, c: '分类', bc: String(100000000 + i)
  }));
  const catalog = buildCatalog(manyRows);
  assert.equal(catalog.byId.get('rec4999'), manyRows[4999]);
  for (let i = 0; i < 100; i += 1) {
    assert.equal(queryCatalog(catalog, { query: '100004999' }).rows[0], manyRows[4999]);
  }
});
