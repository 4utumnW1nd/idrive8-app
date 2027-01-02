'use strict';
// 离屏预览与测试。先运行：
//   python kit/tools/build.py bilibili --language zh-CN --preview-only
// 再运行：
//   node kit/tools/test_bilibili.js --preview
// 预览图写在 dist/bilibili/preview-*.png；数据来自 kit/tools/bilibili-fixtures.json（真实接口抓取）。
// 若设置了 BILIPLAY_PYTHON（或系统有 python / python3 / py），还会启动 tools/bilibili-player/biliplay.py
// 做一次无网络的播放器集成测试（测试用假 ffmpeg，TCP 控制端口，临时帧文件）。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const http = require('http');
const cp = require('child_process');
const zlib = require('zlib');
const root = path.resolve(__dirname, '../../dist/bilibili/source/javascript');
const repoRoot = path.resolve(__dirname, '../..');
const app = (name) => require(path.join(root, name));
const { Canvas } = app('kit/canvas');
const { Recorder } = app('kit/record');
const setImage = app('kit/record').setImage;
const decodeJpeg = app('jpeg.js');
const fonts = app('kit/fonts');
const ui = app('ui');
const { _internal } = app('bili.js');
const { PlayerClient } = app('player_client.js');
const CdnProxy = app('cdn_proxy.js');
const spec = app('kit/app-spec.json');
const fixtures = require(path.join(__dirname, 'bilibili-fixtures.json'));
const QR = app('kit/qr');
const NOW = 1800000000000;

assert.strictEqual(spec.id, 'bilibili');
{
  const appJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps', 'bilibili', 'app.json'), 'utf8'));
  const playerJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tools', 'bilibili-player', 'component.json'), 'utf8'));
  const audioSetting = appJson.settings.filter((s) => s.key === 'audio')[0];
  assert.strictEqual(audioSetting.default, 'native', 'ID8 默认音频输出应为车机原生媒体');
  assert.strictEqual(audioSetting.reset, '0.7.0', '升级到 0.7.0 时应一次性迁移旧的音频输出设置');
  assert(audioSetting.options.some((o) => o[0] === 'native') && audioSetting.options.some((o) => o[0] === 'mix') &&
    audioSetting.options.some((o) => o[0] === 'overlay'), '应同时保留 native / mix / overlay 选项');
  assert.strictEqual(appJson.requires['bilibili-player'], playerJson.version, '应用应要求当前 Bilibili Player 版本');
  assert(playerJson.files.some((f) => f.path === 'native_focus.js'), '播放器工具应安装 native_focus.js');
}

/* ---------- Kit：ID8 上的实际放置与 fullSrc 覆盖面板缩放 ---------- */
function testKitPlacement() {
  const { Display } = app('kit/display');
  const d = Object.create(Display.prototype);
  d.screen = spec.screens[0]; d.spec = spec;
  d.settings = { get: (k) => (k === 'layout' ? 'full' : undefined) };
  d.log = { info: () => {}, warn: () => {}, error: () => {} };
  d.gpu = {
    ready: true, screen: { w: 2880, h: 960 }, native: true, touch: true, info: { video: true },
    area: { x: 0, y: 76, w: 2880, h: 764 }, place: () => {}
  };
  d.ownable = () => true; d.own = () => true; d.blocked = false;
  let settingsClicks = 0;
  d.ui = { visible: () => {}, rhmi: { getByName: (id) => (id === 'BTN_SETTINGS' ? { emit: () => { settingsClicks++; } } : null) } };
  d._hmiBar = () => {}; d._grab = () => {}; d._layoutChanged = () => {};
  d.recorders = new Map();
  d._place();
  assert.strictEqual(d.place.scale, 1.8, 'ID8 内容区应铺满 2880×764（scale=1.8），实际 ' + d.place.scale);
  assert.strictEqual(d.place.ox, 0, '左右不应留黑，实际 ox=' + d.place.ox);
  assert.strictEqual(d.place.oy, 0, '隐藏顶栏后内容应从状态条下方开始，实际 oy=' + d.place.oy);
  assert.strictEqual(d.place.w, 2880); assert.strictEqual(d.place.h, 764);
  assert.strictEqual(d.barH(), 0, 'bar=false 时不应生成底栏高度');
  assert.strictEqual(d.headH(), 0, 'head=false 时不应生成顶栏高度');
  const tabs = d._tabList();
  assert(tabs.tabs.length === 0 && tabs.settings === -1, '隐藏顶栏后选项卡不应再参与触摸/旋钮: ' + JSON.stringify(tabs));
  d.pageTargets = []; d.pageScroll = false;
  assert.strictEqual(d._ring().length, 0, '隐藏顶栏且无页面按钮时旋钮焦点应为空');
  d.openSettings();
  assert.strictEqual(settingsClicks, 1, 'Display.openSettings 应复用 BTN_SETTINGS 的处理器');
  const fit = d._sheetFit();
  assert(fit && fit.s === 1.469 && fit.ox === 265 && fit.oy === 0,
    'Kit 设置覆盖面板应按 1600×520 单独缩放以适配整块屏幕: ' + JSON.stringify(fit));
}
testKitPlacement();
assert.strictEqual(ui.W, 1600); assert.strictEqual(ui.H, 424, '去掉顶栏后内容区应为 1600×424');
assert.strictEqual(ui.PBOX.w, 720); assert.strictEqual(ui.PBOX.h, 405, '详情视频应放大到 720×405');
assert.deepStrictEqual([ui.IX, ui.IW, ui.RIX, ui.RIW], [832, 352, 1200, 384], '详情信息/推荐列宽不对');

assert(fonts.has('cjk'), '缺少中文字库');
// 中文图集必须与 Kit 默认字库（模拟声浪等）同为中粗字重 Medium 500。
// Noto Sans SC 是可变字体，未设置轴时 Pillow 默认 Thin(100)，小字笔画抗锯齿后会发虚。
const cjkAtlas = app('kit/fonts/cjk.json');
assert.strictEqual(cjkAtlas.weight, 500, '中文图集字重应为 Medium 500，实际 ' + cjkAtlas.weight);
{
  const a = cjkAtlas.sizes[0];
  const alpha = zlib.inflateSync(Buffer.from(a.alpha, 'base64'));
  let sum = 0, n = 0;
  for (const ch of '设置播放搜索历史字体测试') {
    const g = a.glyphs[ch.codePointAt(0)];
    if (!g || !g[2] || !g[3]) continue;
    for (let yy = 0; yy < g[3]; yy++) {
      for (let xx = 0; xx < g[2]; xx++) { sum += alpha[(g[1] + yy) * a.atlasW + g[0] + xx]; n++; }
    }
  }
  const cover = n ? sum / (255 * n) : 0;
  assert(cover > 0.22 && cover < 0.6, '中文图集笔画覆盖率异常（Thin 约 0.12，Medium 约 0.3）: ' + cover.toFixed(3));
}
const cjk = fonts.get('cjk', 32, '哔哩哔哩');
assert(cjk.glyphs['21734'], '字库缺少「哔」');

const samples = {
  detail: fixtures.detail,
  mine: { uname: '哔哩哔哩用户', vip: '大会员', isLogin: true },
  qrUrl: 'https://account.bilibili.com/h5/account-h5/auth/scan-web?nav=1&key=0123456789abcdef0123456789abcdef'
};

function pb(bvid, changes) {
  return Object.assign({
    bvid: bvid, token: 'tok-1', phase: 'playing', position: 83, duration: 405, width: 854, height: 480,
    message: '', pausedBy: null, audio: true, positionAt: NOW, at: NOW
  }, changes || {});
}

function blankState() {
  return {
    tab: 'popular',
    lists: {
      popular: { items: fixtures.popular, loading: false, error: null, page: 0, apiPage: 1, at: NOW, keyword: '', done: false },
      ranking: { items: fixtures.ranking, loading: false, error: null, page: 0, apiPage: 1, at: NOW, keyword: '', done: false },
      search: { items: [], loading: false, error: null, page: 0, apiPage: 0, at: 0, keyword: '', done: false }
    },
    hot: { items: fixtures.hot, loading: false, error: null, at: NOW },
    searchView: 'hot',
    searchInput: '',
    searchHistory: [],
    searchDefault: fixtures.searchDefault,
    suggest: { q: '', items: [], loading: false, error: null },
    detail: null,
    related: { bvid: '', items: [], loading: false, error: null },
    danmaku: { bvid: '', cid: 0, items: [], loading: false, error: null },
    danmakuOn: true,
    login: { status: 'idle', qrUrl: '', qrKey: '', matrix: null, user: null, error: null, busy: false },
    notice: null,
    logoutArmedUntil: 0,
    playback: null,
    videoSupported: true,
    speedGateOn: true,
    audioRouteReady: true
  };
}

function stateWith(changes) {
  const st = blankState();
  Object.keys(changes || {}).forEach((k) => { st[k] = changes[k]; });
  return st;
}

const detailState = stateWith({
  detail: { video: fixtures.detail, full: fixtures.detail, loading: false, error: null },
  related: { bvid: fixtures.detail.bvid, items: fixtures.related.slice(0, 4), loading: false, error: null },
  danmaku: { bvid: fixtures.detail.bvid, cid: fixtures.detail.cid, items: fixtures.danmaku, loading: false, error: null }
});
function detailWith(changes) {
  return stateWith(Object.assign({
    detail: detailState.detail, related: detailState.related, danmaku: detailState.danmaku, danmakuOn: true
  }, changes || {}));
}

const missing = new Map();
const coverCache = new Map();
let maxCjkLogical = 0;
function checkGlyphs(s, size, opts) {
  s = String(s);
  const o = opts || {};
  let family = o.font || 'label';
  if (/[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]/.test(s)) family = 'korean';
  else if (/[\u3000-\u9fff\uff00-\uffef]/.test(s)) family = 'cjk';
  else if (/[\u0400-\u04ff]/.test(s)) family = fonts.has('cyrillic') ? 'cyrillic' : (fonts.has('cjk') ? 'cjk' : 'label');
  const actual = fonts.has(family) ? family : 'label';
  if (actual === 'cjk' && /[\u3000-\u9fff\uff00-\uffef]/.test(s)) maxCjkLogical = Math.max(maxCjkLogical, size);
  const atlas = fonts.get(actual, size, s);
  for (const ch of s) {
    if (ch === ' ' || ch === '\n') continue;
    if (!atlas.glyphs[ch.codePointAt(0)]) missing.set(ch, (missing.get(ch) || 0) + 1);
  }
}

function render(name, st) {
  const cv = new Canvas(ui.W, ui.H);
  cv.chrome = {};   // 模拟 Kit 顶栏：列表标签由 mgu-render 的顶栏绘制，不占用内容区
  // 软件 Canvas 没有车机视频协议；预览时用渐变块模拟视频画面区域，便于检查叠加控件。
  cv.video = (id, x, y, w, h, r) => { cv.card(x, y, w, h, r || 0, [[0, '#1d3a5c'], [0.5, '#2a5b83'], [1, '#0d1b2e']]); };
  const labels = [];
  let imagesDrawn = 0;
  const image = cv.image.bind(cv);
  cv.image = (id, x, y, w, h, r) => { imagesDrawn++; return image(id, x, y, w, h, r); };
  const text = cv.text.bind(cv);
  cv.text = (s, x, y, size, color, opts) => {
    labels.push(String(s));
    checkGlyphs(s, size, opts);
    return text(s, x, y, size, color, opts);
  };
  // 预览用真实的 B 站封面（kit/tools/covers，480×270 JPEG），与车机一样经 setImage 注册到图像槽。
  st.covers = st.covers || {};
  ui.visibleCovers(st).forEach((item, i) => {
    let img = coverCache.get(item.bvid);
    if (img === undefined) {
      img = null;
      try { img = decodeJpeg(fs.readFileSync(path.join(__dirname, 'covers', item.bvid + '.jpg')), { useTArray: true, formatAsRGBA: true }); }
      catch (e) { img = null; }
      coverCache.set(item.bvid, img);
    }
    if (!img) return;
    setImage(201 + i, img.width, img.height, img.data);
    st.covers[item.bvid] = { ready: true, id: 201 + i };
  });
  ui.draw(cv, st, NOW);
  const hits = ui.hits(st, NOW);
  hits.forEach((h) => {
    assert(h.w > 0 && h.h > 0 && h.key, 'bad hit ' + JSON.stringify(h));
    assert(h.x >= 0 && h.y >= 0 && h.x + h.w <= ui.W && h.y + h.h <= ui.H, 'hit out of screen: ' + h.key);
  });
  if (process.argv.includes('--preview')) {
    fs.writeFileSync(path.join(root, '..', '..', 'preview-' + name + '.png'), cv.png());
  }
  return { labels: labels, hits: hits, images: imagesDrawn, chrome: cv.chrome };
}
function hasLabel(r, text) { return r.labels.some((x) => x.indexOf(text) >= 0); }

/* ---------- 热门 ---------- */
let r = render('hot', stateWith({}));
assert(r.hits.some((h) => h.key === 'hero-popular'), '热门页缺少第一张封面卡片');
assert(r.labels.join('').indexOf(fixtures.popular[0].title) >= 0, '热门页缺少第一条标题');
assert.strictEqual(r.images, 9, '热门页应绘制 9 张真实封面（3 列 × 3 行）');
assert(r.labels.includes('1 / 3'), '热门页应显示第 1 / 3 组页码（20 条 / 每页 9 条）');
assert(r.hits.some((h) => h.act === 'open' && h.index === 0), '第一张卡片没有打开目标');
assert(r.hits.some((h) => h.act === 'tab' && h.tab === 'ranking'), '缺少排行标签目标');
assert.strictEqual(r.hits.filter((h) => h.act === 'open').length, 9, '每页应显示 9 个视频');
assert(r.hits.some((h) => h.key === 'page-prev') && r.hits.some((h) => h.key === 'page-next'), '缺少翻页目标');
assert(r.chrome && r.chrome.tabs === undefined, '去掉顶栏后应用不应再发送顶栏标签: ' + JSON.stringify(r.chrome));

/* ---------- 排行 ---------- */
r = render('ranking', stateWith({ tab: 'ranking' }));
assert(r.hits.some((h) => h.key === 'hero-ranking'), '排行页缺少第一张封面卡片');

/* ---------- 搜索首页：输入框 + 内置键盘 + 历史/联想 + 热搜 ---------- */
const searchHomeState = stateWith({
  tab: 'search', searchView: 'hot', searchInput: 'tech', searchHistory: ['hello', '原神'],
  suggest: { q: 'tech', items: fixtures.suggest.items.slice(0, 8), loading: false, error: null }
});
r = render('search', searchHomeState);
assert(r.labels.includes('热门搜索'));
assert(r.labels.includes('搜索联想'));
assert(r.labels.includes('tech'), '搜索框应显示当前输入');
assert(r.labels.includes(fixtures.suggest.items[0]), '输入联想词没有显示');
assert(r.labels.includes(fixtures.hot[0].show));
assert.strictEqual(r.hits.filter((h) => h.key.indexOf('hot-') === 0).length, 10, '热门搜索应有 10 个点击目标');
assert(r.hits.some((h) => h.key === 'search-key-A' && h.ch === 'A'), '搜索页缺少字母键盘');
assert(r.hits.some((h) => h.key === 'search-backspace') && r.hits.some((h) => h.key === 'search-submit'), '搜索页缺少退格/搜索键');
assert(r.hits.some((h) => h.key === 'search-clear') && r.hits.some((h) => h.key === 'search-bar-clear'), '搜索页缺少清空键');
assert(r.hits.some((h) => h.key === 'search-middle-0' && h.keyword === fixtures.suggest.items[0]), '搜索联想词缺少点击目标');
const historyHits = ui.hits(stateWith({
  tab: 'search', searchView: 'hot', searchInput: '', searchHistory: ['hello', '原神']
}), NOW);
assert(historyHits.some((h) => h.key === 'search-middle-0' && h.act === 'search' && h.keyword === 'hello'), '历史记录缺少点击目标');
assert(historyHits.some((h) => h.key === 'search-middle-1' && h.keyword === '原神'), '历史记录顺序不对');
assert(historyHits.some((h) => h.key === 'search-history-clear'), '历史记录缺少清空按钮');
r = render('search-history', stateWith({
  tab: 'search', searchView: 'hot', searchInput: '', searchHistory: ['科技', '原神', '汽车']
}));
assert(r.labels.includes('清空搜索记录') && r.labels.includes('原神'), '搜索历史页缺少记录或清空按钮');
assert(r.labels.includes(fixtures.searchDefault), '输入为空时应显示服务端默认提示词');
assert(r.hits.some((h) => h.key === 'search-middle-2' && h.keyword === '汽车'), '搜索历史页缺少点击目标');

/* ---------- 搜索结果 ---------- */
const searchState = stateWith({ tab: 'search', searchView: 'results' });
searchState.lists.search = { items: fixtures.search.items, keyword: fixtures.search.keyword, loading: false, error: null, page: 0, apiPage: 1, at: NOW, done: false };
r = render('search-results', searchState);
assert(hasLabel(r, '搜索「' + fixtures.search.keyword + '」'));
assert(r.hits.some((h) => h.key === 'hero-search'));
assert(r.hits.some((h) => h.act === 'open'));
assert(r.hits.some((h) => h.key === 'search-edit'), '搜索结果页缺少修改关键词入口');

/* ---------- 详情：未播放 ---------- */
r = render('detail', detailState);
assert(r.labels.includes('点击播放'));
assert(r.labels.includes('视频仅在停车时播放'));
assert(r.labels.includes('返回列表'));
assert.strictEqual(r.images, 5, '详情页应绘制当前视频封面 + 4 张后续推荐封面');
assert(r.hits.some((h) => h.act === 'primary' && h.key === 'primary'));
assert(r.hits.some((h) => h.act === 'back'));
assert(r.hits.some((h) => h.act === 'primary' && h.key === 'play-box'));
assert(hasLabel(r, '接下来播放') && r.hits.some((h) => h.key === 'rec-0'), '详情页缺少后续推荐');
assert(r.hits.some((h) => h.act === 'open-related' && h.bvid === fixtures.related[0].bvid), '后续推荐缺少点击目标');
assert(r.hits.some((h) => h.key === 'danmaku-toggle'), '详情页缺少弹幕开关');

/* ---------- 详情：关闭车速限制 ---------- */
r = render('detail-no-gate', detailWith({ speedGateOn: false }));
assert(r.labels.includes('点击播放'));
assert(r.labels.includes('车速安全限制已关闭'));
assert(!r.labels.includes('视频仅在停车时播放'), '关闭车速限制后不应再显示仅停车提示');

/* ---------- 详情：播放中 ---------- */
r = render('detail-playing', detailWith({ playback: pb(fixtures.detail.bvid) }));
assert(r.labels.includes('暂停'), '播放中主按钮应为暂停');
assert(hasLabel(r, '1:23 / 6:45'), '播放进度时间缺失');
assert(r.hits.some((h) => h.key === 'seek-15') && r.hits.some((h) => h.key === 'seek+15'), '缺少 ±15 秒目标');
assert.strictEqual(r.images, 4, '播放中当前视频封面不应盖在视频上，只绘制 4 张推荐封面');
assert(r.hits.some((h) => h.act === 'danmaku' && h.key === 'danmaku-toggle'), '播放页缺少弹幕开关目标');
const activeDm = ui._internal.dmLayout(fixtures.danmaku, ui.PBOX.w).filter((c) => c.time <= 83 && 83 <= c.time + c.dur);
assert(activeDm.length > 0 && activeDm.some((c) => r.labels.includes(ui.clean(c.text))),
  '播放中应把当前进度附近的弹幕画到视频上');
// 视频区域目标必须最后注册，避免盖住 ±15 秒按钮。
assert.strictEqual(r.hits[r.hits.length - 1].key, 'play-box');

/* ---------- 详情：播放中，音频叠加通道仍在连接/重试 ---------- */
r = render('detail-audio-pending', detailWith({ playback: pb(fixtures.detail.bvid), audioRouteReady: false }));
assert(r.labels.includes('音频连接中…'), '音频通道未就绪时应显示连接中提示');

/* ---------- 详情：音频输出失败（自动重连耗尽后） ---------- */
r = render('detail-audio-error', detailWith({ playback: pb(fixtures.detail.bvid, { audio: false, audioError: true }) }));
assert(r.labels.includes('音频输出失败，仅播放画面'), '音频失败时应持续提示');

/* ---------- 详情：行驶中暂停 ---------- */
r = render('detail-paused', detailWith({ playback: pb(fixtures.detail.bvid, { phase: 'paused', pausedBy: 'motion', position: 83 }) }));
assert(r.labels.includes('行驶中已暂停，停车后可继续'));
assert(r.labels.includes('继续'));
assert(!r.hits.some((h) => h.key === 'seek-15'), '暂停时不应显示跳转按钮');

/* ---------- 详情：错误 ---------- */
r = render('detail-error', detailWith({ playback: pb(fixtures.detail.bvid, { phase: 'error', message: '该视频没有可用的视频流', audio: false }) }));
assert(r.labels.includes('播放失败'));
assert(r.labels.includes('该视频没有可用的视频流'));
assert(r.labels.includes('重试'));

/* ---------- 扫码登录 ---------- */
const qrState = stateWith({
  tab: 'mine',
  login: { status: 'wait', qrUrl: samples.qrUrl, qrKey: 'k', matrix: QR.encode(Buffer.from(samples.qrUrl, 'utf8'), { ecl: 'M' }), user: null, error: null, busy: false }
});
r = render('mine-qr', qrState);
assert(r.labels.includes('扫码登录'));
assert(r.labels.includes('等待扫码…'));
assert(r.hits.some((h) => h.act === 'refresh'));

/* ---------- 已登录 ---------- */
r = render('mine-user', stateWith({
  tab: 'mine',
  login: { status: 'ok', qrUrl: '', qrKey: '', matrix: null, user: samples.mine, error: null, busy: false },
  logoutArmedUntil: NOW + 1000
}));
assert(hasLabel(r, samples.mine.uname));
assert(r.labels.includes('确认退出？'));
assert(r.hits.some((h) => h.act === 'logout'));

/* ---------- 重启后确认登录中 / 网络不可用 ---------- */
r = render('mine-offline', stateWith({
  tab: 'mine',
  login: { status: 'offline', offline: true, qrUrl: '', qrKey: '', matrix: null, user: samples.mine, error: '网络不可用', busy: false }
}));
assert(r.labels.includes('网络不可用，稍后自动重试确认登录'), '离线时应保留登录资料并提示重试');
assert(r.hits.some((h) => h.act === 'logout'), '离线时仍应显示退出登录');
r = render('mine-checking', stateWith({
  tab: 'mine',
  login: { status: 'checking', qrUrl: '', qrKey: '', matrix: null, user: null, error: null, busy: false }
}));
assert(r.labels.includes('正在确认登录状态…'), '启动确认登录时应显示确认中，而不是二维码');
assert(!r.hits.some((h) => h.key === 'qr'), '确认登录时不应生成二维码');

/* ---------- 加载与错误 ---------- */
const loadingState = stateWith({});
loadingState.lists.popular = { items: [], loading: true, error: null, page: 0, apiPage: 0, at: 0, keyword: '', done: false };
r = render('loading', loadingState);
assert(r.labels.includes('正在加载…'));

const errorState = stateWith({});
errorState.lists.popular = { items: [], loading: false, error: '网络不可用，请检查车机网络与 MGU Store 的 Internet uplink', page: 0, apiPage: 0, at: 0, keyword: '', done: false };
r = render('error', errorState);
assert(r.labels.includes('加载失败'));
assert(hasLabel(r, 'Internet uplink'));
assert(r.hits.some((h) => h.act === 'refresh'));

// 字体清晰度：iDrive 8 上 1600×424 内容区按 1.8 倍映射到 2880×764；中文逻辑字号必须 ≤ 22（设备 39.6px），
// 与 40px 中文图集基本 1:1，避免放大后发虚。字库基础字号必须 ≥ 40。
assert(maxCjkLogical > 0 && maxCjkLogical <= 22, '中文逻辑字号应不超过 22px，实际 ' + maxCjkLogical);
const hudCjk = fonts.get('cjk', 40, '中');
assert(hudCjk && hudCjk.size >= 40, '中文字库基础字号应至少 40px，实际 ' + (hudCjk && hudCjk.size));

/* ---------- 纯函数与 Recorder 视频指令 ---------- */
assert.strictEqual(_internal.cleanTitle('<em class="keyword">科技</em> &amp; 生活'), '科技 & 生活');
assert.strictEqual(_internal.parseDuration('1:02:03'), 3723);
assert.strictEqual(ui.fmtDuration(3723), '1:02:03');
assert.strictEqual(ui.compact(12345), '1.2万');
assert.strictEqual(ui.compact(250000000), '2.5亿');
const signed = _internal.wbiQuery({ bvid: 'BV1xx411c7mD', cid: 1 }, '0123456789abcdef0123456789abcdef', 1700000000000);
assert(/wts=1700000000/.test(signed) && /w_rid=[0-9a-f]{32}$/.test(signed));
assert.strictEqual(ui.clean('科技🎉'), '科技');
assert.strictEqual(ui.clean('𝐃𝐉 科技'), 'DJ 科技');
// 弹幕轨道：真实夹具（533 条滚动弹幕）分配轨道；另用合成条目验证顶部 3 条、底部 2 条轨道上限。
const dmPlan = ui._internal.dmLayout(fixtures.danmaku, ui.PBOX.w);
assert(dmPlan.length > 50 && dmPlan.every((c) => c.lane >= 0 && c.dur > 0 && c.band === 'scroll'), '滚动弹幕布局异常');
const dmMixed = ui._internal.dmLayout([
  { time: 0, mode: 3, text: '顶部一' }, { time: 1, mode: 3, text: '顶部二' }, { time: 2, mode: 3, text: '顶部三' },
  { time: 3, mode: 3, text: '顶部四' }, { time: 0, mode: 2, text: '底部一' }, { time: 1, mode: 2, text: '底部二' },
  { time: 2, mode: 2, text: '底部三' }, { time: 0, mode: 1, text: '滚动一' }
], ui.PBOX.w);
assert.strictEqual(dmMixed.filter((c) => c.band === 'top').length, 3, '顶部弹幕应有 3 条轨道');
assert.strictEqual(dmMixed.filter((c) => c.band === 'bottom').length, 2, '底部弹幕应有 2 条轨道');
assert.strictEqual(dmMixed.filter((c) => c.band === 'scroll').length, 1, '滚动弹幕布局缺失');

const vrec = new Recorder(200, 100);
vrec.video(3, 10, 20, 160, 90, 8);
const vw = vrec.words(), vf = vrec.f;
assert.strictEqual(vw[0], 19, 'VIDEO op 应为 19');
assert.strictEqual(vw.length, 7);
assert.strictEqual(vf[1], 10); assert.strictEqual(vf[2], 20); assert.strictEqual(vf[3], 160); assert.strictEqual(vf[4], 90); assert.strictEqual(vf[5], 8);
assert.strictEqual(vw[6], 3, '视频标识应在第 6 个字');
assert(vrec.videos.has(3));
const vrec2 = new Recorder(200, 100); vrec2.append(vrec);
assert(vrec2.videos.has(3), 'append 应带上视频标识');
vrec.reset(); assert.strictEqual(vrec.videos.size, 0, 'reset 应清空视频标识');

/* ---------- 登录 Cookie 同时写到 ctx.dataDir 与 OAP data/ 镜像，单文件参数兼容 ---------- */
async function testCookiePersistence() {
  const Bili = app('bili.js');
  const dirs = [fs.mkdtempSync(path.join(os.tmpdir(), 'bili-ck1-')), fs.mkdtempSync(path.join(os.tmpdir(), 'bili-ck2-'))];
  try {
    const files = dirs.map((d) => path.join(d, 'cookies.json'));
    const log = { warn: () => {}, info: () => {} };
    const c1 = new Bili.BiliClient({ cookieFile: files[0], cookieFiles: files, log: log });
    c1.jar.set('SESSDATA', 'abc'); c1.jar.set('bili_jct', 'xyz'); c1.save();
    assert(fs.existsSync(files[0]) && fs.existsSync(files[1]), 'Cookie 应同时写到两个位置');
    const c2 = new Bili.BiliClient({ cookieFiles: files, log: log }); c2.load();
    assert(c2.jar.loggedIn() && c2.jar.map.bili_jct === 'xyz', 'Cookie 重新加载失败');
    fs.unlinkSync(files[0]);
    const c3 = new Bili.BiliClient({ cookieFiles: files, log: log }); c3.load();
    assert(c3.jar.loggedIn(), '主位置缺失时应从 OAP data 镜像加载');
    const c4 = new Bili.BiliClient({ cookieFile: files[1], log: log }); c4.load();
    assert(c4.jar.loggedIn(), '旧的单 cookieFile 参数仍应可用');
  } finally {
    dirs.forEach((d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
  }
}

/* ---------- 搜索默认词与联想接口的参数/解析（对照 BLBL 的 SearchApi） ---------- */
async function testSearchApi() {
  const Bili = app('bili.js');
  const c = Object.create(Bili.BiliClient.prototype);
  let seen = null;
  c._call = (host, path, params) => {
    seen = { host: host, path: path, params: params };
    return Promise.resolve({ result: { tag: [{ value: 'techone' }, { value: 'techtwo' }, { value: 'techone' }, { value: '' }] } });
  };
  const sug = await c.suggest('Tech');
  assert(seen && seen.host === 's.search.bilibili.com' && seen.path === '/main/suggest', '联想接口地址不对: ' + JSON.stringify(seen));
  assert.strictEqual(seen.params.term, 'tech', '联想词应转为小写');
  assert.strictEqual(seen.params.suggest_type, 'accurate'); assert.strictEqual(seen.params.sub_type, 'tag');
  assert.deepStrictEqual(sug, ['techone', 'techtwo'], '联想词解析/去重/去空不对: ' + JSON.stringify(sug));
  c._session = async () => {};
  c._signed = async (path, params) => {
    assert.strictEqual(path, '/x/web-interface/wbi/search/default');
    assert.deepStrictEqual(params, {});
    return { data: { show_name: '默认热搜' } };
  };
  assert.strictEqual(await c.searchDefault(), '默认热搜', '默认提示词解析不对');
}

/* ---------- 封面：下载地址、解码、槽位发布与失败回退 ---------- */
function testCovers() {
  const Covers = app('cover.js');
  const file = path.join(__dirname, 'covers', fixtures.popular[0].bvid + '.jpg');
  const img = Covers.decodeCover(fs.readFileSync(file));
  assert.strictEqual(img.width, 480);
  assert.strictEqual(img.height, 270);
  assert.strictEqual(img.data.length, 480 * 270 * 4);
  assert(/^https:\/\//.test(Covers.coverUrl('https://i0.hdslb.com/bfs/archive/x.jpg')));
  assert(/@480w_270h_1c\.jpg$/.test(Covers.coverUrl('https://i0.hdslb.com/bfs/archive/x.jpg')));
  assert.strictEqual(Covers.coverUrl('javascript:alert(1)'), '');
  // 已经是带参数的地址不再重复追加。
  assert.strictEqual(Covers.coverUrl('https://i0.hdslb.com/x.jpg@100w_100h_1c.webp'), 'https://i0.hdslb.com/x.jpg@100w_100h_1c.webp');

  const covers = {}, calls = [], fetched = [];
  let changed = 0;
  const cc = new Covers.CoverCache({
    dataDir: os.tmpdir(), log: { warn: () => {} }, covers: covers,
    setImage: (id, w, h, data) => { calls.push({ id: id, w: w, h: h, n: data.length }); },
    onChange: () => { changed++; },
    fetch: (url) => {
      fetched.push(url);
      if (url.indexOf('fail') >= 0) return Promise.reject(new Error('boom'));
      return Promise.resolve(Buffer.from([1, 2, 3]));
    },
    decode: () => img
  });
  const list = [
    { bvid: fixtures.popular[0].bvid, pic: fixtures.popular[0].pic },
    { bvid: 'BVfailcover', pic: 'https://i0.hdslb.com/fail.jpg' }
  ];
  cc.sync(list);
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        assert(fetched.length === 2, '应抓取两张封面: ' + JSON.stringify(fetched));
        assert(/@480w_270h_1c\.jpg$/.test(fetched[0]), '封面应使用 480×270 缩放地址: ' + fetched[0]);
        assert(calls.length === 1 && calls[0].id === 201 && calls[0].w === 480 && calls[0].h === 270 && calls[0].n === 480 * 270 * 4,
          '封面应注册到 201 号图像槽: ' + JSON.stringify(calls));
        assert(covers[fixtures.popular[0].bvid] && covers[fixtures.popular[0].bvid].ready === true && covers[fixtures.popular[0].bvid].id === 201);
        assert(covers.BVfailcover && covers.BVfailcover.ready === false, '失败的封面应保留占位状态');
        const before = calls.length;
        cc.sync(list);
        assert.strictEqual(calls.length, before, '已就绪的封面不应重复上传');
        assert(changed >= 1, '封面就绪应通知界面重绘');
        resolve();
      } catch (e) { reject(e); }
    }, 60);
  });
}

/* ---------- Kit mgu-render/1 原生像素图像：上传（预乘 RGBA）与 op 18 布局 ---------- */
function testNativeImages() {
  const rec = app('kit/record');
  const { RenderClient, nativeImageOps } = app('kit/renderd');
  const px = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < px.length; i += 4) { px[i] = 200; px[i + 1] = 100; px[i + 2] = 50; px[i + 3] = (i === 0 ? 128 : 255); }
  rec.setImage(77, 4, 4, px);
  const r = new rec.Recorder(1600, 520);
  r.clear('#000000'); r.image(77, 10, 20, 100, 60, 12);
  const src = r.words();
  assert.strictEqual(src[2], 18);
  assert.strictEqual(src[3], 77);
  assert.strictEqual(src[4] >>> 16, 12, '圆角半径应记录在版本号高 16 位');
  const sf = new Float32Array(src.buffer, src.byteOffset, src.length);
  assert.strictEqual(sf[5], 10);   // 记录器内部仍是上游布局：id, ver, x, y, w, h。
  assert.strictEqual(sf[8], 60);
  const out = nativeImageOps(src);
  const f = new Float32Array(out.buffer, out.byteOffset, out.length);
  assert.strictEqual(out[2], 18, '缺少 IMAGE op');
  assert.strictEqual(f[3], 10); assert.strictEqual(f[4], 20);
  assert.strictEqual(f[5], 100); assert.strictEqual(f[6], 60);
  assert.strictEqual(f[7], 12, 'op 18 的圆角半径应在第 6 个字');
  assert.strictEqual(out[8], 77, 'op 18 的图像 id 应在最后');
  assert.strictEqual(src[2], 18, '改写不应破坏记录器原数据');

  // 用真实 RenderClient 的 _ensureImage 生成 IMAGE(10) 消息（不连接渲染器）。
  const cl = Object.create(RenderClient.prototype);
  let sent = null;
  cl.native = true;
  cl.sent = { image: new Map() };
  cl.log = { warn: () => {} };
  cl._imageBuf = (n) => Buffer.allocUnsafe(n);
  cl._write = (b) => { sent = b; return true; };
  cl._ensureImage(77);
  assert(sent, '原生模式应生成 IMAGE 消息');
  assert.strictEqual(sent.readUInt32LE(0), 10, '原生 IMAGE 消息类型应为 10');
  assert.strictEqual(sent.readUInt32LE(4), 12 + 64);
  assert.strictEqual(sent.readUInt32LE(8), 77);
  assert.strictEqual(sent.readUInt32LE(12), 4);
  assert.strictEqual(sent.readUInt32LE(16), 4);
  assert.strictEqual(sent[20], 100, '原生图像应按 alpha 预乘: ' + sent[20]);
  assert.strictEqual(sent[23], 128);
  return Promise.resolve();
}

/* ---------- 本地媒体代理：HTTP 反向代理、Range 透传、主地址失败后回退备用地址 ---------- */
function httpGet(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('aborted', () => reject(new Error('response aborted')));
      res.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('client timeout')));
    req.on('error', reject);
  });
}
function testCdnProxy() {
  return new Promise((resolve, reject) => {
    const hits = [];
    let seenReferer = '', seenRange = '';
    const upstream = http.createServer((req, res) => {
      hits.push(req.url);
      seenReferer = String(req.headers.referer || '');
      seenRange = String(req.headers.range || '');
      if (req.url === '/bad') { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('unavailable'); return; }
      const body = 'hello-media';
      if (req.url === '/stall') {
        // 只送 1 个字节后保持连接：代理应在 stallMs 后从偏移 1 续传到备用地址。
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length) });
        res.write(body.slice(0, 1));
        return;
      }
      if (req.url === '/trunc' || req.url === '/truncrange') {
        const r = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
        if (!r) {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length), 'Connection': 'close' });
          res.write(body.slice(0, 5)); res.end();
        } else {
          const start = Number(r[1]), end = r[2] ? Number(r[2]) : body.length - 1;
          const part = body.slice(start, end + 1);
          res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': String(part.length), 'Content-Range': 'bytes ' + start + '-' + end + '/' + body.length, 'Accept-Ranges': 'bytes', 'Connection': 'close' });
          res.write(part.slice(0, 3)); res.end();
        }
        return;
      }
      if (req.headers.range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range));
        const start = m ? Number(m[1]) : 0, end = m && m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
        const part = body.slice(start, end + 1);
        res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': String(part.length), 'Content-Range': 'bytes ' + start + '-' + end + '/' + body.length, 'Accept-Ranges': 'bytes' });
        res.end(part);
      } else {
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(body.length) });
        res.end(body);
      }
    });
    upstream.on('error', reject);
    upstream.listen(0, '127.0.0.1', () => {
      const up = 'http://127.0.0.1:' + upstream.address().port;
      CdnProxy.start(os.tmpdir(), { warn: () => {} }, {
        video: { urls: [up + '/bad', up + '/ok'], headers: { 'Referer': 'https://www.bilibili.com/video/BVtest', 'User-Agent': 'TestUA' } },
        trunc: { urls: [up + '/trunc', up + '/ok'], headers: {} },
        truncrange: { urls: [up + '/truncrange', up + '/ok'], headers: {} },
        stall: { urls: [up + '/stall', up + '/ok'], headers: {}, stallMs: 120 },
        truncfail: { urls: [up + '/trunc'], headers: {} }
      }).then(async (proxy) => {
        try {
          // 主地址 503 → 自动换备用地址；Range 与 Referer 原样送到上游；返回 206 与片段数据。
          const r = await httpGet(proxy.url('video'), { Range: 'bytes=0-4' });
          assert.strictEqual(r.status, 206, '媒体代理应透传 206: ' + r.status);
          assert.strictEqual(r.body, 'hello', '媒体代理响应体不对: ' + r.body);
          assert.strictEqual(r.headers['content-range'], 'bytes 0-4/11');
          assert.deepStrictEqual(hits, ['/bad', '/ok'], '应先试主地址再回退到备用地址: ' + JSON.stringify(hits));
          assert.strictEqual(seenReferer, 'https://www.bilibili.com/video/BVtest');
          assert.strictEqual(seenRange, 'bytes=0-4');

          // 稳定镜像排序：upos-* 在 PCDN/edge 之前。
          const ordered = CdnProxy.orderUrls([
            'https://xy112x83x35x250xy.mcdn.bilivideo.cn:8082/a',
            'https://lbf119o.edge.mountaintoys.cn:4483/b',
            'https://upos-sz-estgcos.bilivideo.com/c'
          ]);
          assert(ordered[0].indexOf('upos-sz-estgcos') >= 0, '应优先稳定镜像: ' + JSON.stringify(ordered));
          assert(ordered[ordered.length - 1].indexOf('mountaintoys') >= 0, 'PCDN/edge 应排最后: ' + JSON.stringify(ordered));

          // 中途截断（已发送 5 字节，Content-Length 11）：从 bytes=5- 续传到备用地址，客户端仍收到完整 11 字节。
          const tr = await httpGet(proxy.url('trunc'));
          assert.strictEqual(tr.status, 200, '流式续传应保持原状态码: ' + tr.status);
          assert.strictEqual(tr.body, 'hello-media', '中途截断应无缝拼接备用地址: ' + tr.body);
          assert(hits.indexOf('/trunc') >= 0 && hits.lastIndexOf('/ok') > hits.indexOf('/trunc'), '应记录截断后的备用尝试: ' + JSON.stringify(hits));

          // 带 Range 的截断：原始请求 bytes=0-10，第一段只送 3 字节。
          const trr = await httpGet(proxy.url('truncrange'), { Range: 'bytes=0-10' });
          assert.strictEqual(trr.status, 206);
          assert.strictEqual(trr.body, 'hello-media', '带 Range 的截断也应拼接完整: ' + trr.body);
          assert.strictEqual(trr.headers['content-range'], 'bytes 0-10/11');

          // 上游只送 1 字节后停顿：stallMs 到后从偏移 1 续传。
          const st = await httpGet(proxy.url('stall'));
          assert.strictEqual(st.body, 'hello-media', '上游停顿应自动换备用地址续传: ' + st.body);

          // 所有地址都截断时必须是连接错误（不能干净地 EOF，否则解码器会显示“播放结束”）。
          let failed = false;
          try { await httpGet(proxy.url('truncfail')); } catch (e) { failed = true; }
          assert(failed, '全部地址截断时应断开连接而不是正常结束');

          // 未知 token → 404
          const nf = await httpGet('http://127.0.0.1:' + proxy.port + '/media/nope');
          assert.strictEqual(nf.status, 404);
          await proxy.close();
          upstream.close(() => resolve());
        } catch (e) {
          try { await proxy.close(); } catch (e2) { /* ignore */ }
          upstream.close(() => reject(e));
        }
      }, (e) => { try { upstream.close(); } catch (e2) { /* ignore */ } reject(e); });
    });
  });
}

/* ---------- 入口状态机（假客户端 / 假播放器 / 假音频路由） ---------- */
async function testStateMachine() {
  const Module = require('module');
  const origLoad = Module._load;
  const appFile = path.join(root, 'app.js').toLowerCase();
  const calls = [];
  let authed = false, pollState = 'wait', loggedOut = false, navFail = false;
  let speedHandler = null, videoReg = null;
  const user = { isLogin: true, uname: '哔哩哔哩用户', mid: 1, face: '', vip: '大会员' };
  const playerState = { lastPlay: null, state: 'idle', pos: 0, requests: [], sentPlays: 0, mixActive: [] };
  const fakePlayer = {
    send(req) {
      playerState.requests.push(req);
      if (req.op === 'play') {
        playerState.lastPlay = req; playerState.state = 'playing'; playerState.pos = 0; playerState.sentPlays++;
        return Promise.resolve({ ok: true, id: req.id });
      }
      if (req.op === 'status') {
        if (!playerState.lastPlay) return Promise.resolve({ ok: true, id: null, state: 'idle' });
        return Promise.resolve({
          ok: true, id: playerState.lastPlay.id, state: playerState.state, position: playerState.pos, duration: 300,
          width: playerState.lastPlay.decodeWidth, height: playerState.lastPlay.decodeHeight,
          audio: playerState.lastPlay.audioDevice === 'off' ? 'off' : 'on'
        });
      }
      if (req.op === 'audio_probe') {
        return Promise.resolve({ ok: true, active: playerState.mixActive || [], preferred: (playerState.mixActive && playerState.mixActive[0]) || null });
      }
      if (req.op === 'pause') { if (playerState.state === 'playing' || playerState.state === 'loading') playerState.state = 'paused'; return Promise.resolve({ ok: true }); }
      if (req.op === 'resume') { if (playerState.state === 'paused') playerState.state = 'playing'; return Promise.resolve({ ok: true }); }
      if (req.op === 'seek') { playerState.pos = req.to; playerState.state = 'playing'; return Promise.resolve({ ok: true }); }
      if (req.op === 'stop') { playerState.lastPlay = null; playerState.state = 'idle'; return Promise.resolve({ ok: true }); }
      return Promise.resolve({ ok: true });
    }
  };
  const routeState = { connects: 0, disconnects: 0, hold: false, pending: null };
  let proxyRoutes = null;
  function FakeRoute() {
    this.connect = () => {
      routeState.connects++;
      if (routeState.hold) return new Promise((resolve) => { routeState.pending = () => resolve(true); });
      return Promise.resolve(true);
    };
    this.disconnect = () => { routeState.disconnects++; return Promise.resolve(); };
    this.cleanup = () => Promise.resolve();
  }
  const playurls = [];
  const fake = {
    load() { return this; },
    jar: { loggedIn: () => authed },
    async popular(pn) { calls.push('popular:' + pn); return pn === 1 ? fixtures.popular : []; },
    async ranking() { calls.push('ranking'); return fixtures.ranking; },
    async hotSearch() { calls.push('hot'); return fixtures.hot; },
    async searchDefault() { calls.push('search-default'); return fixtures.searchDefault; },
    async suggest(term) { calls.push('suggest:' + term); return fixtures.suggest.items; },
    async search(kw, page) { calls.push('search:' + kw + ':' + page); return page === 1 ? fixtures.search.items : []; },
    async view(bvid) {
      calls.push('view:' + bvid);
      if (bvid === fixtures.detail.bvid) return fixtures.detail;
      const pool = [].concat(fixtures.related || [], fixtures.popular, fixtures.ranking, fixtures.search.items || []);
      const hit = pool.filter((v) => v.bvid === bvid)[0];
      if (!hit) return fixtures.detail;
      // 真实 view 接口会补全 cid；列表检索结果条目本身没有 cid。
      return Object.assign({}, hit, { cid: hit.cid || fixtures.detail.cid });
    },
    async related(bvid) { calls.push('related:' + bvid); await Promise.resolve(); return fixtures.related; },
    async danmaku(cid) { calls.push('danmaku:' + cid); await Promise.resolve(); return fixtures.danmaku; },
    async playurl(bvid, cid, qn) {
      calls.push('playurl:' + bvid + ':' + cid + ':' + qn);
      playurls.push({ bvid: bvid, cid: cid, qn: qn });
      return {
        quality: 64, qualityLabel: '720P 高清', accept: [], isDash: true, timelength: 300000, durl: [],
        video: { id: 64, codecs: 'avc1.64001F', width: 1280, height: 720, bandwidth: 1000, url: 'https://v.example.invalid/video.m4s', backup: [] },
        audio: { id: 30280, codecs: 'mp4a.40.2', width: 0, height: 0, bandwidth: 1000, url: 'https://a.example.invalid/audio.m4s', backup: [] }
      };
    },
    async qrGenerate() { calls.push('qr'); return { url: samples.qrUrl, key: 'qrkey' }; },
    async qrPoll(key) { calls.push('poll'); await Promise.resolve(); return { state: pollState }; },
    async nav() {
      calls.push('nav'); await Promise.resolve();
      if (navFail) { const e = new Error('network EHOSTUNREACH'); e.kind = 'network'; throw e; }
      return authed ? user : { isLogin: false, uname: '', mid: 0, vip: '' };
    },
    logout() { loggedOut = true; authed = false; calls.push('logout'); }
  };
  let impl = null;
  Module._load = function (request, parent) {
    const from = parent && parent.filename ? parent.filename.toLowerCase() : '';
    if (from === appFile && request === './kit/mgu') return { run: (x) => { impl = x; } };
    if (from === appFile && request === './bili') return { BiliClient: function () { return fake; }, UA: 'TestUA' };
    if (from === appFile && request === './player_client') return { PlayerClient: function () { return fakePlayer; }, UNREACHABLE: '播放器组件未运行' };
    if (from === appFile && request === './audio_route') return FakeRoute;
    if (from === appFile && request === './cdn_proxy') return { start: (dir, log, routes) => { proxyRoutes = routes; return Promise.resolve({ url: (id) => 'http://127.0.0.1:45999/media/' + id, close: () => Promise.resolve() }); } };
    if (from === appFile && request === './cover') return { CoverCache: function () { this.sync = () => {}; } };
    return origLoad.apply(this, arguments);
  };
  const realSetTimeout = global.setTimeout, realClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (fn, ms) => { timers.push({ fn: fn, ms: ms, cleared: false }); return timers.length; };
  global.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; };
  const handlers = {};
  let loopFn = null, targets = [], lastLabels = [];
  let openedSettings = 0;
  const noop = () => {};
  const log = { info: noop, warn: noop, error: noop, debug: noop };
  const settings = {
    values: {},
    get(k) { return this.values[k]; },
    set(k, v) { this.values[k] = v; const ls = this._listeners || []; ls.forEach((fn) => fn(k, v)); },
    onChange(fn) { (this._listeners = this._listeners || []).push(fn); }
  };
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-state-'));
  const ctx = {
    log: log, settings: settings, dataDir: stateRoot,
    display: { openSettings: () => { openedSettings++; } },
    ui: { onClick: (id, fn) => { handlers[id] = fn; }, image: () => Promise.resolve() },
    canvas: (w, h) => {
      const cv = new Canvas(w, h);
      targets = [];
      lastLabels = [];
      const origText = cv.text.bind(cv);
      cv.text = (s, x, y, size, color, opts) => { lastLabels.push(String(s)); return origText(s, x, y, size, color, opts); };
      cv.target = (x, y, w2, h2, run, key, r) => { targets.push({ x: x, y: y, w: w2, h: h2, run: run, key: key, r: r }); };
      return cv;
    },
    loop: (name, fps, fn) => { loopFn = fn; },
    video: (id, file) => { videoReg = { id: id, file: file }; },
    videoSupported: () => true,
    signals: {
      watch: (iface, inst, h) => { if (h && h.statusCarSpeed2) speedHandler = h.statusCarSpeed2; return Promise.resolve({ available: true }); },
      proxy: () => Promise.resolve({}), call: () => Promise.resolve({ amError: 'E_OK' })
    },
    onTab: noop, onTap: noop, onTouch: noop, onLayout: noop, onScroll: noop, hideButton: noop,
    settingsRow: noop, controller: { grab: noop, onInput: noop }
  };
  async function flush(n) {
    for (let i = 0; i < (n || 6); i++) await new Promise((r) => setImmediate(r));
  }
  async function frame() { await loopFn(); await flush(2); }
  const key = (k) => targets.find((t) => t.key === k);
  const press = async (k) => { const t = key(k); assert(t, 'no target ' + k + ' in ' + targets.map((x) => x.key).join(',')); t.run(); await flush(); await frame(); };
  async function pressTimer() { const t = timers.filter((x) => !x.cleared).pop(); assert(t, 'no pending timer'); t.cleared = true; t.fn(); await flush(); await frame(); }
  const reqCount = (op) => playerState.requests.filter((x) => x.op === op).length;

  try {
    require(path.join(root, 'app.js'));
    assert(impl && impl.start, 'mgu.run 未捕获');
    await impl.start(ctx);
    await flush(6);
    assert(calls.includes('popular:1'));
    assert(videoReg && videoReg.id === 1 && videoReg.file, '没有登记视频帧文件');
    speedHandler(0);
    await frame();
    assert(key('hero-popular') && key('tab-ranking'), '热门首帧目标缺失');
    assert(key('settings-btn'), '左侧栏缺少设置按钮');
    await press('settings-btn');
    assert.strictEqual(openedSettings, 1, '点击左侧设置没有打开 Kit 设置');

    // 排行 → 搜索 → 热搜 → 结果
    await press('tab-ranking');
    assert(calls.includes('ranking'));
    assert(key('hero-ranking'), '排行页未显示');
    handlers.BTN_TAB(); await flush(); await frame();
    assert(calls.includes('hot'), '切换到搜索页没有取热搜');
    assert(key('hot-0'), '热搜目标缺失');

    // 内置键盘：输入、退格、提交；结果页可回到输入页修改，历史记录可再次搜索。
    assert(key('search-key-A') && key('search-backspace') && key('search-submit'), '搜索页缺少键盘目标');
    await press('search-key-A');
    await press('search-key-B');
    assert(lastLabels.includes('AB'), '键盘输入没有显示在搜索框');
    await press('search-backspace');
    assert(!lastLabels.includes('AB'), '退格没有删掉最后一个字符');
    await press('search-submit');
    assert(calls.includes('search:A:1'), '键盘输入提交后没有发起搜索');
    assert(key('search-edit'), '搜索结果页缺少修改关键词入口');
    await press('search-edit');
    assert(key('search-key-A') && key('hot-0'), '修改关键词没有回到搜索输入页');
    assert(key('search-middle-0'), '修改关键词后没有显示历史匹配');
    await press('search-middle-0');
    assert(calls.filter((c) => c === 'search:A:1').length >= 2, '点击历史匹配没有再次发起搜索');
    assert(key('search-edit'));
    await press('search-edit');
    assert(key('search-key-A'), '从历史匹配再次搜索后没有回到输入页');
    await press('search-clear');
    assert(key('search-history-clear'), '清空输入后应显示清空历史按钮');
    // 输入为空时按搜索：使用服务端默认提示词（BLBL 的 effectiveKeyword 逻辑）。
    await press('search-submit');
    assert(calls.includes('search:' + fixtures.searchDefault + ':1'), '空输入没有使用默认提示词搜索');
    await press('search-edit');
    assert(key('search-key-A'));
    await press('search-clear');

    await press('hot-1');
    assert(calls.some((c) => c.indexOf('search:' + fixtures.hot[1].keyword + ':1') === 0), '点击热搜没有发起搜索');
    assert(key('hero-search'), '搜索结果页未显示');
    const histFile = path.join(stateRoot, 'bilibili_search_history.json');
    const histSaved = JSON.parse(fs.readFileSync(histFile, 'utf8'));
    assert(histSaved.items[0] === fixtures.hot[1].keyword && histSaved.items.indexOf('A') >= 0, '搜索历史没有写入 dataDir: ' + JSON.stringify(histSaved));

    // 打开详情
    await press('hero-search');
    assert(calls.includes('view:' + fixtures.search.items[0].bvid), '打开详情没有取 view');
    assert(key('primary') && key('back-detail') && key('play-box'), '详情页目标缺失');
    assert(calls.includes('related:' + fixtures.search.items[0].bvid), '打开详情没有查询后续推荐');
    assert(calls.some((c) => c.indexOf('danmaku:') === 0), '打开详情没有查询弹幕');
    assert(key('rec-0'), '详情页缺少后续推荐目标');

    // 点击右侧后续推荐打开对应视频，再返回列表重新打开原视频。
    await press('rec-0');
    assert(calls.includes('view:' + fixtures.related[0].bvid), '点击后续推荐没有打开对应视频');
    assert(calls.includes('related:' + fixtures.related[0].bvid), '打开推荐视频后没有刷新后续推荐');
    await press('back-detail');
    assert(key('hero-search'), '推荐视频返回后不在搜索结果');
    await press('hero-search');

    // 播放（默认 native）：由播放器申请车机媒体焦点并直接写 SmartX，不探测手机音乐，也不连接叠加通道。
    const connectsBeforeNoMusic = routeState.connects;
    await press('primary');
    await flush(12); await frame();
    assert.strictEqual(reqCount('play'), 1, '没有向播放器发送 play');
    assert.strictEqual(reqCount('audio_probe'), 0, 'native 模式不应探测 CarPlay / Android Auto 音乐流');
    const p1 = playerState.lastPlay;
    assert.strictEqual(p1.videoUrl, 'http://127.0.0.1:45999/media/video');
    assert.strictEqual(p1.audioUrl, 'http://127.0.0.1:45999/media/audio');
    assert.strictEqual(p1.audioDevice, 'native');
    assert.strictEqual(p1.headers.Referer, 'https://www.bilibili.com/video/' + fixtures.search.items[0].bvid);
    assert(p1.decodeWidth % 2 === 0 && p1.decodeHeight % 2 === 0 && p1.decodeHeight <= 480, '解码尺寸应取偶数且不超过设置高度: ' + p1.decodeWidth + 'x' + p1.decodeHeight);
    assert(!p1.proxy, '媒体代理改走本机 HTTP，播放请求不应再传 proxy 字段');
    const vh = 'https://www.bilibili.com/video/' + fixtures.search.items[0].bvid;
    assert(proxyRoutes && proxyRoutes.video && proxyRoutes.video.urls[0] === 'https://v.example.invalid/video.m4s' &&
      proxyRoutes.video.headers.Referer === vh, '媒体代理未收到视频上游路由/请求头: ' + JSON.stringify(proxyRoutes && proxyRoutes.video));
    assert(proxyRoutes.audio && proxyRoutes.audio.urls[0] === 'https://a.example.invalid/audio.m4s',
      'native 模式应把音频上游交给本地代理');
    assert.strictEqual(proxyRoutes.audio.stallMs, 1500, '音频上游停顿 1.5 秒就应切换备用镜像，早于约 2 秒的缓冲耗尽');
    assert.strictEqual(proxyRoutes.video.stallMs, 9000, '视频上游停顿阈值应保持不变');
    assert.strictEqual(routeState.connects, connectsBeforeNoMusic, '默认 native 不应连接叠加通道');
    assert(lastLabels.indexOf('音频连接中…') < 0, 'native 模式不应显示叠加通道连接提示');
    assert.strictEqual(p1.fps, 24);
    assert.strictEqual(playurls[0].qn, 32, '默认 480P 应请求 qn=32');
    // 状态轮询应把阶段推进到 playing
    await frame();
    assert(key('seek+15') && key('seek-15'), '播放中缺少 ±15 秒按钮');

    // 弹幕开关：切换后写入设置，按钮文字随之变化，再点恢复。
    await press('danmaku-toggle');
    assert.strictEqual(settings.values.danmaku, 'off', '点击弹幕开关应写入设置');
    assert(lastLabels.includes('弹幕 关'), '弹幕关闭后按钮文字未更新');
    await press('danmaku-toggle');
    assert.strictEqual(settings.values.danmaku, 'on', '再次点击应恢复弹幕');
    assert(lastLabels.includes('弹幕 开'), '弹幕开启后按钮文字未更新');

    // 跳转
    await press('seek+15');
    assert(playerState.requests.some((x) => x.op === 'seek' && x.to === 15), '没有发送跳转 15 秒');
    await flush(); await frame();

    // 用户暂停/继续
    await press('primary');
    assert.strictEqual(playerState.state, 'paused', '没有暂停播放器');
    await frame();
    assert(!key('seek+15'), '暂停时不应有跳转按钮');
    await press('primary');
    assert.strictEqual(playerState.state, 'playing', '继续后播放器没有恢复');
    await flush(); await frame();

    // 行驶自动暂停：车速 30 km/h（原始值 × 0.015625，所以 30 km/h = 1920）
    speedHandler(1920); await frame();
    assert.strictEqual(playerState.state, 'paused', '行驶中没有自动暂停');
    assert.strictEqual(key('primary') && ui.primaryLabel({ phase: 'paused', pausedBy: 'motion' }), '继续');
    assert(key('play-box'), '暂停遮罩后仍应有播放区目标');
    let resumes = reqCount('resume');
    await press('primary'); // 行驶中点击继续应被拒绝
    assert.strictEqual(reqCount('resume'), resumes, '行驶中不应发送 resume');
    speedHandler(0); await flush();
    await press('primary');
    assert(reqCount('resume') === resumes + 1, '停车后继续没有发送 resume');
    await flush(); await frame();

    // 关闭车速限制：行驶中不自动暂停，暂停后可在行驶中继续（未启动无信号时同理放行）
    settings.values.speedGate = 'off';
    await frame();
    speedHandler(1920); await flush(); await frame();   // 30 km/h
    assert.strictEqual(playerState.state, 'playing', '关闭车速限制后行驶中不应自动暂停');
    await press('primary');                              // 暂停
    assert.strictEqual(playerState.state, 'paused', '关闭车速限制后暂停失败');
    const resumesOff = reqCount('resume');
    await press('primary');                              // 行驶中继续
    assert.strictEqual(playerState.state, 'playing', '关闭车速限制后行驶中应能继续');
    assert(reqCount('resume') === resumesOff + 1, '关闭车速限制后行驶中没有发送 resume');
    await flush(); await frame();
    settings.values.speedGate = 'on';
    speedHandler(0); await flush(); await frame();

    // 返回列表：停止播放并断开音频通道
    const stopsBefore = reqCount('stop');
    handlers.BTN_BACK(); await flush(8); await frame();
    assert(key('hero-search'), '详情返回后不在搜索结果');
    assert(reqCount('stop') > stopsBefore, '返回时没有停止播放器');
    assert(routeState.disconnects >= 1, '返回时没有断开音频通道');

    // 音频通道连接慢：不阻塞视频开始，界面显示「音频连接中…」；就绪后提示消失。
    settings.values.audio = 'overlay';
    routeState.hold = true;
    await press('hero-search');
    const playsBeforeHold = reqCount('play');
    await press('primary');
    await flush(14); await frame(); await frame();
    assert(reqCount('play') === playsBeforeHold + 1, '音频通道未就绪时视频没有启动');
    assert.strictEqual(playerState.lastPlay.audioDevice, 'smartx:Media_Overlay_Converter_Source_CF_24_MONO', '音频通道未就绪时播放器应已带音频启动');
    assert(typeof routeState.pending === 'function', '后台没有在连接音频通道');
    assert(lastLabels.indexOf('音频连接中…') >= 0, '音频连接中提示缺失: ' + lastLabels.slice(0, 10).join('|'));
    routeState.pending(); routeState.hold = false;
    await flush(4); await frame();
    assert(lastLabels.indexOf('音频连接中…') < 0, '音频通道就绪后提示应消失');
    handlers.BTN_BACK(); await flush(8); await frame();
    assert(key('hero-search'), '第二次返回后不在搜索结果');

    // mix 模式：探测到 CarPlay 音乐流时直接混入音乐流，不建立叠加通道连接，也不显示音频连接中提示。
    settings.values.audio = 'mix';
    playerState.mixActive = ['CarPlayMain_CF_48_STEREO'];
    await press('hero-search');
    const connectsBeforeMix = routeState.connects;
    await press('primary');
    await flush(14); await frame(); await frame();
    assert.strictEqual(playerState.lastPlay.audioDevice, 'mix:CarPlayMain_CF_48_STEREO', 'CarPlay 在播时应混入 CarPlayMain 音乐流');
    assert.strictEqual(routeState.connects, connectsBeforeMix, 'mix 模式不应连接叠加通道');
    assert(lastLabels.indexOf('音频连接中…') < 0, 'mix 模式不应显示音频连接中提示');
    handlers.BTN_BACK(); await flush(8); await frame();
    assert(key('hero-search'), 'mix 流程返回后不在搜索结果');
    playerState.mixActive = [];

    handlers.BTN_BACK(); await flush(); await frame();
    assert(key('hot-0'), '搜索结果按返回应回到热搜');
    handlers.BTN_BACK(); await flush(); await frame();
    assert(key('hero-popular'), '热搜按返回应回到热门');

    // 热门翻页：每页 9 条，第 2 组的第一条应是 fixtures.popular[9]
    handlers.BTN_NEXT(); await flush(); await frame();
    await press('hero-popular');
    assert(calls.includes('view:' + fixtures.popular[9].bvid), '翻页后打开的不是 [9]');
    handlers.BTN_BACK(); await flush(); await frame();
    for (let i = 0; i < 3; i++) { handlers.BTN_NEXT(); await flush(); await frame(); }
    handlers.BTN_NEXT(); await flush(8); await frame();
    assert(calls.includes('popular:2'), '最后一组之后应取第 2 页热门');

    // 扫码登录
    await press('tab-mine');
    assert(calls.includes('qr'), '进入「我的」没有生成二维码');
    assert(key('qr'), '二维码点击目标缺失');
    pollState = 'ok'; authed = true;
    await pressTimer();
    assert(calls.includes('poll'), '没有轮询扫码');
    assert(key('logout'), '登录成功后应显示退出按钮');

    // 登录资料已保存后网络暂时不可用：保留资料并自动重试，不要退回扫码页。
    navFail = true;
    handlers.BTN_REFRESH(); await flush(8); await frame();
    assert(lastLabels.indexOf('网络不可用，稍后自动重试确认登录') >= 0, '离线时应保留登录资料提示: ' + lastLabels.slice(0, 12).join('|'));
    assert(key('logout') && !key('qr'), '离线时不应退回扫码页');
    navFail = false;
    handlers.BTN_REFRESH(); await flush(8); await frame();
    assert(key('logout'), '网络恢复后登录资料应保留');

    // 退出登录需要点两次
    handlers.BTN_BACK(); await flush(); await frame();
    await press('tab-mine');
    await press('logout');
    assert(!loggedOut, '第一次点击就退出了');
    authed = false; pollState = 'wait';
    await press('logout'); await flush(6); await frame();
    assert(loggedOut, '第二次点击没有退出');
    assert(key('qr'), '退出后应重新显示二维码');
    console.log('Bilibili state machine OK');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
    Module._load = origLoad;
    try { fs.rmSync(stateRoot, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
}

/* ---------- 播放器 daemon 集成测试（Windows/Linux 均可，无需车机） ---------- */
function findPython() {
  const cands = [];
  if (process.env.BILIPLAY_PYTHON) cands.push({ cmd: process.env.BILIPLAY_PYTHON, prefix: [] });
  cands.push({ cmd: 'python', prefix: [] }, { cmd: 'python3', prefix: [] }, { cmd: 'py', prefix: ['-3'] });
  for (const c of cands) {
    try {
      const res = cp.spawnSync(c.cmd, c.prefix.concat(['-c', 'import sys; print(sys.version_info[0])']), { timeout: 8000, encoding: 'utf8' });
      if (res.status === 0 && /^3/m.test(String(res.stdout || '').trim())) return c;
    } catch (e) { /* try next */ }
  }
  return null;
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => resolve(port)); });
  });
}
const realDelay = (ms) => new Promise((r) => setTimeout(r, ms));

async function testPlayerDaemon() {
  const py = findPython();
  if (!py) { console.log('Bilibili player daemon test skipped (no Python)'); return; }
  // ID8 原生媒体端口：立体声必须写入 8 声道输出的第 3、4 声道，其余保持静音。
  {
    const alsa = path.join(repoRoot, 'tools', 'bilibili-player', 'alsa_play.py').replace(/\\/g, '/');
    const code = [
      'import importlib.util, struct',
      'spec = importlib.util.spec_from_file_location("alsa_play", ' + JSON.stringify(alsa) + ')',
      'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'out = m.map_native_frames(struct.pack("<4h", 100, -200, 300, -400), 2)',
      'v = struct.unpack("<16h", out)',
      'assert v == (0,0,100,-200,0,0,0,0,0,0,300,-400,0,0,0,0), v',
      'assert len(m.map_native_frames(b"", 0)) == 0',
      'print("native-map-ok")'
    ].join('\n');
    const res = cp.spawnSync(py.cmd, py.prefix.concat(['-c', code]), { timeout: 8000, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, 'native 声道映射测试失败: ' + (res.stderr || res.stdout));
    assert(/native-map-ok/.test(String(res.stdout || '')), 'native 声道映射测试无输出');
  }
  // 自动回退到 mix 时，CarPlay 音乐停止后混音助手应以退出码 6 通知播放器切回 native。
  {
    const alsa = path.join(repoRoot, 'tools', 'bilibili-player', 'alsa_play.py').replace(/\\/g, '/');
    const code = [
      'import os, struct, subprocess, sys, tempfile',
      'script = ' + JSON.stringify(alsa),
      'tmp = tempfile.mkdtemp()',
      'name = b"x_ringBufferReal"',
      'per, num, ch, fmt, ss = 256, 4, 2, 2, 2',
      'off, base = 840, 1024',
      'b = bytearray(base + per * num * ch * ss + 256)',
      'b[100:100 + len(name)] = name',
      'struct.Struct("<9I4Bq").pack_into(b, off, per, num, ch, 0, 0, 0, fmt, ss, 0, 1, 1, 0, 0, base - off - 40)',
      'open(os.path.join(tmp, "smartx_T_p_ringbuffer"), "wb").write(b)',
      'env = dict(os.environ, ICONIX_SHM_DIR=tmp)',
      'p = subprocess.Popen([sys.executable, script, "mix", "T", "24000", "100"], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env)',
      'try:',
      '    rc = p.wait(timeout=5)',
      'except subprocess.TimeoutExpired:',
      '    p.kill(); rc = "timeout"',
      'err = (p.stderr.read() or b"").decode("utf-8", "replace")',
      'assert rc == 6, (rc, err)',
      'assert "music stream idle" in err, err',
      'print("mix-idle-ok")'
    ].join('\n');
    const res = cp.spawnSync(py.cmd, py.prefix.concat(['-c', code]), { timeout: 12000, encoding: 'utf8' });
    assert.strictEqual(res.status, 0, 'mix 空闲退出测试失败: ' + (res.stderr || res.stdout));
    assert(/mix-idle-ok/.test(String(res.stdout || '')), 'mix 空闲退出测试无输出');
  }
  const daemon = path.join(repoRoot, 'tools', 'bilibili-player', 'biliplay.py');
  const fake = path.join(repoRoot, 'tools', 'bilibili-player', 'test_fake_ffmpeg.py');
  const frameFile = path.join(os.tmpdir(), 'bili-test-frame-' + process.pid);
  const statusFile = path.join(os.tmpdir(), 'bili-test-status-' + process.pid + '.json');
  const quote = (s) => '"' + String(s).replace(/"/g, '\\"') + '"';
  const ffmpegCmd = [py.cmd].concat(py.prefix).concat([fake]).map(quote).join(' ');
  const port = await freePort();
  try { fs.unlinkSync(frameFile); } catch (e) { /* ignore */ }
  const child = cp.spawn(py.cmd, py.prefix.concat([daemon, '--tcp', '127.0.0.1:' + port, '--frame', frameFile, '--ffmpeg', ffmpegCmd, '--status', statusFile]), {
    env: Object.assign({}, process.env, { FAKE_FRAMES: '30', FAKE_AUDIO_CHUNKS: '4', PYTHONIOENCODING: 'utf-8', BILIPLAY_AUDIO_RETRIES: '0', BILIPLAY_NODE: path.join(repoRoot, 'no-such-node-for-tests') }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const client = new PlayerClient({ tcp: '127.0.0.1:' + port, log: { warn: () => {} } });
  try {
    let ping = null;
    for (let i = 0; i < 60 && !(ping && ping.ok); i++) {
      await realDelay(100);
      ping = await client.send({ op: 'ping' });
    }
    assert(ping && ping.ok, '播放器服务未启动:\n' + out.slice(-2000));
    assert.strictEqual(typeof ping.ffmpeg, 'boolean');
    const probe = await client.send({ op: 'audio_probe' });
    assert(probe && probe.ok === true && Array.isArray(probe.active), 'audio_probe 失败: ' + JSON.stringify(probe));
    assert.strictEqual(probe.active.length, 0, '测试环境不应检测到 CarPlay 音乐流: ' + JSON.stringify(probe));

    const play = await client.send({
      op: 'play', id: 'test-1', title: 'test', videoUrl: 'https://example.invalid/video', audioUrl: '',
      headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': 'test' }, audioDevice: 'off',
      decodeWidth: 160, decodeHeight: 96, fps: 20, duration: 6, startAt: 0
    });
    assert(play && play.ok, 'play 失败: ' + JSON.stringify(play) + '\n' + out.slice(-1200));
    await realDelay(450);
    let s1 = await client.send({ op: 'status' });
    assert(s1.state === 'playing' || s1.state === 'loading', 'play 后状态异常: ' + JSON.stringify(s1));
    const fsize = 160 * 96 * 3 / 2;
    const hdr = fs.readFileSync(frameFile);
    assert.strictEqual(hdr.length, 64 + 3 * fsize, '帧文件大小不符');
    assert.strictEqual(hdr.readUInt32LE(0), 0x4656474d, '帧文件 magic 不符');
    assert.strictEqual(hdr.readUInt32LE(4), 1);
    assert.strictEqual(hdr.readUInt32LE(8), 160); assert.strictEqual(hdr.readUInt32LE(12), 96);
    assert.strictEqual(hdr.readUInt32LE(24), 3, 'nslot 应为 3');
    assert.strictEqual(hdr.readUInt32LE(28), 1, 'matrix 应为 BT.709');
    assert.strictEqual(hdr.readUInt32LE(32), 0, 'range 应为 limited');
    const seq1 = hdr.readUInt32LE(16), slot1 = hdr.readUInt32LE(20);
    assert(seq1 >= 1 && slot1 < 3, 'seq/slot 无效: ' + seq1 + '/' + slot1);
    assert.strictEqual(hdr[64 + slot1 * fsize], ((seq1 - 1) * 13) % 200 + 16,
      '帧数据与 seq 不一致: seq=' + seq1 + ' slot=' + slot1 + ' status=' + JSON.stringify(s1) + ' bytes=' + hdr.length + '\n' + out.slice(-800));

    await realDelay(400);
    const s2 = await client.send({ op: 'status' });
    assert(s2.position > s1.position, '播放位置没有前进');
    assert.strictEqual(s2.state, 'playing');
    const seq2 = fs.readFileSync(frameFile).readUInt32LE(16);
    assert(seq2 > seq1, '帧序号没有递增');

    // 暂停：位置与帧序号冻结
    assert((await client.send({ op: 'pause' })).ok);
    const p1 = await client.send({ op: 'status' });
    assert.strictEqual(p1.state, 'paused');
    await realDelay(120);
    const pausedSeq = fs.readFileSync(frameFile).readUInt32LE(16);
    await realDelay(300);
    const p2 = await client.send({ op: 'status' });
    assert.strictEqual(p2.state, 'paused');
    assert.strictEqual(fs.readFileSync(frameFile).readUInt32LE(16), pausedSeq, '暂停后仍在写帧');
    assert(Math.abs(p2.position - p1.position) < 0.08, '暂停后位置仍在前进');

    // 继续与跳转
    assert((await client.send({ op: 'resume' })).ok);
    await realDelay(250);
    const r1 = await client.send({ op: 'status' });
    assert.strictEqual(r1.state, 'playing');
    assert((await client.send({ op: 'seek', to: 1.0 })).ok);
    await realDelay(250);
    const sk = await client.send({ op: 'status' });
    assert(sk.position >= 0.95 && sk.position < 2.5, '跳转后的位置不对: ' + sk.position);

    // 30 帧 @20fps = 1.5 秒后自然结束
    let ended = null;
    for (let i = 0; i < 30; i++) { await realDelay(100); ended = await client.send({ op: 'status' }); if (ended.state === 'ended') break; }
    assert.strictEqual(ended.state, 'ended', '播放结束状态未出现: ' + JSON.stringify(ended));

    // 播放请求带 proxy 时，daemon 必须通过环境变量把代理交给 ffmpeg（假 ffmpeg 的 needproxy 检查）。
    const viaProxy = await client.send({
      op: 'play', id: 'proxy-1', videoUrl: 'https://example.invalid/needproxy', audioUrl: '',
      headers: {}, audioDevice: 'off', decodeWidth: 160, decodeHeight: 96, fps: 20, duration: 6, startAt: 0,
      proxy: 'http://127.0.0.1:45999'
    });
    assert(viaProxy && viaProxy.ok, '需要代理的 play 启动失败: ' + JSON.stringify(viaProxy));
    let viaStatus = null;
    for (let i = 0; i < 30; i++) {
      await realDelay(100);
      viaStatus = await client.send({ op: 'status' });
      if (viaStatus.state === 'playing' || viaStatus.state === 'error' || viaStatus.state === 'ended') break;
    }
    assert(viaStatus.state === 'playing' || viaStatus.state === 'ended', 'ffmpeg 没有拿到代理环境变量: ' + JSON.stringify(viaStatus) + '\n' + out.slice(-800));
    assert((await client.send({ op: 'stop' })).ok);

    // mix 模式：视频照常解码；测试环境（Windows）没有 /dev/shm，alsa_play.py mix 会失败 → audio=error，但不影响视频。
    const mixPlay = await client.send({
      op: 'play', id: 'mix-1', videoUrl: 'https://example.invalid/video', audioUrl: 'https://example.invalid/audio',
      headers: {}, audioDevice: 'mix:CarPlayMain_CF_48_STEREO', decodeWidth: 160, decodeHeight: 96, fps: 20, duration: 6, startAt: 0
    });
    assert(mixPlay && mixPlay.ok, 'mix 模式 play 应返回 ok: ' + JSON.stringify(mixPlay));
    let mixStatus = null;
    for (let i = 0; i < 30; i++) {
      await realDelay(100);
      mixStatus = await client.send({ op: 'status' });
      if (mixStatus.audio === 'error' || mixStatus.state === 'ended' || mixStatus.state === 'error') break;
    }
    assert(mixStatus.state === 'playing' || mixStatus.state === 'ended', 'mix 模式音频失败不应影响视频解码: ' + JSON.stringify(mixStatus));
    assert.strictEqual(mixStatus.source, 'mix:CarPlayMain_CF_48_STEREO', '音频源应记录为 CarPlay mix: ' + JSON.stringify(mixStatus));
    assert.strictEqual(mixStatus.audio, 'error', '无 /dev/shm 的测试环境下 mix 音频应报错: ' + JSON.stringify(mixStatus));
    assert((await client.send({ op: 'stop' })).ok);

    // native 模式：测试环境没有车机节点和 ALSA → 音频应报错，但视频照常解码。
    const nativePlay = await client.send({
      op: 'play', id: 'native-1', videoUrl: 'https://example.invalid/video', audioUrl: 'https://example.invalid/audio',
      headers: {}, audioDevice: 'native', decodeWidth: 160, decodeHeight: 96, fps: 20, duration: 6, startAt: 0
    });
    assert(nativePlay && nativePlay.ok, 'native 模式 play 应返回 ok: ' + JSON.stringify(nativePlay));
    let nativeStatus = null;
    for (let i = 0; i < 30; i++) {
      await realDelay(100);
      nativeStatus = await client.send({ op: 'status' });
      if (nativeStatus.audio === 'error' || nativeStatus.state === 'ended' || nativeStatus.state === 'error') break;
    }
    assert(nativeStatus.state === 'playing' || nativeStatus.state === 'ended', 'native 模式音频失败不应影响视频解码: ' + JSON.stringify(nativeStatus));
    assert.strictEqual(nativeStatus.source, 'native', 'native 模式应记录 audio source=native: ' + JSON.stringify(nativeStatus));
    assert.strictEqual(nativeStatus.audio, 'error', '测试环境缺少车机节点时 native 音频应报错: ' + JSON.stringify(nativeStatus));
    assert((await client.send({ op: 'stop' })).ok);

    // 非法尺寸与失败 URL
    const bad = await client.send({ op: 'play', id: 'bad', videoUrl: 'https://example.invalid/v', decodeWidth: 161, decodeHeight: 96, fps: 20 });
    assert(bad && bad.ok === false && /偶数|尺寸/.test(bad.error), '非法尺寸应被拒绝: ' + JSON.stringify(bad));
    const bad2 = await client.send({ op: 'play', id: 'bad2', videoUrl: 'https://example.invalid/fail', decodeWidth: 160, decodeHeight: 96, fps: 20, audioDevice: 'off', duration: 5 });
    assert(bad2 && bad2.ok, '启动失败 URL 的 play 应返回 ok（随后报错）: ' + JSON.stringify(bad2));
    let errStatus = null;
    for (let i = 0; i < 30; i++) { await realDelay(100); errStatus = await client.send({ op: 'status' }); if (errStatus.state === 'error') break; }
    assert.strictEqual(errStatus.state, 'error', 'ffmpeg 失败应使状态变为 error: ' + JSON.stringify(errStatus));
    assert(errStatus.error && errStatus.error.length > 0);
    assert((await client.send({ op: 'stop' })).ok);
    const idle = await client.send({ op: 'status' });
    assert.strictEqual(idle.state, 'idle');
    console.log('Bilibili player daemon OK (python ' + py.cmd + ')');
  } finally {
    client.close();
    try { child.kill(); } catch (e) { /* ignore */ }
    await realDelay(200);
    try { fs.unlinkSync(frameFile); } catch (e) { /* ignore */ }
    try { fs.unlinkSync(statusFile); } catch (e) { /* ignore */ }
  }
}

if (process.argv.includes('--daemon-only')) {
  testPlayerDaemon().then(() => {
    process.exitCode = missing.size ? 1 : 0;
  }).catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; });
} else {
  testCdnProxy().then(() => testCovers()).then(() => testCookiePersistence()).then(() => testSearchApi()).then(() => testNativeImages()).then(() => testStateMachine()).then(() => testPlayerDaemon()).then(() => {
    if (missing.size) {
      console.log('MISSING GLYPHS: ' + Array.from(missing.entries()).map((x) => x[0] + 'x' + x[1]).join(' '));
      process.exitCode = 1;
    } else {
      console.log('Bilibili preview OK: ' + (process.argv.includes('--preview') ? 'previews in dist/bilibili/preview-*.png' : 'no previews written'));
    }
  }).catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; });
}
