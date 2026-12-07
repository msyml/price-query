import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestPut } from '../functions/api/records/[id].js';
import { onRequestGet } from '../functions/api/records.js';

const request = (method, body) => new Request('https://example.test/api/records/rec1', {
  method,
  headers: { 'x-passcode': 'secret', 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
const validBody = { name: '牛奶', brand: '', category: '饮品', retail: '2.5' };

test('PUT rejects invalid record IDs and malformed/blank prices before calling upstream', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('invalid input must not reach upstream');
  });
  for (const id of ['../secret', 'rec bad', 'rec/another', 'rec1?x=1', '']) {
    const response = await onRequestPut({ request: request('PUT', validBody), env: { ACCESS_PASSCODE: 'secret' }, params: { id } });
    assert.equal(response.status, 400);
  }
  const blankPrice = await onRequestPut({
    request: request('PUT', { ...validBody, retail: '   ' }),
    env: { ACCESS_PASSCODE: 'secret' }, params: { id: 'rec1' }
  });
  assert.equal(blankPrice.status, 400);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('GET returns 401 before any Feishu access when the passcode is wrong', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unauthenticated request must not reach upstream');
  });
  const response = await onRequestGet({ request: request('GET'), env: { ACCESS_PASSCODE: 'other' } });
  assert.equal(response.status, 401);
  assert.equal(fetchMock.mock.callCount(), 0);
});
