/** 统一响应与鉴权工具（Cloudflare Pages Functions 运行时） */

export class HttpError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });

/**
 * 取当前生效的访问口令。
 *
 * 优先读 Cloudflare KV（绑定名 CONFIG、键 passcode）：可在控制台远程改值，即时生效、无需重新部署；
 * 未绑定 KV、键为空或读取失败时，回退到 Pages 环境变量 ACCESS_PASSCODE。
 */
export async function currentPasscode(env) {
  try {
    const fromKv = await env?.CONFIG?.get?.('passcode');
    if (fromKv) return fromKv;
  } catch (err) {
    console.error('读取 KV 口令失败，回退到 ACCESS_PASSCODE:', err);
  }
  return env?.ACCESS_PASSCODE ?? '';
}

export async function authorize(request, env) {
  let expected;
  try {
    expected = await currentPasscode(env);
  } catch (err) {
    // KV 适配器自身异常也必须走统一错误响应，不能变成未捕获的 Workers 异常。
    console.error('读取访问口令失败:', err);
    throw new HttpError('鉴权配置暂时不可用，请稍后重试', 503);
  }
  if (!expected) return false;
  const got = request.headers.get('x-passcode') ?? '';
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 只接受有界的 JSON 普通对象。无上限的 request.json() 会先把整个请求体读入内存。
 * 非法格式在这里报 400，避免把它伪装成“名称为空”等无关的表单错误。
 */
export const readJson = async (request, { maxBytes = 16 * 1024 } = {}) => {
  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new HttpError('请求体必须是 application/json', 415);

  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new HttpError('请求体过大', 413);

  let data;
  try {
    if (request.body) {
      const reader = request.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new HttpError('请求体过大', 413);
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      data = JSON.parse(new TextDecoder().decode(bytes));
    } else {
      data = await request.json();
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError('请求体不是有效的 JSON', 400);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError('请求体必须是 JSON 对象', 400);
  }
  return data;
};

/**
 * 统一错误响应。
 *
 * 两种错误区别对待：
 * - HttpError：我们自己抛的校验错误、以及飞书接口返回的业务错误（502）。
 *   这些是给人看的排障信息（例如 91403 权限不足），原样返回。
 * - 其余异常：非预期故障，可能带有内部细节（栈信息、上游报错原文）。
 *   只对外返回笼统文案，**详情只写服务端日志**，避免把内部结构泄露给客户端。
 */
export function handleError(err) {
  if (err instanceof HttpError) return json({ error: err.message }, err.status);
  console.error('未处理异常:', err);
  return json({ error: '服务器错误，请稍后重试' }, 500);
}

/* ---------- 短时间高频请求限制 ---------- */

/**
 * 内存态滑动窗口限流（best-effort）。
 *
 * 状态只存在于当前 Worker 实例内，多实例 / 多边缘节点下为近似值；
 * 本项目请求量很低，够用。若需全局精确限流，应改用 KV 或 Durable Objects。
 */
const HITS = new Map(); // 来源标识 -> 窗口内已放行的请求时间戳数组
let lastSweep = 0;

function limitConfig(env) {
  const max = Number(env?.RATE_LIMIT_MAX ?? 60); // 每窗口允许的请求数，<=0 表示关闭
  const windowMs = Number(env?.RATE_LIMIT_WINDOW_MS ?? 60000); // 窗口长度（毫秒）
  return { max, windowMs };
}

/** 取调用方标识：优先 Cloudflare 真实 IP，其次 X-Forwarded-For，最后回退 */
function clientKey(request) {
  const ip =
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0].trim();
  return ip || 'unknown';
}

/** 返回 { ok, retryAfter }；ok 为 false 时表示该请求已被限流 */
export function rateLimit(request, env) {
  const { max, windowMs } = limitConfig(env);
  if (!(max > 0) || !(windowMs > 0)) return { ok: true };

  const now = Date.now();

  // 惰性清理：每过一个窗口才扫一次，避免 Map 无限增长
  if (now - lastSweep > windowMs) {
    for (const [key, times] of HITS) {
      const kept = times.filter((t) => now - t < windowMs);
      if (kept.length) HITS.set(key, kept);
      else HITS.delete(key);
    }
    lastSweep = now;
  }

  const key = clientKey(request);
  const times = (HITS.get(key) ?? []).filter((t) => now - t < windowMs);

  if (times.length >= max) {
    HITS.set(key, times);
    const retryAfter = Math.max(1, Math.ceil((windowMs - (now - times[0])) / 1000));
    return { ok: false, retryAfter };
  }

  times.push(now);
  HITS.set(key, times); // 数组长度受 max 约束，天然有界
  return { ok: true };
}

/** 429 响应 */
export function tooMany(retryAfter = 60) {
  return new Response(JSON.stringify({ error: '请求过于频繁，请稍后再试' }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': String(retryAfter)
    }
  });
}