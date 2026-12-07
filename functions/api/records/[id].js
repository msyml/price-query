/** /api/records/:id —— 编辑 */
import { updateRecord } from '../../lib/feishu.js';
import { toRow, toFields, validateInput } from '../../lib/normalize.js';
import { json, authorize, readJson, handleError, HttpError } from '../../lib/http.js';

export async function onRequestPut({ request, env, params }) {
  try {
    if (!(await authorize(request, env))) return json({ error: '口令不正确' }, 401);
    // 飞书 ID 只能是 rec 开头的路径段，拒绝额外路径/控制字符进入上游 URL。
    if (typeof params.id !== 'string' || !/^rec[A-Za-z0-9]{1,64}$/.test(params.id)) {
      throw new HttpError('商品记录 ID 无效', 400);
    }
    const payload = validateInput(await readJson(request));
    // 编辑时允许清空品牌：显式写 null，避免旧品牌残留而与拼音简称矛盾
    const record = await updateRecord(env, params.id, toFields(payload, { clearBrand: true }));
    return json({ ok: true, row: toRow(record) });
  } catch (err) {
    return handleError(err);
  }
}
