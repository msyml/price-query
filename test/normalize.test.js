import test from 'node:test';
import assert from 'node:assert/strict';
import { validateInput, toFields } from '../functions/lib/normalize.js';

test('validateInput normalizes supported values', () => {
  assert.deepEqual(validateInput({ name: ' 牛奶 ', brand: ' 品牌 ', category: ' 饮品 ', retail: '2.50' }), {
    name: '牛奶', brand: '品牌', category: '饮品', retail: 2.5
  });
});

test('validateInput rejects missing, non-finite, negative and blank-string prices', () => {
  for (const retail of [undefined, null, '', '   ', '\t', 'abc', 'Infinity', '-1']) {
    assert.throws(() => validateInput({ name: '牛奶', category: '饮品', retail }), (err) => err.status === 400);
  }
  assert.throws(() => validateInput({ name: '', category: '饮品', retail: 1 }), (err) => err.status === 400);
  assert.throws(() => validateInput({ name: '牛奶', category: '', retail: 1 }), (err) => err.status === 400);
});

test('toFields preserves the create and edit empty-brand behavior', () => {
  const payload = { name: '牛奶', brand: '', category: '饮品', retail: 0 };
  assert.equal('商品品牌' in toFields(payload), false);
  assert.equal(toFields(payload, { clearBrand: true }).商品品牌, null);
  assert.equal(toFields(payload).零售价, 0);
});
