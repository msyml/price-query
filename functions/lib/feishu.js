/** 飞书多维表格读写封装，凭证来自 Pages 环境变量 */
import { HttpError } from './http.js';

const BASE = 'https://open.feishu.cn/open-apis';
const UPSTREAM_TIMEOUT_MS = 15_000;
const TOKEN_CACHE_MAX = 32;
const MAX_PAGES = 10_000;

// 按应用凭证隔离 token；pending 让并发首次请求共用同一次换 token 操作。
const tokenCache = new Map();

function credentials(env) {
  const appId = String(env?.FEISHU_APP_ID ?? '');
  const appSecret = String(env?.FEISHU_APP_SECRET ?? '');
  if (!appId || !appSecret) throw new HttpError('飞书应用凭证未配置', 500);
  return { appId, appSecret, key: `${appId}\0${appSecret}` };
}

function invalidateToken(key, entry) {
  if (tokenCache.get(key) === entry) tokenCache.delete(key);
}

async function getToken(env) {
  const { appId, appSecret, key } = credentials(env);
  let entry = tokenCache.get(key);
  const now = Date.now();
  // 提前一分钟过期，避免请求在飞行途中碰到 token 的有效期边界。
  if (entry?.value && entry.expiresAt > now + 60_000) return entry.value;
  if (entry?.pending) return entry.pending;
  if (!entry) {
    entry = { value: '', expiresAt: 0, pending: null };
    // 本地/预览环境可能切换多套应用凭证，缓存也必须有界。
    if (tokenCache.size >= TOKEN_CACHE_MAX) tokenCache.delete(tokenCache.keys().next().value);
    tokenCache.set(key, entry);
  }

  entry.pending = (async () => {
    const data = await upstreamFetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret })
    });
    if (data.code !== 0 || !data.tenant_access_token) {
      throw new HttpError(`获取 tenant_access_token 失败：${data.code} ${data.msg ?? ''}`.trim(), 502);
    }
    const seconds = Number(data.expire ?? 7200);
    const expiresIn = Number.isFinite(seconds) && seconds > 0 ? seconds : 7200;
    entry.value = data.tenant_access_token;
    entry.expiresAt = Date.now() + expiresIn * 1000;
    return entry.value;
  })();

  try {
    return await entry.pending;
  } finally {
    // 失败不能留下永久 pending 或被其他应用的失败请求清掉。
    if (entry.pending) {
      entry.pending = null;
      if (!entry.value) invalidateToken(key, entry);
    }
  }
}

async function upstreamFetch(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    // 读取正文也必须受同一个 signal 约束；仅 await fetch 会在收到响应头后提前撤掉超时。
    const res = await fetch(url, { ...options, signal: controller.signal });
    const data = await res.json();
    if (!res.ok) throw new HttpError(`飞书接口返回 HTTP ${res.status}`, 502);
    return data;
  } catch (err) {
    if (controller.signal.aborted) throw new HttpError('飞书接口请求超时，请稍后重试', 504);
    if (err instanceof SyntaxError) throw new HttpError('飞书接口返回了无效响应', 502);
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function call(env, path, { method = 'GET', query, body, retryAuth = true } = {}) {
  const { key } = credentials(env);
  const token = await getToken(env);
  const url = new URL(BASE + path);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(name, String(value));
  }

  const data = await upstreamFetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  // 只重试幂等读取；写请求返回无效 token 时由用户重试，避免意外重复创建记录。
  if (data.code === 99991663 && retryAuth && method === 'GET') {
    invalidateToken(key, tokenCache.get(key));
    return call(env, path, { method, query, body, retryAuth: false });
  }
  if (data.code !== 0) {
    throw new HttpError(`飞书接口错误：${data.code} ${data.msg ?? ''}`.trim(), 502);
  }
  return data.data;
}

function recordsPath(env) {
  if (!env?.FEISHU_APP_TOKEN || !env?.FEISHU_TABLE_ID) throw new HttpError('飞书表格配置不完整', 500);
  return `/bitable/v1/apps/${env.FEISHU_APP_TOKEN}/tables/${env.FEISHU_TABLE_ID}/records`;
}
const fieldsPath = (env) => `${recordsPath(env).replace(/\/records$/, '/fields')}`;

/** 两类列表接口都以 has_more 为准，并拒绝缺失/重复游标，避免死循环或静默漏数据。 */
async function listAll(env, path, pageSize) {
  const items = [];
  const seen = new Set();
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await call(env, path, { query: { page_size: pageSize, page_token: pageToken } });
    items.push(...(Array.isArray(data?.items) ? data.items : []));
    if (!data?.has_more) return items;
    const next = data.page_token;
    if (typeof next !== 'string' || !next || seen.has(next)) {
      throw new HttpError('飞书分页游标无效，已停止读取以避免重复或死循环', 502);
    }
    seen.add(next);
    pageToken = next;
  }
  throw new HttpError('飞书分页超过安全页数上限', 502);
}

/** 分页拉取整表记录（has_more=false 时即结束，即使仍返回 page_token）。 */
export const listRecords = async (env) => listAll(env, recordsPath(env), 500);

/** 分页读取字段定义，用于取「单选」字段的可选值。 */
export const listFields = async (env) => listAll(env, fieldsPath(env), 100);

export async function createRecord(env, fields) {
  const data = await call(env, recordsPath(env), { method: 'POST', body: { fields } });
  return data.record;
}

export async function updateRecord(env, recordId, fields) {
  const data = await call(env, `${recordsPath(env)}/${recordId}`, {
    method: 'PUT',
    body: { fields }
  });
  return data.record;
}
