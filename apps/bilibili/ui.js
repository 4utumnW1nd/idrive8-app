'use strict';
/**
 * 哔哩哔哩应用的界面绘制。只使用 Recorder 与 Canvas 共有的绘图接口，
 * 因此同一份 draw() 既能在车机上由 mgu-render 绘制，也能在电脑上重放成 PNG 预览。
 */
const W = 1600, H = 520;
const fonts = require('./kit/fonts');
const C = {
  bg: '#080b12', panel: '#141a28', panel2: '#1a2132', edge: '#2a3347',
  text: '#f5f7fb', dim: '#94a0b8', faint: '#6b7890',
  pink: '#fb7299', pink2: '#ff8fb3', blue: '#00aeec', amber: '#ffbf5a', white: '#ffffff'
};
const TABS = [
  { id: 'popular', label: '热门' },
  { id: 'ranking', label: '排行' },
  { id: 'search', label: '搜索' },
  { id: 'mine', label: '我的' }
];
const TAB_BOX = TABS.map((t, i) => ({ x: 32 + i * 128, y: 46, w: 118, h: 42 }));
const CT = 100;
const HERO = { x: 32, y: CT, w: 696, h: 366 };
const ROW_BOX = [0, 1, 2, 3].map((i) => ({ x: 752, y: CT + i * 94, w: 816, h: 84 }));
const HOT_BOX = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({
  x: 32 + (i < 5 ? 0 : 778), y: 148 + (i % 5) * 64, w: 758, h: 56
}));
const QR_BOX = { x: 1120, y: 104, w: 324, h: 324 };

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

/* ---------- 共用图形 ---------- */
function drawTV(cv, cx, cy, w, h, lw, col) {
  const top = cy - h / 2;
  cv.line(cx - w * 0.16, top - 14, cx, top, lw, col);
  cv.line(cx + w * 0.16, top - 14, cx, top, lw, col);
  cv.strokeRoundRect(cx - w / 2, top, w, h, 16, lw, col);
  cv.roundRect(cx - w * 0.22, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
  cv.roundRect(cx + w * 0.1, cy - h * 0.12, w * 0.12, h * 0.3, w * 0.05, col);
}

function drawState(cv, title, sub) {
  T(cv, title, W / 2, 258, 30, C.text, { align: 'center' });
  if (sub) T(cv, fit(cv, sub, 22, 1200), W / 2, 300, 22, C.dim, { align: 'center' });
}
function drawError(cv, msg, title) {
  T(cv, title || '加载失败', W / 2, 248, 30, C.amber, { align: 'center' });
  T(cv, fit(cv, msg || '', 22, 1200), W / 2, 292, 22, C.dim, { align: 'center' });
  T(cv, '按底栏「刷新」重试', W / 2, 330, 20, C.faint, { align: 'center' });
}
function drawNotice(cv, text) {
  const w = Math.min(820, Wd(cv, text, 20) + 52);
  const x = W - 32 - w, y = 48;
  cv.roundRect(x, y, w, 40, 20, '#273049f2');
  T(cv, fit(cv, text, 20, w - 32), x + w / 2, y + 26, 20, C.white, { align: 'center' });
}

/* ---------- 栏目 ---------- */
function drawTabs(cv, st) {
  TABS.forEach((t, i) => {
    const r = TAB_BOX[i], on = !st.detail && st.tab === t.id;
    cv.roundRect(r.x, r.y, r.w, r.h, 21, on ? C.pink : C.panel);
    T(cv, t.label, r.x + r.w / 2, r.y + 29, 24, on ? C.white : C.dim, { align: 'center' });
  });
}

/* ---------- 列表 ---------- */
function drawHero(cv, v, label, rank, page, pages) {
  const x = HERO.x, y = HERO.y, w = HERO.w, h = HERO.h;
  cv.card(x, y, w, h, 24, [[0, '#ff7fa8'], [0.48, '#a53a7c'], [1, '#35204f']]);
  cv.circle(x + w - 112, y + 96, 74, '#ffffff14');
  drawTV(cv, x + w - 112, y + 96, 88, 62, 5, '#ffffff66');

  const chipText = label + ' · TOP ' + rank;
  const cw = Math.min(400, Wd(cv, chipText, 20) + 36);
  cv.roundRect(x + 26, y + 24, cw, 36, 18, '#0a0714a8');
  T(cv, chipText, x + 26 + cw / 2, y + 49, 20, C.white, { align: 'center' });

  const metaY = y + h - 26;
  const meta = [v.owner || '未知 UP 主', fmtDuration(v.duration), '播放 ' + compact(v.views)].join(' · ');
  T(cv, fit(cv, meta, 20, 470), x + 28, metaY, 20, '#ffffffd9');
  T(cv, '第 ' + page + ' / ' + pages + ' 组', x + w - 26, metaY, 19, '#ffffffb8', { align: 'right' });

  const lines = wrap(cv, v.title || '（无标题）', 30, w - 56, 2);
  const lastBase = metaY - 44;
  lines.forEach((line, i) => T(cv, line, x + 28, lastBase - (lines.length - 1 - i) * 40, 30, C.white));
}

function drawRow(cv, v, rank, r) {
  cv.card(r.x, r.y, r.w, r.h, 16, [[0, '#171d2c'], [1, '#101421']]);
  T(cv, pad2(rank), r.x + 28, r.y + 52, 30, rank <= 3 ? C.pink : C.faint, { font: 'bold', align: 'center' });
  T(cv, fit(cv, v.title, 25, r.w - 104), r.x + 76, r.y + 36, 25, C.text);
  const meta = [v.owner || '未知 UP 主', fmtDuration(v.duration), '播放 ' + compact(v.views)].join(' · ');
  T(cv, fit(cv, meta, 19, r.w - 104), r.x + 76, r.y + 64, 19, C.dim);
}

function drawList(cv, st, list, label) {
  list = list || {};
  if ((list.loading || !list.at) && (!list.items || !list.items.length) && !list.error) {
    return drawState(cv, '正在加载…', label === '搜索' ? '正在搜索「' + (list.keyword || '') + '」' : '内容来自 Bilibili');
  }
  if (list.error && (!list.items || !list.items.length)) {
    return drawError(cv, list.error, label === '搜索' ? '搜索失败' : '加载失败');
  }
  const items = list.items || [];
  if (!items.length) {
    return drawState(cv, label === '搜索' ? '没有找到相关视频' : '暂无内容', label === '搜索' ? '换个关键词再试试' : '');
  }
  const page = list.page || 0, start = page * 5, slice = items.slice(start, start + 5);
  if (!slice.length) return drawState(cv, '暂无内容', '');
  const pages = Math.max(1, Math.ceil(items.length / 5));
  const title = label === '搜索' ? '搜索「' + (list.keyword || '') + '」' : label;
  drawHero(cv, slice[0], title, start + 1, page + 1, pages);
  for (let i = 1; i < slice.length; i++) drawRow(cv, slice[i], start + i + 1, ROW_BOX[i - 1]);
}

/* ---------- 热搜 ---------- */
function drawHot(cv, st) {
  T(cv, '大家都在搜', 32, 128, 30, C.text);
  T(cv, '点击关键词查看视频', 1568, 128, 20, C.dim, { align: 'right' });
  const hot = st.hot || {};
  if (hot.loading && (!hot.items || !hot.items.length)) return drawState(cv, '正在加载…', '获取热搜');
  if (hot.error && (!hot.items || !hot.items.length)) return drawError(cv, hot.error, '热搜加载失败');
  if (!hot.items || !hot.items.length) return drawState(cv, '暂无热搜', '');
  hot.items.slice(0, 10).forEach((item, i) => {
    const r = HOT_BOX[i];
    cv.card(r.x, r.y, r.w, r.h, 14, [[0, '#171d2c'], [1, '#101421']]);
    T(cv, pad2(i + 1), r.x + 22, r.y + 36, 25, i < 3 ? C.pink : C.faint, { font: 'bold' });
    T(cv, fit(cv, item.show || item.keyword, 25, r.w - 112), r.x + 74, r.y + 36, 25, C.text);
  });
}

/* ---------- 我的 ---------- */
function drawMine(cv, st, now) {
  const L = st.login || {};
  if (L.user) {
    cv.card(64, 118, 900, 318, 24, [[0, '#191f30'], [1, '#10141f']]);
    const cx = 150, cy = 224, r = 54;
    cv.circle(cx, cy, r, C.pink);
    T(cv, (L.user.uname || 'B').slice(0, 1), cx, cy + 13, 30, C.white, { align: 'center' });
    T(cv, fit(cv, L.user.uname || '已登录', 30, 600), 232, 210, 30, C.text);
    cv.roundRect(232, 232, 96, 32, 16, '#fb729933');
    T(cv, '已登录', 280, 255, 19, C.pink2, { align: 'center' });
    if (L.user.vip) T(cv, L.user.vip, 342, 255, 19, C.amber);
    const armed = st.logoutArmedUntil && st.logoutArmedUntil > now;
    cv.roundRect(232, 288, 196, 50, 25, armed ? C.pink : '#232b3e');
    T(cv, armed ? '确认退出？' : '退出登录', 330, 320, 23, armed ? C.white : C.text, { align: 'center' });
    T(cv, '登录后可获取 720P / 1080P 播放地址', 232, 392, 20, C.dim);
    cv.circle(1268, 276, 132, '#fb729914');
    drawTV(cv, 1268, 276, 150, 104, 7, '#fb7299aa');
    return;
  }
  T(cv, '扫码登录', 96, 200, 30, C.text);
  T(cv, '打开哔哩哔哩客户端', 96, 258, 24, C.dim);
  T(cv, '使用「扫一扫」登录', 96, 294, 24, C.dim);
  let status = '', col = C.pink;
  if (L.status === 'loading' || L.status === 'idle' || !L.status) { status = '正在获取二维码…'; col = C.dim; }
  else if (L.status === 'wait') status = '等待扫码…';
  else if (L.status === 'scan') status = '已扫码，请在手机上确认';
  else if (L.status === 'expired') { status = '二维码已过期，点击二维码刷新'; col = C.amber; }
  else if (L.status === 'error') { status = L.error || '登录失败，点击二维码重试'; col = C.amber; }
  if (status) T(cv, fit(cv, status, 24, 880), 96, 372, 24, col);

  cv.roundRect(QR_BOX.x, QR_BOX.y, QR_BOX.w, QR_BOX.h, 22, '#ffffff');
  const m = L.matrix;
  if (m) {
    const total = m.size + 8, px = Math.floor((QR_BOX.w - 32) / total), size = px * total;
    const ox = QR_BOX.x + Math.floor((QR_BOX.w - size) / 2), oy = QR_BOX.y + Math.floor((QR_BOX.h - size) / 2);
    for (let y = 0; y < m.size; y++) {
      for (let x = 0; x < m.size; x++) if (m.get(x, y)) cv.fillRect(ox + (x + 4) * px, oy + (y + 4) * px, px, px, '#0b0b10');
    }
  } else {
    T(cv, '…', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h / 2 + 12, 32, '#9aa3b5', { align: 'center' });
  }
  T(cv, L.status === 'scan' ? '请在手机上确认登录' : '二维码 3 分钟内有效', QR_BOX.x + QR_BOX.w / 2, QR_BOX.y + QR_BOX.h + 32, 20, C.dim, { align: 'center' });
}

/* ---------- 视频详情与播放器 ---------- */
const PBOX = { x: 32, y: 100, w: 650, h: 366 };
const IX = 708, IW = 860;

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
  const w = Wd(cv, text, size) + 46, h = size + 22;
  cv.roundRect(cx - w / 2, y, w, h, h / 2, bg);
  T(cv, text, cx, y + h / 2 + size * 0.35, size, color, { align: 'center' });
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
  cv.card(px, py, pw, ph, 24, [[0, '#20273b'], [1, '#0c1018']]);

  const showVideo = pb && typeof cv.video === 'function' &&
    (pb.phase === 'playing' || pb.phase === 'paused' || pb.phase === 'ended');
  if (showVideo) cv.video(1, px, py, pw, ph, 24);
  else if (!pb) {
    const gateOn = st.speedGateOn !== false;
    drawTV(cv, px + pw - 104, py + 90, 86, 60, 5, '#ffffff1c');
    const cx = px + pw / 2, cy = py + ph / 2 - 24;
    cv.circle(cx, cy, 44, C.pink);
    cv.fill([[cx - 12, cy - 19], [cx - 12, cy + 19], [cx + 21, cy]], C.white);
    T(cv, '点击播放', cx, cy + 86, 26, C.text, { align: 'center' });
    T(cv, gateOn ? '视频仅在停车时播放' : '车速安全限制已关闭', cx, cy + 120, 21, gateOn ? C.dim : C.amber, { align: 'center' });
  }

  if (pb && (pb.phase === 'preparing' || pb.phase === 'starting')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 20;
    for (let i = 0; i < 3; i++) cv.circle(cx - 22 + i * 22, cy - 14, 5, i === 0 ? C.pink : '#ffffff88');
    T(cv, pb.phase === 'preparing' ? '正在准备播放…' : '正在缓冲…', cx, cy + 26, 24, C.text, { align: 'center' });
    if (pb.message) T(cv, fit(cv, pb.message, 20, pw - 80), cx, cy + 58, 20, C.dim, { align: 'center' });
  }
  if (pb && pb.phase === 'error') {
    T(cv, '播放失败', px + pw / 2, py + ph / 2 - 34, 30, C.amber, { align: 'center' });
    const lines = wrap(cv, pb.message || '未知错误', 20, pw - 110, 2);
    lines.forEach((line, i) => T(cv, line, px + pw / 2, py + ph / 2 + 4 + i * 28, 20, C.dim, { align: 'center' }));
    T(cv, '停车后可点击「重试」', px + pw / 2, py + ph / 2 + 78, 19, C.faint, { align: 'center' });
  }
  if (pb && (pb.phase === 'paused' || pb.phase === 'ended')) {
    const cx = px + pw / 2, cy = py + ph / 2 - 16;
    cv.circle(cx, cy, 36, '#fb7299ee');
    cv.fill([[cx - 12, cy - 18], [cx - 12, cy + 18], [cx + 20, cy]], C.white);
    const msg = pb.phase === 'ended' ? '播放结束，点击重播' : (pb.pausedBy === 'motion' ? '行驶中已暂停，停车后可继续' : '已暂停');
    textPill(cv, msg, cx, cy + 54, 21, C.white, '#0b0f17d9');
  }

  if (pb && (pb.phase === 'playing' || pb.phase === 'paused' || pb.phase === 'starting' || pb.phase === 'ended')) {
    const bx = px + 14, bw = pw - 28, by = py + ph - 64, bh = 50, cy2 = by + bh / 2;
    cv.roundRect(bx, by, bw, bh, 25, '#0b0f17e0');
    drawGlyphPauseOrPlay(cv, bx + 28, cy2, pb.phase === 'playing' || pb.phase === 'starting', C.pink);
    const total = pb.duration || (full && full.duration) || v.duration || 0;
    T(cv, fmtDuration(pb.position) + ' / ' + fmtDuration(total), bx + 56, cy2 + 7, 19, C.text, { font: 'bold' });
    const tx = bx + 208, tx2 = bx + bw - 124, ty = cy2 - 3;
    cv.roundRect(tx, ty, tx2 - tx, 6, 3, '#33405a');
    const frac = total > 0 ? Math.max(0, Math.min(1, (pb.position || 0) / total)) : 0;
    if (frac > 0.005) cv.roundRect(tx, ty, Math.max(6, (tx2 - tx) * frac), 6, 3, C.pink);
    if (pb.phase === 'playing' || pb.phase === 'starting') {
      cv.roundRect(bx + bw - 112, cy2 - 16, 46, 32, 16, '#1e2739');
      T(cv, '-15', bx + bw - 89, cy2 + 6, 17, C.text, { align: 'center' });
      cv.roundRect(bx + bw - 58, cy2 - 16, 44, 32, 16, '#1e2739');
      T(cv, '+15', bx + bw - 36, cy2 + 6, 17, C.text, { align: 'center' });
    }
  }

  // 音频叠加通道仍在连接/重试时，在视频左上角提示；声音就绪后自动消失。
  if (pb && (pb.phase === 'playing' || pb.phase === 'starting') && pb.audio && st.audioRouteReady === false) {
    const w = Wd(cv, '音频连接中…', 18) + 30;
    cv.roundRect(px + 16, py + 16, w, 32, 16, '#0b0f17d9');
    T(cv, '音频连接中…', px + 16 + w / 2, py + 16 + 22, 18, C.amber, { align: 'center' });
  }

  /* 右侧信息 */
  const playingNow = pb && (pb.phase === 'playing' || pb.phase === 'starting');
  cv.roundRect(1392, 100, 176, 46, 23, playingNow ? '#232b3e' : C.pink);
  T(cv, primaryLabel(pb), 1480, 130, 24, C.white, { align: 'center' });
  cv.roundRect(1204, 100, 174, 46, 23, '#1c2334');
  T(cv, '返回列表', 1291, 130, 23, C.text, { align: 'center' });
  const chip = (full && full.tname) || v.tname || '';
  if (chip) {
    const cw = Math.min(300, Wd(cv, chip, 19) + 30);
    cv.roundRect(IX, 103, cw, 36, 18, '#1c2334');
    T(cv, fit(cv, chip, 19, cw - 20), IX + cw / 2, 128, 19, C.pink2, { align: 'center' });
  }

  const title = full ? full.title : (v.title || '');
  const lines = wrap(cv, title || '（无标题）', 29, IW, 3);
  lines.forEach((line, i) => T(cv, line, IX, 186 + i * 38, 29, C.text));
  const metaBase = 186 + lines.length * 38 + 6;
  const src = full || v;
  T(cv, fit(cv, (src.owner || '未知 UP 主') + ' · ' + fmtDuration(src.duration), 22, IW - 8), IX, metaBase, 22, C.dim);
  T(cv, fit(cv, '播放 ' + compact(src.views) + ' · 弹幕 ' + compact(src.danmaku) + ' · 点赞 ' + compact(src.like), 21, IW - 8), IX, metaBase + 30, 21, C.dim);
  const divY = metaBase + 46;
  cv.line(IX, divY, IX + IW, divY, 1, '#242c40');
  if (d.loading && !full) {
    T(cv, '正在加载视频简介…', IX, divY + 32, 21, C.dim);
  } else if (d.error) {
    T(cv, '简介加载失败：' + fit(cv, d.error, 20, IW - 140), IX, divY + 32, 21, C.amber);
  } else {
    const desc = (full && full.desc) || '';
    const dl = wrap(cv, desc || '暂无简介', 19, IW, 4);
    dl.forEach((line, i) => T(cv, line, IX, divY + 30 + i * 24, 19, desc ? C.dim : C.faint));
  }
}

/* ---------- 总绘制 ---------- */
function draw(cv, st, now) {
  cv.clear(C.bg);
  drawTabs(cv, st);
  if (st.detail) drawDetail(cv, st);
  else if (st.tab === 'search') {
    if (st.searchView === 'results') drawList(cv, st, st.lists.search, '搜索');
    else drawHot(cv, st);
  } else if (st.tab === 'mine') drawMine(cv, st, now);
  else if (st.tab === 'ranking') drawList(cv, st, st.lists.ranking, '排行');
  else drawList(cv, st, st.lists.popular, '热门');
  if (st.notice && st.notice.until > now) drawNotice(cv, st.notice.text);
}

/* ---------- 可点击区域 ---------- */
function listHits(list, key) {
  const out = [];
  if (!list || !list.items || !list.items.length) {
    if (list && list.error) out.push({ key: 'retry-' + key, x: 500, y: 220, w: 600, h: 140, r: 20, act: 'refresh' });
    return out;
  }
  const page = list.page || 0;
  out.push({ key: 'hero-' + key, x: HERO.x, y: HERO.y, w: HERO.w, h: HERO.h, r: 24, act: 'open', index: page * 5 });
  for (let i = 0; i < 4; i++) {
    const r = ROW_BOX[i];
    out.push({ key: 'row-' + key + '-' + i, x: r.x, y: r.y, w: r.w, h: r.h, r: 16, act: 'open', index: page * 5 + i + 1 });
  }
  return out;
}

function hits(st, now) {
  const out = [];
  if (st.detail) {
    out.push({ key: 'primary', x: 1392, y: 100, w: 176, h: 46, r: 23, act: 'primary' });
    out.push({ key: 'back-detail', x: 1204, y: 100, w: 174, h: 46, r: 23, act: 'back' });
    const pb = playbackFor(st);
    if (pb && (pb.phase === 'playing' || pb.phase === 'starting')) {
      const bx = PBOX.x + 14, bw = PBOX.w - 28, by = PBOX.y + PBOX.h - 64;
      out.push({ key: 'seek-15', x: bx + bw - 112, y: by + 9, w: 46, h: 32, r: 16, act: 'seek', delta: -15 });
      out.push({ key: 'seek+15', x: bx + bw - 58, y: by + 9, w: 44, h: 32, r: 16, act: 'seek', delta: 15 });
    }
    // 视频区域最后注册：小按钮先被命中，其他区域的点击切换播放/暂停。
    out.push({ key: 'play-box', x: PBOX.x, y: PBOX.y, w: PBOX.w, h: PBOX.h, r: 24, act: 'primary' });
    return out;
  }
  TABS.forEach((t, i) => {
    const r = TAB_BOX[i];
    if (st.tab !== t.id) out.push({ key: 'tab-' + t.id, x: r.x, y: r.y, w: r.w, h: r.h, r: 21, act: 'tab', tab: t.id });
  });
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
    if (L.user) out.push({ key: 'logout', x: 232, y: 288, w: 196, h: 50, r: 25, act: 'logout' });
    else out.push({ key: 'qr', x: QR_BOX.x, y: QR_BOX.y, w: QR_BOX.w, h: QR_BOX.h, r: 22, act: 'refresh' });
  }
  return out;
}

module.exports = {
  W: W, H: H, C: C, TABS: TABS, TAB_BOX: TAB_BOX, HERO: HERO, ROW_BOX: ROW_BOX, HOT_BOX: HOT_BOX, QR_BOX: QR_BOX,
  PBOX: PBOX, IX: IX, IW: IW, playbackFor: playbackFor, primaryLabel: primaryLabel,
  draw: draw, hits: hits, drawTV: drawTV, fit: fit, wrap: wrap, clean: clean,
  compact: compact, fmtDuration: fmtDuration, pad2: pad2, TAB: TABS
};
