'use strict';
/**
 * 哔哩哔哩应用的界面绘制（0.6，按 iDrive 8 的宽屏内容区重排）。
 *
 * 逻辑内容区 1600×424：Kit 用 screens[].fullSrc 把它映射到 2880×764（scale 1.8），
 * 正好铺满 ID8 状态条下方、去掉顶栏和底部按钮栏后的整个应用区域。
 * "head": false 隐藏 Kit 顶栏；栏目和设置都放在左侧 80px 图标栏，本文件只画内容区。
 *
 * 列表：左侧图标栏 + 3 列 × 3 行封面卡片（封面 184×104，标题在右侧自动换行）。
 * 详情：720×405 大视频 + 右侧简介/播放控制 + 最右侧 4 条后续推荐；弹幕叠在视频上。
 * 字体：device = 逻辑字号 × 1.8；40px CJK 图集要求中文逻辑字号 ≤ 22，本文件中文不超过 22。
 */
const W = 1600, H = 424;
const fonts = require('./kit/fonts');
const C = {
  bg: '#0b0c10', rail: '#101116', railActive: '#241d38',
  panel: '#15171d', panel2: '#1c1f27', edge: '#262933',
  text: '#f2f3f5', dim: '#9aa0ad', faint: '#6d7280',
  accent: '#8b6cf6', accent2: '#c4b5fd',
  pink: '#fb7299', pink2: '#ff9bb8', blue: '#00aeec', amber: '#ffb454', white: '#ffffff'
};
const TABS = [
  { id: 'popular', label: '热门' },
  { id: 'ranking', label: '排行' },
  { id: 'search', label: '搜索' },
  { id: 'mine', label: '我的' }
];

/* ---------- 布局 ---------- */
const PAGE_SIZE = 9;      // 3 列 × 3 行
const RAIL = { x: 0, y: 0, w: 80, h: H };
const RAIL_BOX = TABS.map((t, i) => ({ x: 8, y: 8 + i * 58, w: 64, h: 56 }));
const RAIL_SETTINGS = { x: 8, y: 280, w: 64, h: 56, r: 16 };
const RAIL_REFRESH = { x: 8, y: 346, w: 64, h: 30, r: 15 };
const RAIL_BACK = { x: 8, y: 382, w: 64, h: 30, r: 15 };
const CONTENT = { x: 96, y: 0, w: 1488, h: H };
const CENTER = CONTENT.x + CONTENT.w / 2;
const LIST_GAP = 21;
const LIST_COL_W = (CONTENT.w - 2 * LIST_GAP) / 3;
const LIST_ROW_STEP = 122;
const CARD = { coverW: 184, coverH: 104 };
const CARD_BOX = [];
for (let i = 0; i < PAGE_SIZE; i++) {
  CARD_BOX.push({
    x: CONTENT.x + (i % 3) * (LIST_COL_W + LIST_GAP), y: 8 + Math.floor(i / 3) * LIST_ROW_STEP,
    w: LIST_COL_W, h: CARD.coverH
  });
}
const PAGE_ARROW_L = { x: CENTER - 96, y: 384, w: 32, h: 26, r: 13 };
const PAGE_ARROW_R = { x: CENTER + 64, y: 384, w: 32, h: 26, r: 13 };
/* 搜索页（仿 BLBL）：顶部输入框，下面三栏：内置键盘 / 历史+联想 / 热搜 */
const SEARCH_BAR = { x: CONTENT.x, y: 6, w: CONTENT.w, h: 42, r: 21 };
const SEARCH_EDIT_BOX = { x: CONTENT.x, y: 380, w: 420, h: 32, r: 16 };
const SEARCH_MAX = 60;
const KEY = { x: CONTENT.x, y: 98, w: 600, h: 39, gap: 6, step: 44 };
const KEY_COL_W = (KEY.w - 5 * KEY.gap) / 6;
const KEY_ROWS = ['ABCDEF', 'GHIJKL', 'MNOPQR', 'STUVWX', 'YZ1234', '567890'];
const KEYBOARD = [];
KEY_ROWS.forEach((row, ri) => {
  for (let ci = 0; ci < 6; ci++) {
    KEYBOARD.push({ ch: row[ci], x: KEY.x + ci * (KEY_COL_W + KEY.gap), y: KEY.y + ri * KEY.step, w: KEY_COL_W, h: KEY.h, r: 12 });
  }
});
const SEARCH_TOP_ACTIONS = [
  { id: 'search-clear', label: '清空', act: 'search-clear' },
  { id: 'search-backspace', label: '后退', act: 'search-backspace' },
  { id: 'search-space', label: '空格', act: 'search-space' }
];
const ACTION_W = (KEY.w - 2 * KEY.gap) / 3;
const SEARCH_ACTION_BOX = SEARCH_TOP_ACTIONS.map((a, i) => ({
  id: a.id, label: a.label, act: a.act, x: KEY.x + i * (ACTION_W + KEY.gap), y: 56, w: ACTION_W, h: 36, r: 12
}));
const SEARCH_SUBMIT_BOX = { x: KEY.x, y: 370, w: KEY.w, h: 40, r: 12 };
const SEARCH_HISTORY_CLEAR = { x: 720, y: 376, w: 420, h: 38, r: 12 };
const SEARCH_MIDDLE_BOX = [];
for (let i = 0; i < 9; i++) {
  SEARCH_MIDDLE_BOX.push({ x: 720, y: 84 + i * 30, w: 420, h: 30 });
}
const HOT_BOX = [];
for (let i = 0; i < 10; i++) {
  HOT_BOX.push({ x: 1164, y: 84 + i * 30, w: 420, h: 30 });
}
const QR_BOX = { x: 1318, y: 36, w: 250, h: 250 };
const PBOX = { x: 96, y: 6, w: 720, h: 405 };
const IX = 832, IW = 352;
const RIX = 1200, RIW = 384;
const PRIMARY_BOX = { x: IX, y: 300, w: 112, h: 38, r: 19 };
const SEEK_M15_BOX = { x: IX + 120, y: 300, w: 54, h: 38, r: 19 };
const SEEK_P15_BOX = { x: IX + 182, y: 300, w: 54, h: 38, r: 19 };
const DANMAKU_BOX = { x: IX + 244, y: 300, w: 96, h: 38, r: 19 };
const REC_BOX = [];
for (let i = 0; i < 4; i++) {
  REC_BOX.push({ x: RIX, y: 40 + i * 88, w: RIW, h: 76, coverW: 136, coverH: 76 });
}
const LOGOUT_BOX = { x: 236, y: 176, w: 140, h: 38, r: 19 };
const CARD_PLACEHOLDER_TV = 24;

function pad2(n) { return n < 10 ? '0' + n : String(n); }

function compact(n) {
  n = Number(n) || 0;
  const trim = (s) => s.replace(/\.0$/, '');
  if (n >= 100000000) return trim((n / 100000000).toFixed(1)) + '亿';
  if (n >= 10000) return trim((n / 10000).toFixed(1)) + '万';
  return String(Math.round(n));
}

function fmtDuration(sec) {
  sec = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + pad2(m) : String(m)) + ':' + pad2(s);
}

function fmtDate(sec) {
  sec = Number(sec) || 0;
  if (sec <= 0) return '';
  const d = new Date(sec * 1000);
  return d.getFullYear() + '.' + (d.getMonth() + 1) + '.' + d.getDate();
}

/* ---------- 文字清洗 ---------- */
const cleanCache = new Map();
function familyFor(s, opts) {
  let name = (opts && opts.font) || 'label';
  if (/[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]/.test(s)) name = 'korean';
  else if (/[\u3000-\u9fff\uff00-\uffef]/.test(s)) name = 'cjk';
  else if (/[\u0400-\u04ff]/.test(s)) name = fonts.has('cyrillic') ? 'cyrillic' : (fonts.has('cjk') ? 'cjk' : 'label');
  return fonts.has(name) ? name : 'label';
}
function clean(s, opts) {
  s = String(s == null ? '' : s);
  if (!s) return '';
  const fam = familyFor(s, opts);
  const key = fam + '|' + s;
  if (cleanCache.has(key)) return cleanCache.get(key);
  let t = s;
  if (/[\u{1D400}-\u{1D7FF}]/u.test(t)) {
    t = t.replace(/[\u{1D400}-\u{1D7FF}]/gu, (ch) => { try { return ch.normalize('NFKC'); } catch (e) { return ''; } });
  }
  const atlas = fonts.get(fam, 30, t);
  let out = '', dropped = false;
  if (atlas) {
    for (const ch of t) {
      if (ch === '\n' || ch === ' ' || ch === '\t') { out += ch === '\t' ? ' ' : ch; continue; }
      const cp = ch.codePointAt(0);
      if (cp < 32 || cp === 0x7f) { dropped = true; continue; }
      if (atlas.glyphs[cp]) out += ch; else dropped = true;
    }
  } else out = t;
  if (dropped) {
    out = out.replace(/[ \u00a0]{2,}/g, ' ').replace(/\s+([，。！？、：；）】》」』…,.!?:;)])/g, '$1').replace(/^[\s·]+|[\s·]+$/g, '');
  }
  if (cleanCache.size > 500) cleanCache.clear();
  cleanCache.set(key, out);
  return out;
}

/* ---------- 文字辅助 ---------- */
function T(cv, s, x, y, size, color, opts) {
  opts = opts || {};
  const text = clean(s, opts);
  if (!text) return 0;
  return cv.text(text, x, y, size, color, { font: opts.font || 'label', align: opts.align || 'left', literal: true });
}
function Wd(cv, s, size, font) {
  return cv.textWidth(clean(s, { font: font }), size, { font: font || 'label', literal: true });
}
function fit(cv, s, size, maxW, font) {
  s = clean(s, { font: font }).replace(/\s+/g, ' ').trim();
  const o = { font: font || 'label', literal: true };
  if (cv.textWidth(s, size, o) <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (cv.textWidth(s.slice(0, mid) + '…', size, o) <= maxW) lo = mid; else hi = mid - 1;
  }
  return s.slice(0, lo) + '…';
}
function wrap(cv, text, size, maxW, maxLines, font) {
  const s = clean(text, { font: font }).replace(/\r/g, '').trim();
  if (!s) return [];
  const o = { font: font || 'label', literal: true };
  const lines = [];
  s.split('\n').forEach((para) => {
    let cur = '';
    for (const ch of para) {
      const test = cur + ch;
      if (cur && cv.textWidth(test, size, o) > maxW) { lines.push(cur); cur = ch; } else cur = test;
    }
    if (cur) lines.push(cur);
  });
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = fit(cv, lines.slice(maxLines - 1).join(''), size, maxW, font);
  return kept;
}

/* ---------- 图标 ---------- */
function iconFlame(cv, cx, cy, col, hole) {
  cv.fill([[cx, cy - 12], [cx + 6, cy - 2], [cx + 7, cy + 4], [cx + 4, cy + 9], [cx - 3, cy + 10],
    [cx - 8, cy + 6], [cx - 7, cy - 1], [cx - 4, cy - 5], [cx - 1, cy - 7]], col);
  if (hole) cv.fill([[cx, cy - 1], [cx + 3, cy + 4], [cx + 1, cy + 8], [cx - 3, cy + 7], [cx - 4, cy + 4]], hole);
}
function iconBars(cv, cx, cy, col) {
  cv.roundRect(cx - 10, cy + 2, 5, 9, 2.5, col);
  cv.roundRect(cx - 3, cy - 4, 5, 15, 2.5, col);
  cv.roundRect(cx + 4, cy - 10, 5, 21, 2.5, col);
}
function iconSearch(cv, cx, cy, col) {
  cv.arc(cx - 2, cy - 2, 6.8, 9.2, 0, 360, col);
  cv.line(cx + 4, cy + 4, cx + 11, cy + 11, 3, col);
}
function iconUser(cv, cx, cy, col) {
  cv.circle(cx, cy - 6, 6, col);
  cv.roundRect(cx - 11, cy + 3, 22, 11, 8, col);
}
function iconGear(cv, cx, cy, col, hole) {
  cv.arc(cx, cy, 8.2, 11.4, 0, 360, col);
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4;
    cv.line(cx + Math.cos(a) * 9, cy + Math.sin(a) * 9, cx + Math.cos(a) * 13.2, cy + Math.sin(a) * 13.2, 3.4, col);
  }
  cv.circle(cx, cy, 3.4, hole || C.rail);
}
function drawTV(cv, cx, cy, w, h, lw, col) {
  const top = cy - h / 2;
  cv.line(cx - w * 0.16, top - h * 0.24, cx, top, lw, col);
  cv.line(cx + w * 0.16, top - h * 0.24, cx, top, lw, col);
  cv.strokeRoundRect(cx - w / 2, top, w, h, Math.max(4, w * 0.14), lw, col);
  cv.roundRect(cx - w * 0.22, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
  cv.roundRect(cx + w * 0.1, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
}

/* ---------- 占位封面 ---------- */
const ART = [
  ['#ff7eb6', '#7c3aed'], ['#38bdf8', '#1d4ed8'], ['#fb923c', '#db2777'], ['#34d399', '#0f766e'],
  ['#c084fc', '#4f46e5'], ['#f472b6', '#be185d'], ['#facc15', '#ea580c'], ['#60a5fa', '#312e81']
];
function hashStr(s) {
  let h = 5381;
  s = String(s || '');
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}
function placeholderCover(cv, v, x, y, w, h, r, index) {
  const p = ART[hashStr(v && (v.bvid || v.title)) % ART.length];
  cv.card(x, y, w, h, r, [[0, p[0]], [1, p[1]]]);
  cv.circle(x + w * 0.82, y + h * 0.22, w * 0.2, '#ffffff1c');
  cv.circle(x + w * 0.12, y + h * 1.02, w * 0.3, '#00000026');
  const tv = Math.max(24, Math.min(w, h) * 0.42);
  drawTV(cv, x + w * 0.82, y + h * 0.44, tv, tv * 0.7, Math.max(2, tv * 0.07), '#ffffffcc');
  T(cv, pad2((index || 0) + 1), x + 10, y + 27, 20, '#ffffffd9', { font: 'bold' });
}

function coverOf(st, v) {
  const c = st.covers && st.covers[v && v.bvid];
  return c && c.ready && c.id ? c : null;
}

function drawCoverImage(cv, st, v, x, y, w, h, r, index) {
  const cov = coverOf(st, v);
  if (cov && typeof cv.image === 'function') cv.image(cov.id, x, y, w, h, r);
  else placeholderCover(cv, v, x, y, w, h, r, index);
}

/* ---------- 左侧图标栏 ---------- */
function canBack(st) {
  return !!(st.detail || (st.tab === 'search' && st.searchView === 'results') || st.tab !== 'popular');
}

function drawRail(cv, st) {
  cv.fillRect(RAIL.x, RAIL.y, RAIL.w, RAIL.h, C.rail);
  cv.line(RAIL.w - 0.5, 0, RAIL.w - 0.5, H, 1, '#1b1c22');
  TABS.forEach((t, i) => {
    const r = RAIL_BOX[i], on = st.tab === t.id;
    if (on) cv.roundRect(r.x, r.y, r.w, r.h, 16, C.railActive);
    const col = on ? '#d6c8ff' : '#8a8f9c', cx = r.x + r.w / 2, cy = r.y + 22;
    if (t.id === 'popular') iconFlame(cv, cx, cy, col, on ? C.railActive : C.rail);
    else if (t.id === 'ranking') iconBars(cv, cx, cy, col);
    else if (t.id === 'search') iconSearch(cv, cx, cy, col);
    else iconUser(cv, cx, cy, col);
    T(cv, t.label, cx, r.y + 46, 14, col, { align: 'center' });
  });
  // 原来 Kit 顶栏里的设置标签移到左侧栏，顶栏因此可以整条去掉。
  const sr = RAIL_SETTINGS;
  cv.roundRect(sr.x, sr.y, sr.w, sr.h, sr.r, '#15171d');
  iconGear(cv, sr.x + sr.w / 2, sr.y + 22, C.dim, '#15171d');
  T(cv, '设置', sr.x + sr.w / 2, sr.y + 46, 14, C.dim, { align: 'center' });
  // 原来底栏的刷新/返回放在图标栏的空白处，不再单独占用一整条高度。
  cv.roundRect(RAIL_REFRESH.x, RAIL_REFRESH.y, RAIL_REFRESH.w, RAIL_REFRESH.h, RAIL_REFRESH.r, '#191b22');
  T(cv, '刷新', RAIL_REFRESH.x + RAIL_REFRESH.w / 2, RAIL_REFRESH.y + 19, 13, C.dim, { align: 'center' });
  if (canBack(st)) {
    cv.roundRect(RAIL_BACK.x, RAIL_BACK.y, RAIL_BACK.w, RAIL_BACK.h, RAIL_BACK.r, '#191b22');
    T(cv, '返回列表', RAIL_BACK.x + RAIL_BACK.w / 2, RAIL_BACK.y + 19, 13, C.text, { align: 'center' });
  }
}

/* ---------- 状态 ---------- */
function drawState(cv, title, sub) {
  cv.circle(CENTER, 132, 32, '#15171d');
  cv.roundRect(CENTER - 15, 130, 7, 7, 2, C.accent);
  cv.roundRect(CENTER - 4, 125, 7, 12, 2, C.accent);
  cv.roundRect(CENTER + 8, 120, 7, 17, 2, C.accent);
  T(cv, title, CENTER, 190, 20, C.text, { align: 'center' });
  if (sub) T(cv, fit(cv, sub, 14, 900), CENTER, 216, 14, C.dim, { align: 'center' });
}
function drawError(cv, msg, title) {
  cv.circle(CENTER, 128, 30, '#1d1a16');
  T(cv, '!', CENTER, 138, 24, C.amber, { font: 'bold', align: 'center' });
  T(cv, title || '加载失败', CENTER, 186, 20, C.text, { align: 'center' });
  T(cv, fit(cv, msg || '', 14, 900), CENTER, 212, 14, C.dim, { align: 'center' });
  T(cv, '按左侧刷新重试', CENTER, 238, 13, C.faint, { align: 'center' });
}
function drawNotice(cv, text) {
  const w = Math.min(700, Wd(cv, text, 14) + 36);
  const x = 1584 - w, y = 8;
  cv.roundRect(x, y, w, 30, 15, '#2a2340f2');
  T(cv, fit(cv, text, 14, w - 24), x + w / 2, y + 20, 14, C.accent2, { align: 'center' });
}

/* ---------- 封面角标 ---------- */
function drawCoverBadges(cv, v, x, y, w, h, compactMode) {
  const ph = compactMode ? 18 : 20, py = y + h - ph - 6, ty = py + 13;
  const views = compact(v.views);
  const pw = 12 + 8 + 4 + Wd(cv, views, 12) + 8;
  cv.roundRect(x + 6, py, pw, ph, 9, '#000000a6');
  cv.fill([[x + 13, py + 6], [x + 13, py + 14], [x + 19, py + 10]], C.white);
  T(cv, views, x + 21, ty, 12, C.white);
  if (v.duration) {
    const du = fmtDuration(v.duration);
    const dw = Wd(cv, du, 12) + 14;
    cv.roundRect(x + w - 6 - dw, py, dw, ph, 9, '#000000a6');
    T(cv, du, x + w - 6 - 7, ty, 12, C.white, { align: 'right' });
  }
}

/* ---------- 列表卡片（小封面 + 标题在右侧） ---------- */
function drawCard(cv, st, v, i, index) {
  const b = CARD_BOX[i];
  drawCoverImage(cv, st, v, b.x, b.y, CARD.coverW, CARD.coverH, 10, index);
  drawCoverBadges(cv, v, b.x, b.y, CARD.coverW, CARD.coverH, false);
  const tx = b.x + CARD.coverW + 14, tw = b.w - CARD.coverW - 14;
  const lines = wrap(cv, v.title || '（无标题）', 18, tw, 2);
  lines.forEach((line, j) => T(cv, line, tx, b.y + 22 + j * 23, 18, C.text));
  const date = fmtDate(v.pubdate);
  const owner = 'UP ' + (v.owner || '未知 UP 主');
  const mw = date ? tw - Wd(cv, date, 13) - 10 : tw;
  T(cv, fit(cv, owner, 13, mw), tx, b.y + 84, 13, C.dim);
  if (date) T(cv, date, tx + tw, b.y + 84, 13, C.faint, { align: 'right' });
}

/* ---------- 页码 ---------- */
function pageInfo(st) {
  let list = null;
  if (st.tab === 'popular') list = st.lists.popular;
  else if (st.tab === 'ranking') list = st.lists.ranking;
  else if (st.tab === 'search' && st.searchView === 'results') list = st.lists.search;
  if (!list || !list.items || !list.items.length) return null;
  const pages = Math.max(1, Math.ceil(list.items.length / PAGE_SIZE));
  return { page: Math.min(list.page || 0, pages - 1), pages: pages };
}

function chevron(cv, cx, cy, dir, col) {
  cv.line(cx + dir * 4, cy - 6, cx - dir * 3, cy, 2.4, col);
  cv.line(cx - dir * 3, cy, cx + dir * 4, cy + 6, 2.4, col);
}

function drawPager(cv, info) {
  if (!info) return;
  cv.roundRect(PAGE_ARROW_L.x, PAGE_ARROW_L.y, PAGE_ARROW_L.w, PAGE_ARROW_L.h, PAGE_ARROW_L.r, '#181a21');
  cv.roundRect(PAGE_ARROW_R.x, PAGE_ARROW_R.y, PAGE_ARROW_R.w, PAGE_ARROW_R.h, PAGE_ARROW_R.r, '#181a21');
  chevron(cv, PAGE_ARROW_L.x + PAGE_ARROW_L.w / 2, PAGE_ARROW_L.y + 13, -1, C.dim);
  chevron(cv, PAGE_ARROW_R.x + PAGE_ARROW_R.w / 2, PAGE_ARROW_R.y + 13, 1, C.dim);
  T(cv, (info.page + 1) + ' / ' + info.pages, CENTER, 402, 14, C.dim, { align: 'center' });
}

function drawList(cv, st, list, label) {
  list = list || {};
  if ((list.loading || !list.at) && (!list.items || !list.items.length) && !list.error) {
    return drawState(cv, '正在加载…', label === '搜索' ? '正在搜索「' + (list.keyword || '') + '」' : '内容来自 Bilibili');
  }
  if (list.error && (!list.items || !list.items.length)) return drawError(cv, list.error, label === '搜索' ? '搜索失败' : '加载失败');
  const items = list.items || [];
  if (!items.length) return drawState(cv, label === '搜索' ? '没有找到相关视频' : '暂无内容', label === '搜索' ? '换个关键词再试试' : '');
  const page = list.page || 0, start = page * PAGE_SIZE, slice = items.slice(start, start + PAGE_SIZE);
  if (!slice.length) return drawState(cv, '暂无内容', '');
  slice.forEach((v, i) => drawCard(cv, st, v, i, start + i));
  drawPager(cv, pageInfo(st));
  if (label === '搜索' && list.keyword) {
    const box = SEARCH_EDIT_BOX, ty = box.y + 21;
    cv.roundRect(box.x, box.y, box.w, box.h, box.r, '#181a21');
    T(cv, fit(cv, '搜索「' + list.keyword + '」', 14, box.w - 92), box.x + 14, ty, 14, C.text);
    T(cv, '修改', box.x + box.w - 14, ty, 12, C.accent2, { align: 'right' });
  }
}

/* ---------- 搜索首页：输入框 + 内置键盘 + 历史/联想 + 热搜 ---------- */
/** BLBL 逻辑：历史里包含当前输入的词，加上服务端联想词，去重后显示。 */
function searchMiddle(st) {
  const q = String(st.searchInput || '').trim().toLowerCase();
  const out = [], seen = Object.create(null);
  const add = (s, history) => {
    if (out.length >= 9) return;
    s = String(s == null ? '' : s).trim();
    if (!s) return;
    const k = s.toLowerCase();
    if (seen[k]) return;
    seen[k] = true; out.push({ text: s, history: !!history });
  };
  (st.searchHistory || []).forEach((kw) => { if (!q || String(kw).toLowerCase().indexOf(q) >= 0) add(kw, true); });
  const sg = st.suggest;
  if (q && sg && String(sg.q || '').trim().toLowerCase() === q && sg.items) sg.items.forEach((kw) => add(kw, false));
  return out;
}

function drawSearchHome(cv, st) {
  const input = String(st.searchInput || '');
  const q = input.trim();
  const placeholder = st.searchDefault || '输入关键词（字母/数字），或点右侧热搜';

  /* 输入框 */
  cv.roundRect(SEARCH_BAR.x, SEARCH_BAR.y, SEARCH_BAR.w, SEARCH_BAR.h, SEARCH_BAR.r, '#16181f');
  cv.strokeRoundRect(SEARCH_BAR.x + 0.5, SEARCH_BAR.y + 0.5, SEARCH_BAR.w - 1, SEARCH_BAR.h - 1, SEARCH_BAR.r, 1.2, input ? '#3a3e4d' : '#242731');
  iconSearch(cv, SEARCH_BAR.x + 25, SEARCH_BAR.y + 21, C.dim);
  const shown = fit(cv, input || placeholder, 17, SEARCH_BAR.w - (input ? 118 : 72));
  T(cv, shown, SEARCH_BAR.x + 48, SEARCH_BAR.y + 27, 17, input ? C.text : C.dim);
  if (input && shown === input) {
    cv.fillRect(SEARCH_BAR.x + 48 + Wd(cv, shown, 17) + 2, SEARCH_BAR.y + 12, 2, 19, C.accent2);
  }
  if (input) {
    cv.roundRect(SEARCH_BAR.x + SEARCH_BAR.w - 38, SEARCH_BAR.y + 10, 24, 24, 12, '#272b37');
    T(cv, '×', SEARCH_BAR.x + SEARCH_BAR.w - 26, SEARCH_BAR.y + 27, 17, C.dim, { align: 'center' });
  }

  /* 左栏：操作按钮 + A-Z/0-9 键盘 + 底部整宽搜索键（BLBL 的顺序） */
  SEARCH_ACTION_BOX.forEach((a) => {
    cv.roundRect(a.x, a.y, a.w, a.h, a.r, '#1c1f27');
    T(cv, a.label, a.x + a.w / 2, a.y + 24, 14, C.dim, { align: 'center' });
  });
  KEYBOARD.forEach((k) => {
    cv.roundRect(k.x, k.y, k.w, k.h, k.r, '#1b1e26');
    T(cv, k.ch, k.x + k.w / 2, k.y + 27, 18, C.text, { align: 'center', font: 'bold' });
  });
  cv.roundRect(SEARCH_SUBMIT_BOX.x, SEARCH_SUBMIT_BOX.y, SEARCH_SUBMIT_BOX.w, SEARCH_SUBMIT_BOX.h, SEARCH_SUBMIT_BOX.r, C.pink);
  T(cv, '搜索', SEARCH_SUBMIT_BOX.x + SEARCH_SUBMIT_BOX.w / 2, SEARCH_SUBMIT_BOX.y + 27, 15, C.white, { align: 'center' });

  /* 中栏：搜索历史 + 输入联想 */
  cv.line(708, 56, 708, 414, 1, '#1b1d24');
  cv.line(1152, 56, 1152, 414, 1, '#1b1d24');
  T(cv, q ? '搜索联想' : '搜索历史', 720, 74, 14, C.dim);
  const mid = searchMiddle(st);
  if (mid.length) {
    mid.forEach((row, i) => {
      const r = SEARCH_MIDDLE_BOX[i];
      cv.roundRect(r.x, r.y, r.w, r.h, 13, '#14161c');
      if (row.history) {
        T(cv, '历史', r.x + 12, r.y + 21, 12, C.accent2);
        T(cv, fit(cv, row.text, 15, r.w - 66), r.x + 50, r.y + 21, 15, C.text);
      } else {
        iconSearch(cv, r.x + 15, r.y + 15, C.faint);
        T(cv, fit(cv, row.text, 15, r.w - 54), r.x + 36, r.y + 21, 15, C.text);
      }
    });
  } else if (q) {
    const sg = st.suggest;
    let msg = '按「搜索」直接搜索';
    let col = C.dim;
    if (sg && String(sg.q || '').trim().toLowerCase() === q.toLowerCase() && sg.loading) msg = '正在获取搜索联想…';
    else if (sg && String(sg.q || '').trim().toLowerCase() === q.toLowerCase() && sg.error) { msg = '搜索联想获取失败'; col = C.amber; }
    T(cv, msg, 720, 128, 15, col);
  } else {
    T(cv, '还没有搜索记录', 720, 128, 15, C.dim);
  }
  if (!q && (st.searchHistory || []).length) {
    const b = SEARCH_HISTORY_CLEAR;
    cv.roundRect(b.x, b.y, b.w, b.h, b.r, '#1b1e26');
    T(cv, '清空搜索记录', b.x + b.w / 2, b.y + 25, 14, C.dim, { align: 'center' });
  }

  /* 右栏：热门搜索 */
  T(cv, '热门搜索', 1164, 74, 14, C.dim);
  const hot = st.hot || {};
  if (hot.loading && (!hot.items || !hot.items.length)) { T(cv, '正在加载热门搜索…', 1164, 128, 15, C.dim); return; }
  if (hot.error && (!hot.items || !hot.items.length)) { T(cv, '热门搜索加载失败', 1164, 128, 15, C.amber); return; }
  if (!hot.items || !hot.items.length) { T(cv, '暂无热门搜索', 1164, 128, 15, C.dim); return; }
  hot.items.slice(0, 10).forEach((item, i) => {
    const r = HOT_BOX[i];
    cv.roundRect(r.x, r.y, r.w, r.h, 13, '#14161c');
    iconFlame(cv, r.x + 16, r.y + 17, i < 3 ? C.pink : C.faint, '#14161c');
    T(cv, fit(cv, item.show || item.keyword, 15, r.w - 54), r.x + 36, r.y + 21, 15, C.text);
  });
}

/* ---------- 我的 ---------- */
function drawMine(cv, st, now) {
  const L = st.login || {};
  if (L.user) {
    cv.card(96, 36, 860, 300, 20, [[0, '#191b23'], [1, '#101116']]);
    const cx = 176, cy = 130;
    cv.circle(cx, cy, 44, C.accent);
    cv.circle(cx, cy, 40, '#8b6cf6');
    T(cv, (L.user.uname || 'B').slice(0, 1), cx, cy + 9, 22, C.white, { align: 'center', font: 'bold' });
    T(cv, fit(cv, L.user.uname || '已登录', 22, 460), 236, 116, 22, C.text);
    cv.roundRect(236, 132, 76, 26, 13, '#8b6cf633');
    T(cv, '已登录', 274, 150, 13, C.accent2, { align: 'center' });
    if (L.user.vip) {
      const vw = Wd(cv, L.user.vip, 13) + 24;
      cv.roundRect(320, 132, vw, 26, 13, '#ffb45422');
      T(cv, L.user.vip, 320 + vw / 2, 150, 13, C.amber, { align: 'center' });
    }
    const armed = st.logoutArmedUntil && st.logoutArmedUntil > now;
    cv.roundRect(LOGOUT_BOX.x, LOGOUT_BOX.y, LOGOUT_BOX.w, LOGOUT_BOX.h, LOGOUT_BOX.r, armed ? C.pink : '#262933');
    T(cv, armed ? '确认退出？' : '退出登录', LOGOUT_BOX.x + LOGOUT_BOX.w / 2, LOGOUT_BOX.y + 25, 15, armed ? C.white : C.text, { align: 'center' });
    T(cv, '登录后可获取 720P / 1080P 播放地址', 236, 248, 14, C.dim);
    if (L.status === 'offline' || L.offline) T(cv, '网络不可用，稍后自动重试确认登录', 236, 274, 14, C.amber);
    else if (L.status === 'checking') T(cv, '正在确认登录状态…', 236, 274, 14, C.dim);
    cv.circle(1260, 180, 110, '#8b6cf61a');
    cv.circle(1260, 180, 76, '#8b6cf60f');
    drawTV(cv, 1260, 180, 110, 76, 5, '#b9a7ffcc');
    return;
  }
  if (L.status === 'checking') return drawState(cv, '正在确认登录状态…', '已保存的登录信息正在验证');
  if (L.status === 'offline') return drawState(cv, '登录信息已保存', '网络不可用，稍后自动重试');
  T(cv, '扫码登录', 132, 122, 22, C.text);
  T(cv, '打开哔哩哔哩客户端', 132, 160, 15, C.dim);
  T(cv, '使用「扫一扫」登录', 132, 184, 15, C.dim);
  let status = '', col = C.accent2;
  if (L.status === 'loading' || L.status === 'idle' || !L.status) { status = '正在获取二维码…'; col = C.dim; }
  else if (L.status === 'wait') status = '等待扫码…';
  else if (L.status === 'scan') status = '已扫码，请在手机上确认';
  else if (L.status === 'expired') { status = '二维码已过期，点击二维码刷新'; col = C.amber; }
  else if (L.status === 'error') { status = L.error || '登录失败，点击二维码重试'; col = C.amber; }
  if (status) {
    cv.circle(138, 230, 4, col);
    T(cv, fit(cv, status, 15, 820), 150, 235, 15, col);
  }
  cv.roundRect(QR_BOX.x, QR_BOX.y, QR_BOX.w, QR_BOX.h, 18, '#ffffff');
  const m = L.matrix;
  if (m) {
    const total = m.size + 8, px = Math.floor((QR_BOX.w - 28) / total), size = px * total;
    const ox = QR_BOX.x + Math.floor((QR_BOX.w - size) / 2), oy = QR_BOX.y + Math.floor((QR_BOX.h - size) / 2);
    for (let y = 0; y < m.size; y++) {
      for (let x = 0; x < m.size; x++) if (m.get(x, y)) cv.fillRect(ox + (x + 4) * px, oy + (y + 4) * px, px, px, '#0b0b10');
    }
  } else {
    T(cv, '…', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h / 2 + 10, 22, '#9aa3b5', { align: 'center' });
  }
  T(cv, L.status === 'scan' ? '请在手机上确认登录' : '二维码 3 分钟内有效', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h + 26, 13, C.dim, { align: 'center' });
}

/* ---------- 弹幕 ---------- */
const DM_LAYOUT = new WeakMap();
// 顶部固定 3 行、滚动 8 行（从顶部固定行下方开始）、底部固定 2 行，互不重叠。
const DM = { size: 18, top: 3, scroll: 8, bottom: 2, laneGap: 26, speed: 110 };

function dmEstWidth(text, size) {
  let w = 0;
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) w += size;
    else if (ch === ' ') w += size * 0.32;
    else w += size * 0.58;
  }
  return w;
}

function dmLayout(items, videoW) {
  if (!items || !items.length) return [];
  if (DM_LAYOUT.has(items)) return DM_LAYOUT.get(items);
  const topFree = [], scrollFree = [], bottomFree = [];
  for (let i = 0; i < DM.top; i++) topFree.push(0);
  for (let i = 0; i < DM.scroll; i++) scrollFree.push(0);
  for (let i = 0; i < DM.bottom; i++) bottomFree.push(0);
  const out = [];
  const list = items.slice().sort((a, b) => a.time - b.time);
  for (const c of list) {
    if (!c || !c.text) continue;
    const t = Number(c.time) || 0, mode = Number(c.mode) || 1;
    let lane = -1, dur = 0, band = '';
    if (mode === 1) {
      for (let i = 0; i < scrollFree.length; i++) if (scrollFree[i] <= t) { lane = i; break; }
      if (lane < 0) continue;
      dur = (videoW + dmEstWidth(c.text, DM.size)) / DM.speed + 0.15;
      scrollFree[lane] = t + dur + 0.3;
      band = 'scroll';
    } else if (mode === 3) {
      for (let i = 0; i < topFree.length; i++) if (topFree[i] <= t) { lane = i; break; }
      if (lane < 0) continue;
      dur = 4.5;
      topFree[lane] = t + dur + 0.25;
      band = 'top';
    } else if (mode === 2) {
      for (let i = 0; i < bottomFree.length; i++) if (bottomFree[i] <= t) { lane = i; break; }
      if (lane < 0) continue;
      dur = 4.5;
      bottomFree[lane] = t + dur + 0.25;
      band = 'bottom';
    } else continue;
    out.push({ time: t, mode: mode, text: c.text, color: c.color, dur: dur, band: band, lane: lane });
  }
  DM_LAYOUT.set(items, out);
  return out;
}

function dmColor(n) {
  const v = Number(n) || 16777215;
  let h = (v & 0xffffff).toString(16);
  while (h.length < 6) h = '0' + h;
  return '#' + h;
}

function playPosition(pb, now) {
  if (!pb) return 0;
  let p = Number(pb.position) || 0;
  if (pb.phase === 'playing' && pb.positionAt) p += Math.max(0, now - pb.positionAt) / 1000;
  if (Number(pb.duration) > 0) p = Math.min(p, Number(pb.duration));
  return Math.max(0, p);
}

function dmOutlined(cv, text, x, y, size, color) {
  for (const [dx, dy] of [[-1.1, 0], [1.1, 0], [0, -1.1], [0, 1.1], [-0.9, -0.9], [0.9, -0.9], [-0.9, 0.9], [0.9, 0.9]]) {
    T(cv, text, x + dx, y + dy, size, '#05060acc');
  }
  T(cv, text, x, y, size, color);
}

function drawDanmaku(cv, st, pb, now) {
  if (!pb || st.danmakuOn === false) return;
  if (pb.phase !== 'playing' && pb.phase !== 'paused' && pb.phase !== 'ended') return;
  const dm = st.danmaku;
  if (!dm || !dm.items || !dm.items.length) return;
  const pos = playPosition(pb, now);
  const items = dmLayout(dm.items, PBOX.w);
  const vx = PBOX.x, vy = PBOX.y, vw = PBOX.w, vh = PBOX.h;
  let drawn = 0;
  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    let x, y, w = 0;
    if (c.mode === 1) {
      const local = pos - c.time;
      if (local < 0 || local > c.dur) continue;
      w = Wd(cv, c.text, DM.size);
      const progress = local / c.dur;
      x = vx + vw - progress * (vw + w);
      y = vy + 24 + (DM.top + c.lane) * DM.laneGap;
    } else {
      const local = pos - c.time;
      if (local < 0 || local > c.dur) continue;
      w = Wd(cv, c.text, DM.size);
      x = vx + (vw - w) / 2;
      y = c.mode === 3 ? vy + 24 + c.lane * DM.laneGap : vy + vh - 12 - c.lane * DM.laneGap;
    }
    dmOutlined(cv, c.text, x, y, DM.size, dmColor(c.color));
    if (++drawn >= 60) break;
  }
}

/* ---------- 详情/播放页 ---------- */
function playbackFor(st) {
  const d = st.detail; if (!d) return null;
  const v = d.video || d.full || {};
  return st.playback && st.playback.bvid === v.bvid ? st.playback : null;
}

function primaryLabel(pb) {
  if (!pb) return '播放';
  if (pb.phase === 'preparing') return '准备中';
  if (pb.phase === 'starting' || pb.phase === 'playing') return '暂停';
  if (pb.phase === 'paused') return '继续';
  if (pb.phase === 'ended') return '重播';
  return '重试';
}

function drawRelated(cv, st, vid) {
  T(cv, '接下来播放', RIX, 24, 16, C.text);
  T(cv, '相关推荐', RIX + RIW, 24, 12, C.faint, { align: 'right' });
  const rel = st.related && st.related.bvid === vid ? st.related : null;
  const items = rel && rel.items ? rel.items.slice(0, 4) : [];
  if (!items.length) {
    T(cv, rel && rel.loading ? '正在加载推荐…' : (rel && rel.error ? '推荐加载失败' : '暂无推荐'), RIX, 64, 14, C.dim);
    return;
  }
  items.forEach((v, i) => {
    const r = REC_BOX[i];
    drawCoverImage(cv, st, v, r.x, r.y, r.coverW, r.coverH, 10, i);
    if (v.duration) {
      const du = fmtDuration(v.duration), dw = Wd(cv, du, 11) + 12;
      cv.roundRect(r.x + r.coverW - 5 - dw, r.y + r.coverH - 24, dw, 18, 8, '#000000a8');
      T(cv, du, r.x + r.coverW - 11, r.y + r.coverH - 11, 11, C.white, { align: 'right' });
    }
    const tx = r.x + r.coverW + 12, tw = r.w - r.coverW - 12;
    const lines = wrap(cv, v.title || '（无标题）', 14, tw, 2);
    lines.forEach((line, j) => T(cv, line, tx, r.y + 18 + j * 20, 14, C.text));
    T(cv, fit(cv, 'UP ' + (v.owner || '未知 UP 主'), 12, tw), tx, r.y + 64, 12, C.dim);
  });
}

function drawDetail(cv, st, now) {
  const d = st.detail, v = d.video || {}, full = d.full;
  const pb = playbackFor(st);
  const px = PBOX.x, py = PBOX.y, pw = PBOX.w, ph = PBOX.h;

  const showVideo = pb && typeof cv.video === 'function' &&
    (pb.phase === 'playing' || pb.phase === 'paused' || pb.phase === 'ended');
  cv.card(px, py, pw, ph, 16, [[0, '#181b23'], [1, '#0c0d12']]);
  if (!showVideo) {
    const cov = coverOf(st, v);
    if (cov && typeof cv.image === 'function') cv.image(cov.id, px, py, pw, ph, 16);
    else {
      cv.card(px, py, pw, ph, 16, [[0, '#2a2142'], [0.55, '#181a26'], [1, '#0c0d12']]);
      drawTV(cv, px + pw - 82, py + 76, 60, 44, 4, '#ffffff18');
    }
  }

  if (showVideo) cv.video(1, px, py, pw, ph, 16);
  else cv.roundRect(px, py, pw, ph, 16, '#05060a66');

  if (pb) drawDanmaku(cv, st, pb, now);

  // 弹幕只在视频区域内可见：把视频四周的内容底色补回来（左栏、上下 8px、右侧信息区）。
  cv.fillRect(0, 0, px, H, C.bg);
  cv.fillRect(px, 0, pw, py, C.bg);
  cv.fillRect(px, py + ph, pw, H - py - ph, C.bg);
  cv.fillRect(px + pw, 0, W - px - pw, H, C.bg);
  drawRail(cv, st);   // 左侧图标栏被遮住后补画

  if (!pb) {
    const cx = px + pw / 2, cy = py + ph / 2 - 18;
    cv.circle(cx, cy, 38, '#00000080');
    cv.fill([[cx - 10, cy - 16], [cx - 10, cy + 16], [cx + 18, cy]], C.white);
    T(cv, '点击播放', cx, cy + 74, 20, C.white, { align: 'center' });
    const gateOn = st.speedGateOn !== false;
    T(cv, gateOn ? '视频仅在停车时播放' : '车速安全限制已关闭', cx, cy + 102, 14, gateOn ? '#d0d3db' : C.amber, { align: 'center' });
  }
  if (pb && (pb.phase === 'preparing' || pb.phase === 'starting')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 18;
    for (let i = 0; i < 3; i++) cv.circle(cx - 18 + i * 18, cy - 12, 4, i === 0 ? C.accent2 : '#ffffff88');
    T(cv, pb.phase === 'preparing' ? '正在准备播放…' : '正在缓冲…', cx, cy + 22, 20, C.white, { align: 'center' });
    if (pb.message) T(cv, fit(cv, pb.message, 14, pw - 70), cx, cy + 48, 14, '#c9cdd6', { align: 'center' });
  }
  if (pb && pb.phase === 'error') {
    T(cv, '播放失败', px + pw / 2, py + ph / 2 - 30, 20, C.amber, { align: 'center' });
    const lines = wrap(cv, pb.message || '未知错误', 14, pw - 80, 2);
    lines.forEach((line, i) => T(cv, line, px + pw / 2, py + ph / 2 + 2 + i * 22, 14, '#c9cdd6', { align: 'center' }));
    T(cv, '停车后可点击重试', px + pw / 2, py + ph / 2 + 66, 13, C.faint, { align: 'center' });
  }
  if (pb && (pb.phase === 'paused' || pb.phase === 'ended')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 10;
    cv.circle(cx, cy, 32, '#00000080');
    cv.fill([[cx - 9, cy - 15], [cx - 9, cy + 15], [cx + 17, cy]], C.white);
    const msg = pb.phase === 'ended' ? '播放结束，点击重播' : (pb.pausedBy === 'motion' ? '行驶中已暂停，停车后可继续' : '已暂停');
    const w = Wd(cv, msg, 16) + 32;
    cv.roundRect(cx - w / 2, cy + 46, w, 30, 15, '#0b0c0fe0');
    T(cv, msg, cx, cy + 66, 16, C.white, { align: 'center' });
  }
  if (pb && (pb.phase === 'playing' || pb.phase === 'starting') && pb.audio && st.audioRouteReady === false) {
    const w = Wd(cv, '音频连接中…', 14) + 24;
    cv.roundRect(px + 12, py + 12, w, 26, 13, '#0b0c0fe0');
    T(cv, '音频连接中…', px + 12 + w / 2, py + 12 + 18, 14, C.amber, { align: 'center' });
  }
  if (pb && pb.phase === 'playing' && pb.audioError) {
    const w = Wd(cv, '音频输出失败，仅播放画面', 14) + 24;
    cv.roundRect(px + 12, py + 12, w, 26, 13, '#0b0c0fe0');
    T(cv, '音频输出失败，仅播放画面', px + 12 + w / 2, py + 12 + 18, 14, C.amber, { align: 'center' });
  }

  /* 右侧：简介与播放控制 */
  const title = full ? full.title : (v.title || '');
  const tl = wrap(cv, title || '（无标题）', 20, IW, 2);
  tl.forEach((line, i) => T(cv, line, IX, 30 + i * 26, 20, C.text));
  const src = full || v;
  const mb = 30 + tl.length * 26;
  T(cv, fit(cv, 'UP ' + (src.owner || '未知 UP 主') + ' · ' + fmtDuration(src.duration), 13, IW), IX, mb + 16, 13, C.dim);
  T(cv, fit(cv, '播放 ' + compact(src.views) + ' · 弹幕 ' + compact(src.danmaku) + ' · 点赞 ' + compact(src.like), 13, IW), IX, mb + 38, 13, C.dim);
  const divY = mb + 52;
  const ty = 256;   // 进度条的固定 y；去掉顶栏后下移，简介可显示 5 行
  cv.line(IX, divY, IX + IW, divY, 1, '#24262e');
  if (d.loading && !full) T(cv, '正在加载视频简介…', IX, divY + 24, 14, C.dim);
  else if (d.error) T(cv, '简介加载失败：' + fit(cv, d.error, 13, IW - 100), IX, divY + 24, 14, C.amber);
  else {
    const desc = (full && full.desc) || '';
    // 标题占两行时压缩简介行数，保证最后一行不压到固定位置的进度条。
    const descMax = Math.max(1, Math.floor((ty - 10 - (divY + 24)) / 20) + 1);
    const dl = wrap(cv, desc || '暂无简介', 14, IW, Math.min(5, descMax));
    dl.forEach((line, i) => T(cv, line, IX, divY + 24 + i * 20, 14, desc ? C.dim : C.faint));
  }

  /* 进度条与时间 */
  const total = pb ? (pb.duration || (full && full.duration) || v.duration || 0) : ((full && full.duration) || v.duration || 0);
  const pos = pb ? playPosition(pb, now) : 0;
  cv.roundRect(IX, ty - 3, IW, 6, 3, '#343846');
  const frac = total > 0 ? Math.max(0, Math.min(1, pos / total)) : 0;
  if (frac > 0.005) cv.roundRect(IX, ty - 3, Math.max(6, IW * frac), 6, 3, C.accent);
  T(cv, fmtDuration(pos) + ' / ' + fmtDuration(total), IX, ty + 20, 13, C.text, { font: 'bold' });

  /* 播放控制按钮（简介下方） */
  const primary = primaryLabel(pb);
  const playingNow = pb && (pb.phase === 'playing' || pb.phase === 'starting');
  cv.roundRect(PRIMARY_BOX.x, PRIMARY_BOX.y, PRIMARY_BOX.w, PRIMARY_BOX.h, PRIMARY_BOX.r, playingNow ? '#2b2e38' : C.pink);
  T(cv, primary, PRIMARY_BOX.x + PRIMARY_BOX.w / 2, PRIMARY_BOX.y + 25, 15, C.white, { align: 'center' });
  const canSeek = pb && (pb.phase === 'playing' || pb.phase === 'starting');
  const seekCol = canSeek ? C.text : C.faint;
  cv.roundRect(SEEK_M15_BOX.x, SEEK_M15_BOX.y, SEEK_M15_BOX.w, SEEK_M15_BOX.h, SEEK_M15_BOX.r, '#1c1f27');
  T(cv, '-15', SEEK_M15_BOX.x + SEEK_M15_BOX.w / 2, SEEK_M15_BOX.y + 25, 13, seekCol, { align: 'center' });
  cv.roundRect(SEEK_P15_BOX.x, SEEK_P15_BOX.y, SEEK_P15_BOX.w, SEEK_P15_BOX.h, SEEK_P15_BOX.r, '#1c1f27');
  T(cv, '+15', SEEK_P15_BOX.x + SEEK_P15_BOX.w / 2, SEEK_P15_BOX.y + 25, 13, seekCol, { align: 'center' });
  const dmOn = st.danmakuOn !== false;
  cv.roundRect(DANMAKU_BOX.x, DANMAKU_BOX.y, DANMAKU_BOX.w, DANMAKU_BOX.h, DANMAKU_BOX.r, dmOn ? '#3b2b63' : '#1c1f27');
  T(cv, dmOn ? '弹幕 开' : '弹幕 关', DANMAKU_BOX.x + DANMAKU_BOX.w / 2, DANMAKU_BOX.y + 25, 13, dmOn ? C.accent2 : C.dim, { align: 'center' });

  let statusText = '', statusCol = C.faint;
  if (pb) {
    if (pb.phase === 'paused') { statusText = pb.pausedBy === 'motion' ? '行驶中已暂停，停车后可继续' : '已暂停，点击播放继续'; statusCol = C.amber; }
    else if (pb.phase === 'playing') { statusText = '点击视频可暂停 / 继续'; statusCol = C.dim; }
    else if (pb.phase === 'error') { statusText = '播放出错，点击重试'; statusCol = C.amber; }
    else if (pb.phase === 'ended') { statusText = '播放结束，点击重播'; statusCol = C.dim; }
    else if (pb.phase === 'starting' || pb.phase === 'preparing') { statusText = pb.message || '正在准备…'; statusCol = C.dim; }
  } else {
    statusText = '选择左侧播放按钮开始';
  }
  if (statusText) T(cv, fit(cv, statusText, 13, IW), IX, 380, 13, statusCol);

  /* 最右侧：后续推荐 */
  cv.line(RIX - 8, 8, RIX - 8, H - 8, 1, '#1b1d24');
  drawRelated(cv, st, v.bvid);
}

/* ---------- 总绘制 ---------- */
function draw(cv, st, now) {
  cv.clear(C.bg);
  cv.gradientRect(0, 0, W, H, [[0, '#101116'], [0.55, '#0b0c10'], [1, '#08090c']]);
  drawRail(cv, st);
  if (st.detail) drawDetail(cv, st, now);
  else if (st.tab === 'search') {
    if (st.searchView === 'results') drawList(cv, st, st.lists.search, '搜索');
    else drawSearchHome(cv, st);
  } else if (st.tab === 'mine') drawMine(cv, st, now);
  else if (st.tab === 'ranking') drawList(cv, st, st.lists.ranking, '排行');
  else drawList(cv, st, st.lists.popular, '热门');
  if (st.notice && st.notice.until > now) drawNotice(cv, st.notice.text);
}

/* ---------- 当前页面需要的封面（顺序对应 201 起的图像槽） ---------- */
function visibleCovers(st) {
  if (!st) return [];
  if (st.detail) {
    const d = st.detail, v = (d.video && d.video.bvid ? d.video : d.full) || {};
    const out = [];
    if (v.bvid && v.pic) out.push({ bvid: v.bvid, pic: v.pic });
    const rel = st.related && st.related.bvid === v.bvid ? st.related : null;
    if (rel && rel.items) rel.items.slice(0, 4).forEach((x) => { if (x && x.bvid && x.pic) out.push({ bvid: x.bvid, pic: x.pic }); });
    return out;
  }
  if (st.tab === 'mine') return [];
  let list = null;
  if (st.tab === 'popular') list = st.lists.popular;
  else if (st.tab === 'ranking') list = st.lists.ranking;
  else if (st.tab === 'search' && st.searchView === 'results') list = st.lists.search;
  if (!list || !list.items) return [];
  const page = list.page || 0;
  return list.items.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE).filter((v) => v && v.bvid && v.pic)
    .map((v) => ({ bvid: v.bvid, pic: v.pic }));
}

/* ---------- 可点击区域 ---------- */
function listHits(list, key) {
  const out = [];
  if (!list || !list.items || !list.items.length) {
    if (list && list.error) out.push({ key: 'retry-' + key, x: 500, y: 120, w: 600, h: 140, r: 20, act: 'refresh' });
    return out;
  }
  const page = list.page || 0, slice = list.items.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);
  slice.forEach((item, i) => {
    const b = CARD_BOX[i];
    out.push({ key: i === 0 ? 'hero-' + key : 'row-' + key + '-' + (i - 1), x: b.x, y: b.y, w: b.w, h: b.h, r: 10, act: 'open', index: page * PAGE_SIZE + i });
  });
  const info = pageInfo({ tab: key === 'search' ? 'search' : key, lists: { popular: key === 'popular' ? list : null, ranking: key === 'ranking' ? list : null, search: key === 'search' ? list : null }, searchView: 'results' });
  if (info && info.pages > 1) {
    out.push({ key: 'page-prev', x: PAGE_ARROW_L.x, y: PAGE_ARROW_L.y, w: PAGE_ARROW_L.w, h: PAGE_ARROW_L.h, r: 13, act: 'page', delta: -1 });
    out.push({ key: 'page-next', x: PAGE_ARROW_R.x, y: PAGE_ARROW_R.y, w: PAGE_ARROW_R.w, h: PAGE_ARROW_R.h, r: 13, act: 'page', delta: 1 });
  }
  if (key === 'search') {
    out.push({ key: 'search-edit', x: SEARCH_EDIT_BOX.x, y: SEARCH_EDIT_BOX.y, w: SEARCH_EDIT_BOX.w, h: SEARCH_EDIT_BOX.h, r: 16, act: 'search-edit' });
  }
  return out;
}

function searchHits(st) {
  const out = [];
  if (st.searchInput) {
    out.push({ key: 'search-bar-clear', x: SEARCH_BAR.x + SEARCH_BAR.w - 42, y: SEARCH_BAR.y + 6, w: 32, h: 32, r: 16, act: 'search-clear' });
  }
  KEYBOARD.forEach((k) => {
    out.push({ key: 'search-key-' + k.ch, x: k.x, y: k.y, w: k.w, h: k.h, r: k.r, act: 'search-key', ch: k.ch });
  });
  SEARCH_ACTION_BOX.forEach((a) => {
    out.push({ key: a.id, x: a.x, y: a.y, w: a.w, h: a.h, r: a.r, act: a.act });
  });
  out.push({ key: 'search-submit', x: SEARCH_SUBMIT_BOX.x, y: SEARCH_SUBMIT_BOX.y, w: SEARCH_SUBMIT_BOX.w, h: SEARCH_SUBMIT_BOX.h, r: SEARCH_SUBMIT_BOX.r, act: 'search-submit' });
  searchMiddle(st).forEach((row, i) => {
    const r = SEARCH_MIDDLE_BOX[i];
    out.push({ key: 'search-middle-' + i, x: r.x, y: r.y, w: r.w, h: r.h, r: 13, act: 'search', keyword: row.text, history: row.history });
  });
  if (!String(st.searchInput || '').trim() && (st.searchHistory || []).length) {
    out.push({ key: 'search-history-clear', x: SEARCH_HISTORY_CLEAR.x, y: SEARCH_HISTORY_CLEAR.y, w: SEARCH_HISTORY_CLEAR.w, h: SEARCH_HISTORY_CLEAR.h, r: 13, act: 'search-history-clear' });
  }
  const hot = st.hot || {};
  if (hot.items && hot.items.length) {
    hot.items.slice(0, 10).forEach((item, i) => {
      const r = HOT_BOX[i];
      out.push({ key: 'hot-' + i, x: r.x, y: r.y, w: r.w, h: r.h, r: 13, act: 'search', keyword: item.keyword });
    });
  }
  return out;
}

function hits(st, now) {
  const out = [];
  TABS.forEach((t, i) => {
    if (st.tab !== t.id || st.detail) {
      const r = RAIL_BOX[i];
      out.push({ key: 'tab-' + t.id, x: r.x, y: r.y, w: r.w, h: r.h, r: 16, act: 'tab', tab: t.id });
    }
  });
  out.push({ key: 'refresh-btn', x: RAIL_REFRESH.x, y: RAIL_REFRESH.y, w: RAIL_REFRESH.w, h: RAIL_REFRESH.h, r: 14, act: 'refresh' });
  out.push({ key: 'settings-btn', x: RAIL_SETTINGS.x, y: RAIL_SETTINGS.y, w: RAIL_SETTINGS.w, h: RAIL_SETTINGS.h, r: 16, act: 'settings' });
  if (canBack(st)) out.push({ key: st.detail ? 'back-detail' : 'back-nav', x: RAIL_BACK.x, y: RAIL_BACK.y, w: RAIL_BACK.w, h: RAIL_BACK.h, r: 14, act: 'back' });
  if (st.detail) {
    const pb = playbackFor(st);
    out.push({ key: 'primary', x: PRIMARY_BOX.x, y: PRIMARY_BOX.y, w: PRIMARY_BOX.w, h: PRIMARY_BOX.h, r: 19, act: 'primary' });
    if (pb && (pb.phase === 'playing' || pb.phase === 'starting')) {
      out.push({ key: 'seek-15', x: SEEK_M15_BOX.x, y: SEEK_M15_BOX.y, w: SEEK_M15_BOX.w, h: SEEK_M15_BOX.h, r: 19, act: 'seek', delta: -15 });
      out.push({ key: 'seek+15', x: SEEK_P15_BOX.x, y: SEEK_P15_BOX.y, w: SEEK_P15_BOX.w, h: SEEK_P15_BOX.h, r: 19, act: 'seek', delta: 15 });
    }
    out.push({ key: 'danmaku-toggle', x: DANMAKU_BOX.x, y: DANMAKU_BOX.y, w: DANMAKU_BOX.w, h: DANMAKU_BOX.h, r: 19, act: 'danmaku' });
    const d = st.detail, v = d.video || d.full || {};
    const rel = st.related && st.related.bvid === v.bvid ? st.related : null;
    const items = rel && rel.items ? rel.items.slice(0, 4) : [];
    items.forEach((x, i) => {
      const r = REC_BOX[i];
      out.push({ key: 'rec-' + i, x: r.x, y: r.y, w: r.w, h: r.h, r: 10, act: 'open-related', bvid: x.bvid });
    });
    out.push({ key: 'play-box', x: PBOX.x, y: PBOX.y, w: PBOX.w, h: PBOX.h, r: 16, act: 'primary' });
    return out;
  }
  if (st.tab === 'popular' || st.tab === 'ranking') return out.concat(listHits(st.lists[st.tab], st.tab));
  if (st.tab === 'search') {
    if (st.searchView === 'results') return out.concat(listHits(st.lists.search, 'search'));
    return out.concat(searchHits(st));
  }
  if (st.tab === 'mine') {
    const L = st.login || {};
    if (L.user) out.push({ key: 'logout', x: LOGOUT_BOX.x, y: LOGOUT_BOX.y, w: LOGOUT_BOX.w, h: LOGOUT_BOX.h, r: 19, act: 'logout' });
    else if (L.status !== 'checking' && L.status !== 'offline') out.push({ key: 'qr', x: QR_BOX.x, y: QR_BOX.y, w: QR_BOX.w, h: QR_BOX.h, r: 18, act: 'refresh' });
  }
  return out;
}

module.exports = {
  W: W, H: H, C: C, TABS: TABS, PAGE_SIZE: PAGE_SIZE, RAIL: RAIL, RAIL_BOX: RAIL_BOX, RAIL_SETTINGS: RAIL_SETTINGS, RAIL_REFRESH: RAIL_REFRESH, RAIL_BACK: RAIL_BACK,
  CONTENT: CONTENT, CENTER: CENTER, CARD: CARD, CARD_BOX: CARD_BOX, HOT_BOX: HOT_BOX, QR_BOX: QR_BOX,
  SEARCH_BAR: SEARCH_BAR, SEARCH_EDIT_BOX: SEARCH_EDIT_BOX, KEYBOARD: KEYBOARD, SEARCH_ACTION_BOX: SEARCH_ACTION_BOX,
  SEARCH_SUBMIT_BOX: SEARCH_SUBMIT_BOX, SEARCH_MIDDLE_BOX: SEARCH_MIDDLE_BOX, SEARCH_HISTORY_CLEAR: SEARCH_HISTORY_CLEAR,
  PBOX: PBOX, IX: IX, IW: IW, RIX: RIX, RIW: RIW, PRIMARY_BOX: PRIMARY_BOX, SEEK_M15_BOX: SEEK_M15_BOX, SEEK_P15_BOX: SEEK_P15_BOX,
  DANMAKU_BOX: DANMAKU_BOX, REC_BOX: REC_BOX, LOGOUT_BOX: LOGOUT_BOX, PAGE_ARROW_L: PAGE_ARROW_L, PAGE_ARROW_R: PAGE_ARROW_R,
  playbackFor: playbackFor, primaryLabel: primaryLabel, visibleCovers: visibleCovers, playPosition: playPosition,
  draw: draw, hits: hits, drawTV: drawTV, fit: fit, wrap: wrap, clean: clean,
  compact: compact, fmtDuration: fmtDuration, fmtDate: fmtDate, pad2: pad2, TAB: TABS,
  _internal: { dmLayout: dmLayout, dmEstWidth: dmEstWidth }
};
