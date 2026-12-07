import test from 'node:test';
import assert from 'node:assert/strict';
import { authorize, currentPasscode, rateLimit, readJson, tooMany } from '../functions/lib/http.js';

function requestWithPasscode(passcode) {
  return new Request('https://example.test/api/records', {
    headers: { 'x-passcode': passcode }
  });
}

test('authorize compares passcodes and supports the configured KV value', async () => {
  const env = {
    ACCESS_PASSCODE: 'fallback',
    CONFIG: { get: async (key) => key === 'passcode' ? 'remote' : '' }
  };
  assert.equal(await currentPasscode(env), 'remote');
  assert.equal(await authorize(requestWithPasscode('remote'), env), true);
  assert.equal(await authorize(requestWithPasscode('fallback'), env), false);
  assert.equal(await authorize(requestWithPasscode(''), env), false);
});

test('authorize fails closed when neither KV nor environment supplies a passcode', async () => {
  assert.equal(await authorize(requestWithPasscode(''), {}), false);
});

test('readJson accepts only JSON objects', async () => {
  const request = (body, contentType = 'application/json') => new Request('https://example.test/api/records', {
    method: 'POST', headers: { 'content-type': contentType }, body
  });
  assert.deepEqual(await readJson(request('{"name":"牛奶"};'.replace(';', ''))), { name: '牛奶' });
  for (const body of ['not-json', '[]', 'null', '"text"']) {
    await assert.rejects(readJson(request(body)), (err) => err.status === 400);
  }
  await assert.rejects(readJson(request('{"name":"x"}', 'text/plain')), (err) => err.status === 415);
});

test('readJson rejects bodies over the configured limit without parsing them', async () => {
  const request = new Request('https://example.test/api/records', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: `{"name":"${'x'.repeat(17 * 1024)}"}`
  });
  await assert.rejects(readJson(request, { maxBytes: 16 * 1024 }), (err) => err.status === 413);
});

test('rate limit bounds repeated requests and returns Retry-After', () => {
  const request = new Request('https://example.test/api/records', {
    headers: { 'cf-connecting-ip': `test-${Date.now()}-${Math.random()}` }
  });
  assert.equal(rateLimit(request, { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' }).ok, true);
  assert.equal(rateLimit(request, { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' }).ok, true);
  const limited = rateLimit(request, { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' });
  assert.equal(limited.ok, false);
  assert.ok(limited.retryAfter >= 1 && limited.retryAfter <= 60);
  assert.equal(tooMany(limited.retryAfter).headers.get('retry-after'), String(limited.retryAfter));
});
