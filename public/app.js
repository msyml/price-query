import { addOption, applySavedRow, buildCatalog, queryCatalog } from './catalog.js';

const API = './api/records';
const STORAGE_KEY = 'price_query_passcode';
const PAGE_SIZE = 60;

const el = (id) => document.getElementById(id);

const gate = el('gate');
const gateForm = el('gate-form');
const gateInput = el('gate-input');
const gateSubmit = el('gate-submit');
const gateError = el('gate-error');

const app = el('app');
const list = el('list');
const empty = el('empty');
const resultCount = el('result-count');
const exactTag = el('tag-exact');
const qInput = el('q');
const clearBtn = el('clear-btn');
const brandSelect = el('brand');
const catSelect = el('cat');

const editor = el('editor');
const editorForm = el('editor-form');
const editorTitle = el('editor-title');
const editorMsg = el('editor-msg');
const editorSave = el('editor-save');
const fName = el('f-name');
const fBrand = el('f-brand');
const brandList = el('brand-options');
const fCat = el('f-cat');
const fRetail = el('f-retail');

let passcode = '';
let rows = [];
let brands = [];
let categories = [];
let catalog = buildCatalog([]);
let editingId = null;
let saving = false;
let renderedRows = [];
let renderedCount = 0;
let renderFrame = 0;

/* ---------- 后端接口（口令放在请求头） ---------- */

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: {
      'x-passcode': passcode,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store'
  });

  let data = {};
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应按空对象处理 */
  }
  if (!res.ok) {
    // 已解锁状态下收到 401 说明服务端口令已变更，清除缓存并要求重新输入
    if (res.status === 401 && !app.hidden) relock('访问口令已更新，请重新输入');
    const err = new Error(data.error || `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function replaceRows(nextRows) {
  rows = nextRows;
  catalog = buildCatalog(rows);
}

async function fetchData() {
  const data = await api(API);
  replaceRows(Array.isArray(data.rows) ? data.rows : []);
  brands = Array.isArray(data.brands) ? data.brands : [];
  categories = Array.isArray(data.categories) ? data.categories : [];

  el('meta-count').textContent = `共 ${data.count ?? rows.length} 个商品`;
  el('meta-time').textContent = formatTime(data.generatedAt);
  fillSelect(brandSelect, '全部品牌', rows.map((r) => r.br));
  fillSelect(catSelect, '全部分类', rows.map((r) => r.c));
}

/* ---------- 解锁流程 ---------- */

gateForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const value = gateInput.value;
  if (!value) return;

  gateSubmit.disabled = true;
  gateError.hidden = true;
  passcode = value;
  try {
    await fetchData();
    localStorage.setItem(STORAGE_KEY, value);
    gate.hidden = true;
    app.hidden = false;
    render();
  } catch (err) {
    passcode = '';
    gateError.textContent =
      err.status === 401 ? '口令不正确，请重试' : `无法加载数据：${err.message}`;
    gateError.hidden = false;
    gateInput.select();
  } finally {
    gateSubmit.disabled = false;
  }
});

function relock(message = '') {
  localStorage.removeItem(STORAGE_KEY);
  passcode = '';
  replaceRows([]);
  brands = [];
  categories = [];
  renderedRows = [];
  renderedCount = 0;
  cancelAnimationFrame(renderFrame);
  clearTimeout(renderTimerSet);
  list.replaceChildren();
  // 即使保存请求稍后返回 401，也必须关闭独立于 app 容器的编辑遮罩。
  saving = false;
  closeEditor();
  app.hidden = true;
  gate.hidden = false;
  gateInput.value = '';
  gateError.textContent = message;
  gateError.hidden = !message;
  gateInput.focus();
}

el('lock-btn').addEventListener('click', () => relock());

/* ---------- 筛选 ---------- */

function fillSelect(select, placeholder, values) {
  const previous = select.value;
  const counts = new Map();
  for (const value of values) {
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh')
  );

  const fragment = document.createDocumentFragment();
  const placeholderOption = document.createElement('option');
  placeholderOption.value = '';
  placeholderOption.textContent = placeholder;
  fragment.append(placeholderOption);
  for (const [name, count] of sorted) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = `${name} (${count})`;
    fragment.append(option);
  }
  select.replaceChildren(fragment);
  // 刷新/保存不应把用户正在使用的筛选条件重置掉。
  if (previous && counts.has(previous)) select.value = previous;
}

function queryRows() {
  return queryCatalog(catalog, {
    query: qInput.value,
    brand: brandSelect.value,
    category: catSelect.value
  });
}

/* ---------- 渲染：只挂载视口附近的卡片，滚动时继续追加 ---------- */

function render() {
  const { rows: matched, exact } = queryRows();
  renderedRows = matched;
  renderedCount = 0;
  cancelAnimationFrame(renderFrame);
  list.replaceChildren();

  exactTag.hidden = !exact;
  resultCount.textContent = `匹配 ${matched.length} 个商品`;
  clearBtn.hidden = !qInput.value;
  empty.hidden = matched.length > 0;

  // 先填满首屏，之后只在接近列表末尾时追加，避免几千卡片阻塞输入。
  const available = Math.max(1, window.innerHeight - list.getBoundingClientRect().top);
  const initial = Math.min(PAGE_SIZE, Math.max(20, Math.ceil(available / 120) + 10));
  appendCards(initial);
}

function appendCards(count = PAGE_SIZE) {
  if (renderedCount >= renderedRows.length) return;
  const end = Math.min(renderedRows.length, renderedCount + count);
  const html = [];
  for (let i = renderedCount; i < end; i += 1) html.push(cardHTML(renderedRows[i]));
  list.insertAdjacentHTML('beforeend', html.join(''));
  renderedCount = end;
}

function appendWhenNearEnd() {
  if (app.hidden || renderedCount >= renderedRows.length) return;
  if (list.getBoundingClientRect().bottom < window.innerHeight + 600) {
    // rAF 合并高频 scroll 事件，避免同一帧反复测量/追加。
    if (renderFrame) return;
    renderFrame = requestAnimationFrame(() => {
      renderFrame = 0;
      appendCards();
    });
  }
}

window.addEventListener('scroll', appendWhenNearEnd, { passive: true });
window.addEventListener('resize', appendWhenNearEnd);

function cardHTML(row) {
  const badges = [
    row.br ? `<span class="badge brand">${esc(row.br)}</span>` : '',
    row.c ? `<span class="badge cat">${esc(row.c)}</span>` : ''
  ].join('');

  const extras = [
    row.s ? `<span><i>散称价</i><b>${esc(row.s)}</b></span>` : '',
    row.pk ? `<span><i>整箱|整包</i><b>${esc(row.pk)}</b></span>` : ''
  ].join('');

  return `<article class="card">
    <div class="card-top">
      <div class="card-head">
        <h2 class="name">${esc(row.n)}</h2>
        ${badges ? `<div class="badges">${badges}</div>` : ''}
      </div>
      <button type="button" class="edit-btn" data-act="edit" data-rec="${esc(row.rec)}" aria-label="编辑商品">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>
      </button>
    </div>
    <div class="prices">
      <div class="price main"><span>零售价</span>${money(row.r)}</div>
      <div class="price"><span>批发价</span>${money(row.w)}</div>
    </div>
    ${extras ? `<div class="extras">${extras}</div>` : ''}
  </article>`;
}

const esc = (value) =>
  String(value ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function money(value) {
  if (value == null || typeof value !== 'number' || !Number.isFinite(value)) {
    return '<strong class="miss">—</strong>';
  }
  return `<strong>¥${value}</strong>`;
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso ?? '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

let renderTimerSet;
function scheduleRender() {
  clearTimeout(renderTimerSet);
  renderTimerSet = setTimeout(render, 80);
}

qInput.addEventListener('input', scheduleRender);
brandSelect.addEventListener('change', render);
catSelect.addEventListener('change', render);

clearBtn.addEventListener('click', () => {
  qInput.value = '';
  render();
  qInput.focus();
});

el('reset-btn').addEventListener('click', () => {
  qInput.value = '';
  brandSelect.value = '';
  catSelect.value = '';
  render();
});

/* ---------- 添加 / 编辑弹窗 ---------- */

function fillEditorSelects() {
  // 品牌用 datalist 提供关键词联想，同时允许直接输入新品牌（保存时由飞书自动新建选项）
  brandList.innerHTML = brands.map((v) => `<option value="${esc(v)}"></option>`).join('');
  fCat.innerHTML =
    `<option value="">请选择分类</option>` +
    categories.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
}

function showEditorMsg(text, isError = true) {
  editorMsg.textContent = text;
  editorMsg.classList.toggle('error', isError);
  editorMsg.hidden = !text;
}

function openEditor(mode, row) {
  if (saving) return;
  editingId = mode === 'edit' ? row.rec : null;
  fillEditorSelects();
  editorTitle.textContent = mode === 'edit' ? '编辑商品' : '添加商品';
  editorSave.textContent = mode === 'edit' ? '保存' : '添加';
  editorSave.disabled = false;
  showEditorMsg('');
  fName.value = row?.n ?? '';
  fBrand.value = row?.br ?? '';
  fCat.value = row?.c ?? '';
  fRetail.value = row?.r ?? '';
  editor.hidden = false;
  fName.focus();
}

function closeEditor() {
  if (saving) return;
  editor.hidden = true;
  editingId = null;
}

el('add-btn').addEventListener('click', () => openEditor('add'));
el('editor-cancel').addEventListener('click', closeEditor);
editor.addEventListener('click', (event) => {
  if (event.target === editor) closeEditor();
});

editorForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving) return;

  const payload = {
    name: fName.value.trim(),
    brand: fBrand.value.trim(),
    category: fCat.value,
    retail: fRetail.value
  };

  if (!payload.name) return showEditorMsg('请填写商品名称');
  if (!payload.category) return showEditorMsg('请选择所属分类');
  if (payload.retail === '' || !payload.retail.trim() || !Number.isFinite(Number(payload.retail)) || Number(payload.retail) < 0) {
    return showEditorMsg('请填写有效的零售价');
  }

  saving = true;
  editorSave.disabled = true;
  el('editor-cancel').disabled = true;
  showEditorMsg(editingId ? '保存中…' : '添加中…', false);

  try {
    // 保存期间不允许切换目标记录；写接口的返回记录是这次操作的权威结果。
    const result = editingId
      ? await api(`${API}/${encodeURIComponent(editingId)}`, { method: 'PUT', body: payload })
      : await api(API, { method: 'POST', body: payload });
    const saved = result.row;
    replaceRows(applySavedRow(rows, saved));
    brands = addOption(brands, saved.br);
    categories = addOption(categories, saved.c);
    el('meta-count').textContent = `共 ${rows.length} 个商品`;
    el('meta-time').textContent = formatTime(new Date().toISOString());
    fillSelect(brandSelect, '全部品牌', rows.map((r) => r.br));
    fillSelect(catSelect, '全部分类', rows.map((r) => r.c));
    saving = false;
    closeEditor();
    render();
  } catch (err) {
    saving = false;
    showEditorMsg(err.message);
  } finally {
    editorSave.disabled = false;
    el('editor-cancel').disabled = false;
  }
});

/* ---------- 列表上的编辑 ---------- */

list.addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-act]');
  if (!btn || btn.dataset.act !== 'edit') return;

  const row = catalog.byId.get(btn.dataset.rec);
  if (row) openEditor('edit', row);
});

/* ---------- 刷新 ---------- */

el('refresh-btn').addEventListener('click', async (event) => {
  const btn = event.currentTarget;
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    await fetchData();
    render();
  } catch (err) {
    alert(`刷新失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '刷新';
  }
});

/* ---------- 启动：尝试用本地缓存口令自动解锁 ---------- */

(async function boot() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (!saved) {
    gateInput.focus();
    return;
  }
  passcode = saved;
  try {
    await fetchData();
    gate.hidden = true;
    app.hidden = false;
    render();
  } catch (err) {
    // 口令已变更（服务端 401）时清除缓存，需重新输入；其余错误保留缓存以便重试
    if (err.status === 401) {
      localStorage.removeItem(STORAGE_KEY);
      gateError.textContent = '访问口令已更新，请重新输入';
      gateError.hidden = false;
    }
    passcode = '';
    gate.hidden = false;
    gateInput.focus();
  }
})();
