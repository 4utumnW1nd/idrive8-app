'use strict';
/**
 * 哔哩哔哩应用的界面绘制（0.3，参考 blbl 的大屏风格重做）。
 *
 * 视觉结构：深炭灰底 + 左侧竖排图标导航 + 顶部居中标签（选中白字 + 紫色下划线）+
 * 圆角封面卡片网格（封面左下角播放量/弹幕，右下角时长，两行标题，UP 主与日期）。
 * 封面来自 B 站真实图片（cover.js 下载并解码）；拿不到时按视频画渐变占位封面。
 * 只使用 Recorder 与 Canvas 共有的绘图接口，因此同一份 draw() 既能在车机上由
 * mgu-render 绘制，也能在电脑上重放成 PNG 预览。
 */
const W = 1600, H = 520;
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
const RAIL = { x: 0, y: 0, w: 96, h: H };
const RAIL_BOX = TABS.map((t, i) => ({ x: 12, y: 112 + i * 84, w: 72, h: 72 }));
const TAB_BOX = TABS.map((t, i) => ({ x: 623 + i * 118, y: 20, w: 96, h: 44, r: 22 }));
const CARD = { x: 128, y: 120, w: 272, h: 153, gap: 20, titleY: 304, metaY: 362 };
const CARD_BOX = [0, 1, 2, 3, 4].map((i) => ({
  x: CARD.x + i * (CARD.w + CARD.gap), y: CARD.y, w: CARD.w, h: 258, r: 14
}));
const HERO = CARD_BOX[0];
const ROW_BOX = CARD_BOX.slice(1);
const HOT_BOX = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({
  x: 128 + (i < 5 ? 0 : 732), y: 146 + (i % 5) * 66, w: 708, h: 56
}));
const QR_BOX = { x: 1204, y: 96, w: 304, h: 304 };
const PBOX = { x: 128, y: 56, w: 736, h: 414 };
const IX = 900, IW = 668;
const LOGOUT_BOX = { x: 284, y: 296, w: 180, h: 46 };
const BACK_BOX = { x: 900, y: 56, w: 130, h: 42 };
const PRIMARY_BOX = { x: 1392, y: 56, w: 176, h: 42 };
const CENTER = 848;   // 内容区水平中心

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
// B 站标题里混有表情符号、数学粗体字母、零宽连接符等。字库里没有的字符直接丢弃（粗体字母先还原成 ASCII），
// 避免画面上出现满屏的「?」。与 kit/runtime/fonts.js 使用同一套字族判定。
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
  cv.fill([[cx, cy - 13], [cx + 7, cy - 2], [cx + 8, cy + 5], [cx + 4, cy + 11], [cx - 3, cy + 12],
    [cx - 9, cy + 7], [cx - 8, cy - 1], [cx - 4, cy - 6], [cx - 1, cy - 8]], col);
  if (hole) cv.fill([[cx, cy - 1], [cx + 3, cy + 5], [cx + 1, cy + 9], [cx - 3, cy + 8], [cx - 4, cy + 4]], hole);
}
function iconBars(cv, cx, cy, col) {
  cv.roundRect(cx - 11, cy + 2, 6, 10, 3, col);
  cv.roundRect(cx - 3, cy - 5, 6, 17, 3, col);
  cv.roundRect(cx + 5, cy - 11, 6, 23, 3, col);
}
function iconSearch(cv, cx, cy, col) {
  cv.arc(cx - 2, cy - 2, 7.5, 10.2, 0, 360, col);
  cv.line(cx + 5, cy + 5, cx + 12, cy + 12, 3.4, col);
}
function iconUser(cv, cx, cy, col) {
  cv.circle(cx, cy - 6, 6.5, col);
  cv.roundRect(cx - 12, cy + 3, 24, 12, 9, col);
}

/* ---------- 共用图形 ---------- */
function drawTV(cv, cx, cy, w, h, lw, col) {
  const top = cy - h / 2;
  cv.line(cx - w * 0.16, top - h * 0.24, cx, top, lw, col);
  cv.line(cx + w * 0.16, top - h * 0.24, cx, top, lw, col);
  cv.strokeRoundRect(cx - w / 2, top, w, h, Math.max(5, w * 0.14), lw, col);
  cv.roundRect(cx - w * 0.22, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
  cv.roundRect(cx + w * 0.1, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
}

/* ---------- 占位封面（没有真实封面时） ---------- */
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
  drawTV(cv, x + w * 0.82, y + h * 0.44, 68, 48, 5, '#ffffffcc');
  T(cv, pad2((index || 0) + 1), x + 18, y + 46, 34, '#ffffffd9', { font: 'bold' });
}

/* ---------- 顶部标签与页码 ---------- */
function pageInfo(st) {
  let list = null;
  if (st.tab === 'popular') list = st.lists.popular;
  else if (st.tab === 'ranking') list = st.lists.ranking;
  else if (st.tab === 'search' && st.searchView === 'results') list = st.lists.search;
  if (!list || !list.items || !list.items.length) return null;
  const pages = Math.max(1, Math.ceil(list.items.length / 5));
  return { page: Math.min(list.page || 0, pages - 1), pages: pages };
}

function drawTabs(cv, st) {
  TABS.forEach((t, i) => {
    const r = TAB_BOX[i], on = st.tab === t.id;
    T(cv, t.label, r.x + r.w / 2, r.y + 31, 23, on ? C.text : C.dim, { align: 'center' });
    if (on) cv.roundRect(r.x + r.w / 2 - 15, r.y + r.h - 2, 30, 4, 2, C.accent);
  });
  const info = pageInfo(st);
  if (info) T(cv, '第 ' + (info.page + 1) + ' / ' + info.pages + ' 组', W - 32, 46, 16, C.faint, { align: 'right' });
  if (st.tab === 'search' && st.searchView === 'results' && st.lists.search.keyword) {
    T(cv, fit(cv, '搜索「' + st.lists.search.keyword + '」', 16, 380), 128, 46, 16, C.dim);
  }
}

/* ---------- 左侧导航栏 ---------- */
function drawRail(cv, st) {
  cv.fillRect(RAIL.x, RAIL.y, RAIL.w, RAIL.h, C.rail);
  cv.line(RAIL.w - 0.5, 0, RAIL.w - 0.5, H, 1, '#1b1c22');
  cv.card(26, 24, 44, 44, 14, [[0, '#ff8ab0'], [1, '#f25d92']]);
  drawTV(cv, 48, 48, 24, 17, 3.2, C.white);
  TABS.forEach((t, i) => {
    const r = RAIL_BOX[i], on = st.tab === t.id;
    if (on) cv.roundRect(r.x, r.y, r.w, r.h, 18, C.railActive);
    const col = on ? '#d6c8ff' : '#8a8f9c', cy = r.y + 27;
    if (t.id === 'popular') iconFlame(cv, r.x + r.w / 2, cy, col, on ? C.railActive : C.rail);
    else if (t.id === 'ranking') iconBars(cv, r.x + r.w / 2, cy, col);
    else if (t.id === 'search') iconSearch(cv, r.x + r.w / 2, cy, col);
    else iconUser(cv, r.x + r.w / 2, cy, col);
    T(cv, t.label, r.x + r.w / 2, r.y + 58, 16, col, { align: 'center' });
  });
}

/* ---------- 状态 ---------- */
function drawState(cv, title, sub) {
  cv.circle(CENTER, 240, 44, '#15171d');
  cv.roundRect(CENTER - 22, 236, 10, 10, 3, C.accent);
  cv.roundRect(CENTER - 5, 230, 10, 16, 3, C.accent);
  cv.roundRect(CENTER + 12, 224, 10, 22, 3, C.accent);
  T(cv, title, CENTER, 316, 28, C.text, { align: 'center' });
  if (sub) T(cv, fit(cv, sub, 18, 1100), CENTER, 348, 18, C.dim, { align: 'center' });
}
function drawError(cv, msg, title) {
  cv.circle(CENTER, 232, 42, '#1d1a16');
  T(cv, '!', CENTER, 246, 34, C.amber, { font: 'bold', align: 'center' });
  T(cv, title || '加载失败', CENTER, 310, 28, C.text, { align: 'center' });
  T(cv, fit(cv, msg || '', 18, 1100), CENTER, 342, 18, C.dim, { align: 'center' });
  T(cv, '按底栏「刷新」重试', CENTER, 374, 17, C.faint, { align: 'center' });
}
function drawNotice(cv, text, detail) {
  const w = Math.min(760, Wd(cv, text, 17) + 44);
  const x = W - 32 - w, y = detail ? 104 : 84;
  cv.roundRect(x, y, w, 36, 18, '#2a2340f2');
  T(cv, fit(cv, text, 17, w - 28), x + w / 2, y + 24, 17, C.accent2, { align: 'center' });
}

/* ---------- 封面卡片 ---------- */
function coverOf(st, v) {
  const c = st.covers && st.covers[v && v.bvid];
  return c && c.ready && c.id ? c : null;
}

function drawCoverBadges(cv, v, x, y, w, h) {
  const ph = 26, py = y + h - ph - 10, ty = py + 18;
  const views = compact(v.views);
  const pw = 12 + 10 + 4 + Wd(cv, views, 15) + 10;
  cv.roundRect(x + 10, py, pw, ph, 13, '#000000a6');
  cv.fill([[x + 10 + 13, py + 8], [x + 10 + 13, py + 18], [x + 10 + 21, py + 13]], C.white);
  T(cv, views, x + 10 + 25, ty, 15, C.white);
  let left = pw + 6, durW = 0;
  if (v.duration) {
    const du = fmtDuration(v.duration);
    durW = Wd(cv, du, 15) + 18;
    cv.roundRect(x + w - 10 - durW, py, durW, ph, 13, '#000000a6');
    T(cv, du, x + w - 10 - 9, ty, 15, C.white, { align: 'right' });
  }
  if (v.danmaku) {
    const dm = compact(v.danmaku);
    const dw = 11 + 9 + 4 + Wd(cv, dm, 15) + 10;
    const bx = x + 10 + left;
    if (bx + dw <= x + w - 10 - durW - 6) {
      cv.roundRect(bx, py, dw, ph, 13, '#000000a6');
      cv.strokeRoundRect(bx + 9, py + 8, 12, 10, 3, 1.4, C.white);
      T(cv, dm, bx + 25, ty, 15, C.white);
    }
  }
}

function drawCard(cv, st, v, i, index) {
  const x = CARD_BOX[i].x, y = CARD.y, w = CARD.w, h = CARD.h;
  const cov = coverOf(st, v);
  if (cov && typeof cv.image === 'function') cv.image(cov.id, x, y, w, h, 14);
  else placeholderCover(cv, v, x, y, w, h, 14, index);
  drawCoverBadges(cv, v, x, y, w, h);
  const lines = wrap(cv, v.title || '（无标题）', 22, w, 2);
  lines.forEach((line, j) => T(cv, line, x, CARD.titleY + j * 30, 22, C.text));
  const date = fmtDate(v.pubdate);
  const owner = 'UP ' + (v.owner || '未知 UP 主');
  const maxW = date ? w - Wd(cv, date, 16) - 14 : w;
  T(cv, fit(cv, owner, 16, maxW), x, CARD.metaY, 16, C.dim);
  if (date) T(cv, date, x + w, CARD.metaY, 16, C.faint, { align: 'right' });
}

function drawDots(cv, info) {
  if (!info || info.pages < 2) return;
  const n = Math.min(info.pages, 10);
  const spacing = 16, total = n * spacing;
  const x0 = CENTER - total / 2 + spacing / 2, y = 482;
  for (let i = 0; i < n; i++) {
    if (i === info.page) cv.roundRect(x0 + i * spacing - 9, y - 3, 18, 6, 3, C.accent);
    else cv.circle(x0 + i * spacing, y, 3, '#3a3d47');
  }
}

/* ---------- 列表页 ---------- */
function drawList(cv, st, list, label) {
  list = list || {};
  if ((list.loading || !list.at) && (!list.items || !list.items.length) && !list.error) {
    return drawState(cv, '正在加载…', label === '搜索' ? '正在搜索「' + (list.keyword || '') + '」' : '内容来自 Bilibili');
  }
  if (list.error && (!list.items || !list.items.length)) return drawError(cv, list.error, label === '搜索' ? '搜索失败' : '加载失败');
  const items = list.items || [];
  if (!items.length) return drawState(cv, label === '搜索' ? '没有找到相关视频' : '暂无内容', label === '搜索' ? '换个关键词再试试' : '');
  const page = list.page || 0, start = page * 5, slice = items.slice(start, start + 5);
  if (!slice.length) return drawState(cv, '暂无内容', '');
  slice.forEach((v, i) => drawCard(cv, st, v, i, start + i));
  drawDots(cv, pageInfo(st));
}

/* ---------- 热搜 ---------- */
function drawHot(cv, st) {
  T(cv, '大家都在搜', 128, 118, 28, C.text);
  T(cv, '点击关键词查看视频', 1568, 118, 17, C.dim, { align: 'right' });
  const hot = st.hot || {};
  if (hot.loading && (!hot.items || !hot.items.length)) return drawState(cv, '正在加载…', '获取热搜');
  if (hot.error && (!hot.items || !hot.items.length)) return drawError(cv, hot.error, '热搜加载失败');
  if (!hot.items || !hot.items.length) return drawState(cv, '暂无热搜', '');
  hot.items.slice(0, 10).forEach((item, i) => {
    const r = HOT_BOX[i];
    cv.card(r.x, r.y, r.w, r.h, 16, [[0, '#191b22'], [1, '#121318']]);
    T(cv, pad2(i + 1), r.x + 22, r.y + 35, 21, i < 3 ? C.accent2 : C.faint, { font: 'bold' });
    T(cv, fit(cv, item.show || item.keyword, 22, r.w - 110), r.x + 68, r.y + 35, 22, C.text);
  });
}

/* ---------- 我的 ---------- */
function drawMine(cv, st, now) {
  const L = st.login || {};
  if (L.user) {
    cv.card(128, 112, 760, 344, 24, [[0, '#191b23'], [1, '#101116']]);
    const cx = 206, cy = 206;
    cv.circle(cx, cy, 50, C.accent);
    cv.circle(cx, cy, 46, '#8b6cf6');
    T(cv, (L.user.uname || 'B').slice(0, 1), cx, cy + 12, 30, C.white, { align: 'center', font: 'bold' });
    T(cv, fit(cv, L.user.uname || '已登录', 30, 480), 282, 194, 30, C.text);
    cv.roundRect(282, 210, 88, 30, 15, '#8b6cf633');
    T(cv, '已登录', 326, 231, 16, C.accent2, { align: 'center' });
    if (L.user.vip) {
      cv.roundRect(380, 210, Wd(cv, L.user.vip, 16) + 28, 30, 15, '#ffb45422');
      T(cv, L.user.vip, 380 + (Wd(cv, L.user.vip, 16) + 28) / 2, 231, 16, C.amber, { align: 'center' });
    }
    const armed = st.logoutArmedUntil && st.logoutArmedUntil > now;
    cv.roundRect(LOGOUT_BOX.x, LOGOUT_BOX.y, LOGOUT_BOX.w, LOGOUT_BOX.h, 23, armed ? C.pink : '#262933');
    T(cv, armed ? '确认退出？' : '退出登录', LOGOUT_BOX.x + LOGOUT_BOX.w / 2, LOGOUT_BOX.y + 30, 20, armed ? C.white : C.text, { align: 'center' });
    T(cv, '登录后可获取 720P / 1080P 播放地址', 282, 402, 18, C.dim);
    if (L.status === 'offline' || L.offline) T(cv, '网络不可用，稍后自动重试确认登录', 282, 430, 17, C.amber);
    else if (L.status === 'checking') T(cv, '正在确认登录状态…', 282, 430, 17, C.dim);

    cv.circle(1240, 270, 132, '#8b6cf61a');
    cv.circle(1240, 270, 92, '#8b6cf60f');
    drawTV(cv, 1240, 270, 132, 92, 6, '#b9a7ffcc');
    return;
  }
  // 有已保存的 Cookie、但资料尚未确认（例如刚启动或网络暂时不可用）：不要退回扫码页。
  if (L.status === 'checking') return drawState(cv, '正在确认登录状态…', '已保存的登录信息正在验证');
  if (L.status === 'offline') return drawState(cv, '登录信息已保存', '网络不可用，稍后自动重试');
  T(cv, '扫码登录', 128, 196, 30, C.text);
  T(cv, '打开哔哩哔哩客户端', 128, 248, 21, C.dim);
  T(cv, '使用「扫一扫」登录', 128, 282, 21, C.dim);
  let status = '', col = C.accent2;
  if (L.status === 'loading' || L.status === 'idle' || !L.status) { status = '正在获取二维码…'; col = C.dim; }
  else if (L.status === 'wait') status = '等待扫码…';
  else if (L.status === 'scan') status = '已扫码，请在手机上确认';
  else if (L.status === 'expired') { status = '二维码已过期，点击二维码刷新'; col = C.amber; }
  else if (L.status === 'error') { status = L.error || '登录失败，点击二维码重试'; col = C.amber; }
  if (status) {
    cv.circle(136, 340, 5, col);
    T(cv, fit(cv, status, 21, 900), 152, 347, 21, col);
  }

  cv.roundRect(QR_BOX.x, QR_BOX.y, QR_BOX.w, QR_BOX.h, 24, '#ffffff');
  const m = L.matrix;
  if (m) {
    const total = m.size + 8, px = Math.floor((QR_BOX.w - 36) / total), size = px * total;
    const ox = QR_BOX.x + Math.floor((QR_BOX.w - size) / 2), oy = QR_BOX.y + Math.floor((QR_BOX.h - size) / 2);
    for (let y = 0; y < m.size; y++) {
      for (let x = 0; x < m.size; x++) if (m.get(x, y)) cv.fillRect(ox + (x + 4) * px, oy + (y + 4) * px, px, px, '#0b0b10');
    }
  } else {
    T(cv, '…', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h / 2 + 12, 30, '#9aa3b5', { align: 'center' });
  }
  T(cv, L.status === 'scan' ? '请在手机上确认登录' : '二维码 3 分钟内有效', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h + 32, 17, C.dim, { align: 'center' });
}

/* ---------- 视频详情与播放器 ---------- */
function playbackFor(st) {
  const d = st.detail; if (!d) return null;
  const v = d.video || d.full || {};
  return st.playback && st.playback.bvid === v.bvid ? st.playback : null;
}

function drawGlyphPauseOrPlay(cv, cx, cy, playing, bg) {
  if (bg) cv.circle(cx, cy, 18, bg);
  if (playing) {
    cv.roundRect(cx - 7, cy - 8, 5, 16, 2, C.white);
    cv.roundRect(cx + 2, cy - 8, 5, 16, 2, C.white);
  } else {
    cv.fill([[cx - 5, cy - 8], [cx - 5, cy + 8], [cx + 9, cy]], C.white);
  }
}

function textPill(cv, text, cx, y, size, color, bg) {
  const w = Wd(cv, text, size) + 42, h = size + 20;
  cv.roundRect(cx - w / 2, y, w, h, h / 2, bg);
  T(cv, text, cx, y + h / 2 + size * 0.34, size, color, { align: 'center' });
}

function primaryLabel(pb) {
  if (!pb) return '播放';
  if (pb.phase === 'preparing') return '准备中';
  if (pb.phase === 'starting' || pb.phase === 'playing') return '暂停';
  if (pb.phase === 'paused') return '继续';
  if (pb.phase === 'ended') return '重播';
  return '重试';
}

function drawDetail(cv, st) {
  const d = st.detail, v = d.video || {}, full = d.full;
  const pb = playbackFor(st);
  const px = PBOX.x, py = PBOX.y, pw = PBOX.w, ph = PBOX.h;

  const showVideo = pb && typeof cv.video === 'function' &&
    (pb.phase === 'playing' || pb.phase === 'paused' || pb.phase === 'ended');
  cv.card(px, py, pw, ph, 18, [[0, '#181b23'], [1, '#0c0d12']]);
  if (!showVideo) {
    const cov = coverOf(st, v);
    if (cov && typeof cv.image === 'function') cv.image(cov.id, px, py, pw, ph, 18);
    else {
      cv.card(px, py, pw, ph, 18, [[0, '#2a2142'], [0.55, '#181a26'], [1, '#0c0d12']]);
      drawTV(cv, px + pw - 92, py + 84, 70, 50, 4, '#ffffff18');
    }
  }
  if (showVideo) cv.video(1, px, py, pw, ph, 18);
  else {
    cv.roundRect(px, py, pw, ph, 18, '#05060a66');
    if (!pb) {
      const cx = px + pw / 2, cy = py + ph / 2 - 24;
      cv.circle(cx, cy, 42, '#00000080');
      cv.fill([[cx - 11, cy - 18], [cx - 11, cy + 18], [cx + 20, cy]], C.white);
      T(cv, '点击播放', cx, cy + 82, 24, C.white, { align: 'center' });
      const gateOn = st.speedGateOn !== false;
      T(cv, gateOn ? '视频仅在停车时播放' : '车速安全限制已关闭', cx, cy + 114, 18, gateOn ? '#d0d3db' : C.amber, { align: 'center' });
    }
  }

  if (pb && (pb.phase === 'preparing' || pb.phase === 'starting')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 20;
    for (let i = 0; i < 3; i++) cv.circle(cx - 22 + i * 22, cy - 14, 5, i === 0 ? C.accent2 : '#ffffff88');
    T(cv, pb.phase === 'preparing' ? '正在准备播放…' : '正在缓冲…', cx, cy + 26, 23, C.white, { align: 'center' });
    if (pb.message) T(cv, fit(cv, pb.message, 18, pw - 80), cx, cy + 56, 18, '#c9cdd6', { align: 'center' });
  }
  if (pb && pb.phase === 'error') {
    T(cv, '播放失败', px + pw / 2, py + ph / 2 - 34, 28, C.amber, { align: 'center' });
    const lines = wrap(cv, pb.message || '未知错误', 18, pw - 110, 2);
    lines.forEach((line, i) => T(cv, line, px + pw / 2, py + ph / 2 + 2 + i * 26, 18, '#c9cdd6', { align: 'center' }));
    T(cv, '停车后可点击「重试」', px + pw / 2, py + ph / 2 + 74, 17, C.faint, { align: 'center' });
  }
  if (pb && (pb.phase === 'paused' || pb.phase === 'ended')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 16;
    cv.circle(cx, cy, 36, '#00000080');
    cv.fill([[cx - 10, cy - 17], [cx - 10, cy + 17], [cx + 19, cy]], C.white);
    const msg = pb.phase === 'ended' ? '播放结束，点击重播' : (pb.pausedBy === 'motion' ? '行驶中已暂停，停车后可继续' : '已暂停');
    textPill(cv, msg, cx, cy + 52, 20, C.white, '#0b0c0fe0');
  }

  if (pb && (pb.phase === 'playing' || pb.phase === 'paused' || pb.phase === 'starting' || pb.phase === 'ended')) {
    const bx = px + 14, bw = pw - 28, by = py + ph - 60, bh = 46, cy2 = by + bh / 2;
    cv.roundRect(bx, by, bw, bh, 23, '#0b0c0fe0');
    drawGlyphPauseOrPlay(cv, bx + 26, cy2, pb.phase === 'playing' || pb.phase === 'starting', null);
    const total = pb.duration || (full && full.duration) || v.duration || 0;
    T(cv, fmtDuration(pb.position) + ' / ' + fmtDuration(total), bx + 52, cy2 + 6, 16, C.text, { font: 'bold' });
    const tx = bx + 160, tx2 = bx + bw - 122, ty = cy2 - 3;
    cv.roundRect(tx, ty, tx2 - tx, 6, 3, '#343846');
    const frac = total > 0 ? Math.max(0, Math.min(1, (pb.position || 0) / total)) : 0;
    if (frac > 0.005) cv.roundRect(tx, ty, Math.max(6, (tx2 - tx) * frac), 6, 3, C.accent);
    if (pb.phase === 'playing' || pb.phase === 'starting') {
      cv.roundRect(bx + bw - 112, cy2 - 15, 46, 30, 15, '#22242c');
      T(cv, '-15', bx + bw - 89, cy2 + 5, 15, C.text, { align: 'center' });
      cv.roundRect(bx + bw - 58, cy2 - 15, 46, 30, 15, '#22242c');
      T(cv, '+15', bx + bw - 35, cy2 + 5, 15, C.text, { align: 'center' });
    }
  }

  // 音频叠加通道仍在连接/重试时，在视频左上角提示；声音就绪后自动消失。
  if (pb && (pb.phase === 'playing' || pb.phase === 'starting') && pb.audio && st.audioRouteReady === false) {
    const w = Wd(cv, '音频连接中…', 17) + 30;
    cv.roundRect(px + 14, py + 14, w, 30, 15, '#0b0c0fe0');
    T(cv, '音频连接中…', px + 14 + w / 2, py + 14 + 20, 17, C.amber, { align: 'center' });
  }
  if (pb && pb.phase === 'playing' && pb.audioError) {
    const w = Wd(cv, '音频输出失败，仅播放画面', 17) + 30;
    cv.roundRect(px + 14, py + 14, w, 30, 15, '#0b0c0fe0');
    T(cv, '音频输出失败，仅播放画面', px + 14 + w / 2, py + 14 + 20, 17, C.amber, { align: 'center' });
  }

  /* 右侧信息 */
  const playingNow = pb && (pb.phase === 'playing' || pb.phase === 'starting');
  cv.roundRect(PRIMARY_BOX.x, PRIMARY_BOX.y, PRIMARY_BOX.w, PRIMARY_BOX.h, 21, playingNow ? '#252831' : C.pink);
  T(cv, primaryLabel(pb), PRIMARY_BOX.x + PRIMARY_BOX.w / 2, PRIMARY_BOX.y + 28, 21, C.white, { align: 'center' });
  cv.roundRect(BACK_BOX.x, BACK_BOX.y, BACK_BOX.w, BACK_BOX.h, 21, '#1c1e26');
  cv.line(BACK_BOX.x + 26, BACK_BOX.y + 21, BACK_BOX.x + 34, BACK_BOX.y + 14, 2.6, C.text);
  cv.line(BACK_BOX.x + 26, BACK_BOX.y + 21, BACK_BOX.x + 34, BACK_BOX.y + 28, 2.6, C.text);
  T(cv, '返回列表', BACK_BOX.x + 46, BACK_BOX.y + 28, 19, C.text);
  const chip = (full && full.tname) || v.tname || '';
  if (chip) {
    const cx0 = BACK_BOX.x + BACK_BOX.w + 16, maxW = PRIMARY_BOX.x - 16 - cx0;
    const cw = Math.min(maxW, Wd(cv, chip, 16) + 28);
    if (cw > 60) {
      cv.roundRect(cx0, BACK_BOX.y + 4, cw, 34, 17, '#1c1e26');
      T(cv, fit(cv, chip, 16, cw - 20), cx0 + cw / 2, BACK_BOX.y + 27, 16, C.accent2, { align: 'center' });
    }
  }

  const title = full ? full.title : (v.title || '');
  const lines = wrap(cv, title || '（无标题）', 28, IW, 3);
  lines.forEach((line, i) => T(cv, line, IX, 138 + i * 36, 28, C.text));
  const metaBase = 138 + lines.length * 36 + 2;
  const src = full || v;
  T(cv, fit(cv, 'UP ' + (src.owner || '未知 UP 主') + ' · ' + fmtDuration(src.duration), 18, IW - 8), IX, metaBase, 18, C.dim);
  T(cv, fit(cv, '播放 ' + compact(src.views) + ' · 弹幕 ' + compact(src.danmaku) + ' · 点赞 ' + compact(src.like), 17, IW - 8), IX, metaBase + 28, 17, C.dim);
  const divY = metaBase + 44;
  cv.line(IX, divY, IX + IW, divY, 1, '#24262e');
  if (d.loading && !full) {
    T(cv, '正在加载视频简介…', IX, divY + 30, 18, C.dim);
  } else if (d.error) {
    T(cv, '简介加载失败：' + fit(cv, d.error, 17, IW - 130), IX, divY + 30, 18, C.amber);
  } else {
    const desc = (full && full.desc) || '';
    const dl = wrap(cv, desc || '暂无简介', 17, IW, 4);
    dl.forEach((line, i) => T(cv, line, IX, divY + 28 + i * 23, 17, desc ? C.dim : C.faint));
  }
}

/* ---------- 总绘制 ---------- */
function draw(cv, st, now) {
  cv.clear(C.bg);
  cv.gradientRect(0, 0, W, H, [[0, '#101116'], [0.55, '#0b0c10'], [1, '#08090c']]);
  drawRail(cv, st);
  if (st.detail) drawDetail(cv, st);
  else {
    drawTabs(cv, st);
    if (st.tab === 'search') {
      if (st.searchView === 'results') drawList(cv, st, st.lists.search, '搜索');
      else drawHot(cv, st);
    } else if (st.tab === 'mine') drawMine(cv, st, now);
    else if (st.tab === 'ranking') drawList(cv, st, st.lists.ranking, '排行');
    else drawList(cv, st, st.lists.popular, '热门');
  }
  if (st.notice && st.notice.until > now) drawNotice(cv, st.notice.text, !!st.detail);
}

/* ---------- 当前页面需要的封面（顺序对应 201..205 号图像槽） ---------- */
function visibleCovers(st) {
  if (!st) return [];
  if (st.detail) {
    const d = st.detail, v = (d.video && d.video.bvid ? d.video : d.full) || {};
    return v.bvid && v.pic ? [{ bvid: v.bvid, pic: v.pic }] : [];
  }
  if (st.tab === 'mine') return [];
  let list = null;
  if (st.tab === 'popular') list = st.lists.popular;
  else if (st.tab === 'ranking') list = st.lists.ranking;
  else if (st.tab === 'search' && st.searchView === 'results') list = st.lists.search;
  if (!list || !list.items) return [];
  const page = list.page || 0;
  return list.items.slice(page * 5, page * 5 + 5).filter((v) => v && v.bvid && v.pic)
    .map((v) => ({ bvid: v.bvid, pic: v.pic }));
}

/* ---------- 可点击区域 ---------- */
function listHits(list, key) {
  const out = [];
  if (!list || !list.items || !list.items.length) {
    if (list && list.error) out.push({ key: 'retry-' + key, x: 500, y: 220, w: 600, h: 140, r: 20, act: 'refresh' });
    return out;
  }
  const page = list.page || 0, slice = list.items.slice(page * 5, page * 5 + 5);
  slice.forEach((item, i) => {
    const r = CARD_BOX[i];
    out.push({ key: i === 0 ? 'hero-' + key : 'row-' + key + '-' + (i - 1), x: r.x, y: r.y, w: r.w, h: r.h, r: 14, act: 'open', index: page * 5 + i });
  });
  return out;
}

function hits(st, now) {
  const out = [];
  TABS.forEach((t, i) => {
    if (st.tab !== t.id || st.detail) {
      const r = RAIL_BOX[i];
      out.push({ key: 'tab-' + t.id, x: r.x, y: r.y, w: r.w, h: r.h, r: 18, act: 'tab', tab: t.id });
    }
  });
  // 顶部的居中标签和左侧导航做同一件事；触摸时两处都能点。
  if (!st.detail) {
    TABS.forEach((t, i) => {
      if (st.tab === t.id) return;
      const r = TAB_BOX[i];
      out.push({ key: 'top-' + t.id, x: r.x, y: r.y, w: r.w, h: r.h, r: 22, act: 'tab', tab: t.id });
    });
  }
  if (st.detail) {
    out.push({ key: 'primary', x: PRIMARY_BOX.x, y: PRIMARY_BOX.y, w: PRIMARY_BOX.w, h: PRIMARY_BOX.h, r: 21, act: 'primary' });
    out.push({ key: 'back-detail', x: BACK_BOX.x, y: BACK_BOX.y, w: BACK_BOX.w, h: BACK_BOX.h, r: 21, act: 'back' });
    const pb = playbackFor(st);
    if (pb && (pb.phase === 'playing' || pb.phase === 'starting')) {
      const bx = PBOX.x + 14, bw = PBOX.w - 28, by = PBOX.y + PBOX.h - 60;
      out.push({ key: 'seek-15', x: bx + bw - 112, y: by + 8, w: 46, h: 30, r: 15, act: 'seek', delta: -15 });
      out.push({ key: 'seek+15', x: bx + bw - 58, y: by + 8, w: 46, h: 30, r: 15, act: 'seek', delta: 15 });
    }
    // 视频区域最后注册：小按钮先被命中，其他区域的点击切换播放/暂停。
    out.push({ key: 'play-box', x: PBOX.x, y: PBOX.y, w: PBOX.w, h: PBOX.h, r: 18, act: 'primary' });
    return out;
  }
  if (st.tab === 'popular' || st.tab === 'ranking') return out.concat(listHits(st.lists[st.tab], st.tab));
  if (st.tab === 'search') {
    if (st.searchView === 'results') return out.concat(listHits(st.lists.search, 'search'));
    const hot = st.hot || {};
    if (hot.items && hot.items.length) {
      hot.items.slice(0, 10).forEach((item, i) => {
        const r = HOT_BOX[i];
        out.push({ key: 'hot-' + i, x: r.x, y: r.y, w: r.w, h: r.h, r: 14, act: 'search', keyword: item.keyword });
      });
    } else if (hot.error) out.push({ key: 'retry-hot', x: 500, y: 220, w: 600, h: 140, r: 20, act: 'refresh' });
    return out;
  }
  if (st.tab === 'mine') {
    const L = st.login || {};
    if (L.user) out.push({ key: 'logout', x: LOGOUT_BOX.x, y: LOGOUT_BOX.y, w: LOGOUT_BOX.w, h: LOGOUT_BOX.h, r: 23, act: 'logout' });
    else if (L.status !== 'checking' && L.status !== 'offline') out.push({ key: 'qr', x: QR_BOX.x, y: QR_BOX.y, w: QR_BOX.w, h: QR_BOX.h, r: 24, act: 'refresh' });
  }
  return out;
}

module.exports = {
  W: W, H: H, C: C, TABS: TABS, TAB_BOX: TAB_BOX, RAIL: RAIL, RAIL_BOX: RAIL_BOX,
  CARD: CARD, CARD_BOX: CARD_BOX, HERO: HERO, ROW_BOX: ROW_BOX, HOT_BOX: HOT_BOX, QR_BOX: QR_BOX,
  PBOX: PBOX, IX: IX, IW: IW, BACK_BOX: BACK_BOX, PRIMARY_BOX: PRIMARY_BOX, LOGOUT_BOX: LOGOUT_BOX,
  playbackFor: playbackFor, primaryLabel: primaryLabel, visibleCovers: visibleCovers,
  draw: draw, hits: hits, drawTV: drawTV, fit: fit, wrap: wrap, clean: clean,
  compact: compact, fmtDuration: fmtDuration, fmtDate: fmtDate, pad2: pad2, TAB: TABS
};
