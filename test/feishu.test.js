import test from 'node:test';
import assert from 'node:assert/strict';
import { listRecords, listFields, createRecord } from '../functions/lib/feishu.js';

const credentials = { FEISHU_APP_ID: 'app-a', FEISHU_APP_SECRET: 'secret-a' };
const table = { FEISHU_APP_TOKEN: 'base-a', FEISHU_TABLE_ID: 'table-a' };
const env = { ...credentials, ...table };
const realFetch = globalThis.fetch;

function json(data) {
  return Promise.resolve(new Response(JSON.stringify(data), {
    status: 200, headers: { 'content-type': 'application/json' }
  }));
}

function mockFetch(t, handler) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  });
  return calls;
}

test('record pages follow has_more and terminate without an extra request', async (t) => {
  const seen = [];
  mockFetch(t, (url) => {
    if (url.includes('/auth/')) return json({ code: 0, tenant_access_token: `token-${Date.now()}-${Math.random()}`, expire: 7200 });
    const pageToken = new URL(url).searchParams.get('page_token') || '';
    seen.push(pageToken);
    return json({
      code: 0,
      data: pageToken === ''
        ? { items: [{ record_id: 'r1' }], has_more: true, page_token: 'next' }
        : { items: [{ record_id: 'r2' }], has_more: false, page_token: 'last' }
    });
  });
  const rows = await listRecords({ ...env, FEISHU_APP_ID: `records-${Date.now()}` });
  assert.deepEqual(rows.map((row) => row.record_id), ['r1', 'r2']);
  assert.deepEqual(seen, ['', 'next']);
});

test('concurrent listRecords and listFields share one token request', async (t) => {
  let authCalls = 0;
  let releaseToken;
  const blocked = new Promise((resolve) => { releaseToken = resolve; });
  mockFetch(t, async (url) => {
    if (url.includes('/auth/')) {
      authCalls += 1;
      await blocked;
      return json({ code: 0, tenant_access_token: 'shared', expire: 7200 });
    }
    return json({ code: 0, data: { items: [], has_more: false } });
  });
  const pending = Promise.all([
    listRecords({ ...env, FEISHU_APP_ID: 'concurrent-a' }),
    listFields({ ...env, FEISHU_APP_ID: 'concurrent-a' })
  ]);
  releaseToken();
  await pending;
  assert.equal(authCalls, 1);
});

test('token cache is scoped by app credentials, not shared across applications', async (t) => {
  let authCalls = 0;
  mockFetch(t, async (url, options) => {
    if (url.includes('/auth/')) {
      authCalls += 1;
      return json({ code: 0, tenant_access_token: `token-${JSON.parse(options.body).app_id}`, expire: 7200 });
    }
    assert.match(options.headers.Authorization, /token-credential-/);
    return json({ code: 0, data: { items: [], has_more: false } });
  });
  await listRecords({ ...env, FEISHU_APP_ID: 'credential-a' });
  await listRecords({ ...env, FEISHU_APP_ID: 'credential-b' });
  assert.equal(authCalls, 2);
});

test('record pagination rejects a repeated page token instead of looping', async (t) => {
  mockFetch(t, (url) => url.includes('/auth/')
    ? json({ code: 0, tenant_access_token: `repeat-${Date.now()}-${Math.random()}`, expire: 7200 })
    : json({ code: 0, data: { items: [], has_more: true, page_token: 'same' } }));
  await assert.rejects(listRecords({ ...env, FEISHU_APP_ID: `repeat-${Date.now()}` }), (err) => err.status === 502);
});

test('upstream fetch receives an abort signal', async (t) => {
  mockFetch(t, async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    return json({ code: 0, tenant_access_token: `signal-${Date.now()}-${Math.random()}`, expire: 7200 });
  });
  await listRecords({ ...env, FEISHU_APP_ID: `signal-${Date.now()}` });
});

test('a successful token is reused by later reads', async (t) => {
  let authCalls = 0;
  mockFetch(t, async (url) => {
    if (url.includes('/auth/')) {
      authCalls += 1;
      return json({ code: 0, tenant_access_token: 'reused', expire: 7200 });
    }
    return json({ code: 0, data: { items: [], has_more: false } });
  });
  const scoped = { ...env, FEISHU_APP_ID: 'reuse-a' };
  await listRecords(scoped);
  await listFields(scoped);
  assert.equal(authCalls, 1);
});

test('expired-token recovery retries a read once and never replays a create', async (t) => {
  let recordReads = 0;
  let createCalls = 0;
  mockFetch(t, async (url, options) => {
    if (url.includes('/auth/')) {
      return json({ code: 0, tenant_access_token: `token-${Date.now()}-${Math.random()}`, expire: 7200 });
    }
    if (options.method === 'POST') {
      createCalls += 1;
      return json({ code: 99991663, msg: 'invalid token' });
    }
    recordReads += 1;
    return recordReads === 1
      ? json({ code: 99991663, msg: 'invalid token' })
      : json({ code: 0, data: { items: [], has_more: false } });
  });
  await listRecords({ ...env, FEISHU_APP_ID: 'retry-read' });
  assert.equal(recordReads, 2);
  await assert.rejects(createRecord({ ...env, FEISHU_APP_ID: 'retry-write' }, {}), (err) => err.status === 502);
  assert.equal(createCalls, 1);
});

test('missing configuration and invalid responses fail without network access', async (t) => {
  mockFetch(t, async () => { throw new Error('must not fetch'); });
  await assert.rejects(listRecords({}), (err) => err.status === 500);
  await assert.rejects(listRecords({ ...env, FEISHU_APP_TOKEN: '' }), (err) => err.status === 500);
});

test('upstream HTTP failures cannot be mistaken for an empty record list', async (t) => {
  mockFetch(t, async (url) => {
    if (url.includes('/auth/')) {
      return json({ code: 0, tenant_access_token: `http-${Date.now()}-${Math.random()}`, expire: 7200 });
    }
    return new Response(JSON.stringify({ code: 0, data: { items: [], has_more: false } }), {
      status: 503,
      headers: { 'content-type': 'application/json' }
    });
  });
  await assert.rejects(
    listRecords({ ...env, FEISHU_APP_ID: `http-status-${Date.now()}` }),
    (err) => err.status === 502 && /HTTP 503/.test(err.message)
  );
});

test.after(() => { globalThis.fetch = realFetch; });
