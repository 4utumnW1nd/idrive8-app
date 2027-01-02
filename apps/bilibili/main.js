'use strict';
/**
 * 哔哩哔哩车机应用入口。
 *
 * 0.1：热门、排行、热搜搜索、视频详情、扫码登录。
 * 0.2：播放。详情页获取 playurl（DASH 的 AVC 视频流 + 音频流）后：
 *   1. 应用内启动只监听 127.0.0.1 的 HTTP 媒体代理：App 用 Node https（mgu-uplink 租约 DNS）取 B 站 CDN 流
 *      （支持 PCDN 非 443 端口与备用地址回退），ffmpeg 只读本机 http://127.0.0.1:<port>/media/video|audio；
 *   2. 「音频输出」为叠加通道时，通过音频管理器把 1048 叠加音源接到 1024 前排输出；
 *   3. 通过 /run/bilibili-player/ctl.sock 让 root 服务 bilibili-player 用 ffmpeg 解码：
 *      视频帧写入 /dev/shm/mgu-video-bili，由 mgu-render 的视频协议显示；音频经 alsa_play.py 输出到叠加通道。
 * 安全：只有拿到新鲜车速信号且车速 ≤ 0.5 km/h 时才允许开始/恢复视频；行驶中自动暂停，信号丢失按不允许处理。
 */
const path = require('path');
const fs = require('fs');
const qr = require('./kit/qr');
const mgu = require('./kit/mgu');
const UI = require('./ui');
const Bili = require('./bili');
const Player = require('./player_client');
const OverlayRoute = require('./audio_route');
const CdnProxy = require('./cdn_proxy');
const Cover = require('./cover');
const Record = require('./kit/record');

const TABS = ['popular', 'ranking', 'search', 'mine'];
const TTL = { popular: 5 * 60 * 1000, ranking: 10 * 60 * 1000, search: 2 * 60 * 1000, hot: 10 * 60 * 1000 };
const QR_POLL_MS = 2500;
const NOTICE_MS = 4000;
const FRAME_FILE = process.env.BILIPLAY_FRAME || '/dev/shm/mgu-video-bili';
const VIDEO_ID = 1;
const AUDIO_DEVICE = 'smartx:Media_Overlay_Converter_Source_CF_24_MONO';
const SPEED_IFACE = 'de.bmw.infotainment.vehicle.Vehicle2';
const SPEED_FRESH_MS = 8000;
const PLAYER_POLL_MS = 450;
const PLAYER_START_GRACE_MS = 2500;
const QUALITY = { '480': { qn: 32, height: 480 }, '720': { qn: 64, height: 720 }, '1080': { qn: 80, height: 1080 } };

function emptyList() { return { items: [], loading: false, error: null, page: 0, apiPage: 0, at: 0, keyword: '', done: false }; }
function emptyLogin() { return { status: 'idle', qrUrl: '', qrKey: '', matrix: null, user: null, error: null, busy: false, offline: false, lastTry: 0 }; }
function even(n) { n = Math.round(n); return n - (n % 2); }
function pickNum(v, member) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v[member] === 'number') return v[member];
  return null;
}
function friendly(e) {
  if (!e) return '未知错误';
  if (e.kind === 'timeout') return '网络超时，请稍后再试';
  if (e.kind === 'network') return '网络不可用，请检查车机网络与 MGU Store 的 Internet uplink';
  if (e.kind === 'parse') return 'B 站返回了无法识别的数据';
  if (e.code === -412 || e.code === -352) return 'B 站接口限流，请稍后刷新';
  return e.message || '请求失败';
}

mgu.run({
  async start(ctx) {
    const log = ctx.log || console;
    const dataDir = ctx.dataDir || process.cwd();
    // 登录信息写到 ctx.dataDir；车机上再镜像一份到 OAP 应用主目录的 data/（更新应用包时也不容易被替换）。
    const stateDirs = [];
    function addStateDir(d) { if (d && stateDirs.indexOf(d) < 0) stateDirs.push(d); }
    addStateDir(dataDir);
    try {
      const alt = path.resolve(__dirname, '..', '..', 'data');
      if (alt !== dataDir && fs.existsSync(alt)) {
        try { fs.accessSync(alt, fs.constants.W_OK); addStateDir(alt); } catch (e) { /* 只读或不存在时忽略。 */ }
      }
    } catch (e) { /* 忽略。 */ }
    const cookieFiles = stateDirs.map((d) => path.join(d, 'cookies.json'));
    // 搜索历史只写到应用自己的 dataDir（最多 8 条），不需要镜像到 OAP data/。
    const SEARCH_HISTORY_FILE = 'bilibili_search_history.json';
    const SEARCH_MAX = 60;
    function readSearchHistory() {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dataDir, SEARCH_HISTORY_FILE), 'utf8'));
        const arr = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : []);
        return arr.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, SEARCH_MAX)).slice(0, 8);
      } catch (e) { return []; }
    }
    function saveSearchHistory(items) {
      try {
        const f = path.join(dataDir, SEARCH_HISTORY_FILE), tmp = f + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), items: items.slice(0, 8) }), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmp, f);
      } catch (e) { /* 忽略：搜索历史写入失败不影响搜索。 */ }
    }
    function saveProfile(user) {
      const data = JSON.stringify({ savedAt: Date.now(), user: user || null });
      stateDirs.forEach((d) => {
        try {
          const f = path.join(d, 'bilibili_user.json'), tmp = f + '.tmp';
          fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
          fs.renameSync(tmp, f);
        } catch (e) { /* 忽略：下次可重新登录。 */ }
      });
    }
    function readProfile() {
      for (let i = 0; i < stateDirs.length; i++) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(stateDirs[i], 'bilibili_user.json'), 'utf8'));
          if (j && j.user && j.user.uname) return j.user;
        } catch (e) { /* 尝试下一处。 */ }
      }
      return null;
    }
    function removeProfile() {
      stateDirs.forEach((d) => { try { fs.unlinkSync(path.join(d, 'bilibili_user.json')); } catch (e) { /* 忽略。 */ } });
    }
    const client = new Bili.BiliClient({ log: log, dataDir: dataDir, cookieFile: cookieFiles[0], cookieFiles: cookieFiles });
    client.load();
    const player = new Player.PlayerClient({ log: log });
    const route = new OverlayRoute(ctx.signals, log, dataDir);
    Promise.resolve(route.cleanup()).catch(() => {});

    const st = {
      tab: 'popular',
      lists: { popular: emptyList(), ranking: emptyList(), search: emptyList() },
      hot: { items: [], loading: false, error: null, at: 0 },
      searchView: 'hot',
      searchInput: '',
      searchHistory: readSearchHistory(),
      searchDefault: '',
      suggest: { q: '', items: [], loading: false, error: null },
      detail: null,
      related: { bvid: '', items: [], loading: false, error: null },
      danmaku: { bvid: '', cid: 0, items: [], loading: false, error: null },
      danmakuOn: true,
      login: emptyLogin(),
      notice: null,
      logoutArmedUntil: 0,
      playback: null,
      videoSupported: false,
      speedGateOn: true,
      audioRouteReady: false,
      covers: {},
      dirty: true
    };
    // 上次登录的 Cookie + 用户名：重启后先按“已保存登录”显示，网络恢复后确认；
    // 即使确认请求暂时失败，也不会把用户赶回扫码页。
    const savedUser = readProfile();
    const hadCookies = !!(client.jar && client.jar.loggedIn && client.jar.loggedIn());
    if (hadCookies) { st.login.status = 'checking'; if (savedUser) st.login.user = savedUser; }
    log.info('bilibili: dataDir=' + dataDir + (stateDirs.length > 1 ? ' (+' + stateDirs.slice(1).join(',') + ')' : '') +
      ' cookies=' + (hadCookies ? 'loaded' : 'none') + ' profile=' + (savedUser ? 'loaded' : 'none'));
    // 封面：当前页面 5 个可见视频各占一个图像槽；下载/解码失败时界面用渐变占位图。
    const coverCache = new Cover.CoverCache({
      dataDir: dataDir, log: log, covers: st.covers,
      setImage: function (id, w, h, data) { Record.setImage(id, w, h, data); },
      onChange: function () { st.dirty = true; }
    });
    let qrTimer = null;
    let suggestTimer = null;
    let lastDraw = 0;
    let lastPoll = 0, pollBusy = false, playSeq = 0;
    let proxy = null;
    let audioRouteTimer = null;

    function setting(key, def) {
      try {
        const v = ctx.settings && ctx.settings.get ? ctx.settings.get(key) : undefined;
        return v === undefined || v === null ? def : v;
      } catch (e) { return def; }
    }
    st.danmakuOn = String(setting('danmaku', 'on')) === 'on';
    if (ctx.settings && ctx.settings.onChange) {
      try {
        ctx.settings.onChange((key, value) => {
          if (key !== 'danmaku') return;
          st.danmakuOn = String(value) === 'on'; st.dirty = true;
          if (st.danmakuOn && st.detail && st.detail.full && st.detail.full.cid) ensureDanmaku(st.detail.video.bvid, st.detail.full.cid, false);
        });
      } catch (e) { /* 忽略。 */ }
    }
    function markNotice(text) {
      st.notice = { text: String(text || ''), until: Date.now() + NOTICE_MS };
      st.dirty = true;
    }

    /* ---------------- 车速（安全门） ---------------- */
    let speed = null, speedAt = 0;
    function onSpeed(v) {
      const raw = pickNum(v, 'speedVehicleCentreOfGravity');
      if (raw === null || raw === 65535) return;
      speed = Number(raw) * 0.015625;
      speedAt = Date.now();
    }
    if (ctx.signals && typeof ctx.signals.watch === 'function') {
      try {
        Promise.resolve(ctx.signals.watch(SPEED_IFACE, '1', { statusCarSpeed2: onSpeed }, log)).catch((e) => log.warn('bilibili: speed watch: ' + (e && e.message || e)));
      } catch (e) { log.warn('bilibili: speed watch: ' + (e && e.message || e)); }
    }
    function speedFresh() { return speedAt > 0 && Date.now() - speedAt < SPEED_FRESH_MS; }
    // 车速限制默认开启；设置里改为 off 后跳过全部车速检查（未启动无信号、或行驶中都能播放）。
    function speedGateOn() { return String(setting('speedGate', 'on')) !== 'off'; }
    function parked() { return !speedGateOn() || (speedFresh() && speed !== null && speed <= 0.5); }

    /* ---------------- 视频帧登记 ---------------- */
    if (ctx.video) { try { ctx.video(VIDEO_ID, FRAME_FILE); } catch (e) { log.warn('bilibili: video register: ' + (e && e.message || e)); } }

    /* ---------------- 列表 ---------------- */
    async function loadList(kind, force) {
      const list = st.lists[kind];
      if (!list || list.loading) return;
      if (kind === 'search' && !list.keyword) return;
      const ttl = TTL[kind] || 0;
      if (!force && list.items.length && list.at && Date.now() - list.at < ttl) return;
      list.loading = true; list.error = null; list.done = false; st.dirty = true;
      try {
        let items = [];
        if (kind === 'popular') items = await client.popular(1);
        else if (kind === 'ranking') items = await client.ranking();
        else if (kind === 'search') items = await client.search(list.keyword, 1);
        list.items = items; list.page = 0; list.apiPage = 1; list.at = Date.now();
      } catch (e) {
        const msg = friendly(e);
        if (list.items.length) markNotice('刷新失败：' + msg);
        else list.error = msg;
        log.warn('bilibili: ' + kind + ': ' + (e && e.stack || e));
      }
      list.loading = false; st.dirty = true;
    }

    async function loadMore(kind) {
      const list = st.lists[kind];
      if (!list || list.loading) return;
      if (list.error && !list.items.length) { loadList(kind, true); return; }
      if (!list.items.length) return;
      const pages = Math.max(1, Math.ceil(list.items.length / UI.PAGE_SIZE));
      const next = (list.page || 0) + 1;
      if (next < pages) { list.page = next; st.dirty = true; return; }
      if (kind === 'ranking') { list.page = 0; st.dirty = true; return; }
      if (kind === 'search' && list.done) { list.page = 0; st.dirty = true; return; }
      list.loading = true; st.dirty = true;
      try {
        let more = [];
        if (kind === 'popular') more = await client.popular((list.apiPage || 1) + 1);
        else if (kind === 'search') more = await client.search(list.keyword, (list.apiPage || 1) + 1);
        if (!more.length) { list.done = true; list.page = 0; }
        else {
          list.items = list.items.concat(more);
          list.apiPage = (list.apiPage || 1) + 1;
          list.page = next;
        }
      } catch (e) {
        markNotice(friendly(e));
        log.warn('bilibili: more ' + kind + ': ' + (e && e.stack || e));
      }
      list.loading = false; st.dirty = true;
    }

    async function ensureHot(force) {
      if (st.hot.loading) return;
      if (!force && st.hot.items.length && st.hot.at && Date.now() - st.hot.at < TTL.hot) return;
      st.hot.loading = true; st.hot.error = null; st.dirty = true;
      // 与 BLBL 相同：热搜取 12 条，另外取服务端默认提示词；提示词失败不影响热搜。
      const hintP = ((force || !st.searchDefault) && client.searchDefault)
        ? Promise.resolve().then(() => client.searchDefault()).catch((e) => {
          log.warn('bilibili: search default: ' + (e && e.stack || e)); return '';
        })
        : Promise.resolve(null);
      try { st.hot.items = await client.hotSearch(12); st.hot.at = Date.now(); }
      catch (e) { st.hot.error = friendly(e); log.warn('bilibili: hot: ' + (e && e.stack || e)); }
      try { const hint = await hintP; if (hint) st.searchDefault = String(hint).slice(0, SEARCH_MAX); } catch (e) { /* 已在上面记录。 */ }
      st.hot.loading = false; st.dirty = true;
    }

    function turnPage(delta) {
      if (st.detail) return;
      let kind = null;
      if (st.tab === 'popular' || st.tab === 'ranking') kind = st.tab;
      else if (st.tab === 'search' && st.searchView === 'results') kind = 'search';
      if (!kind) return;
      const list = st.lists[kind];
      if (!list || !list.items || !list.items.length) return;
      const pages = Math.max(1, Math.ceil(list.items.length / UI.PAGE_SIZE));
      if (delta > 0) {
        const next = (list.page || 0) + 1;
        if (next < pages) { list.page = next; st.dirty = true; }
        else loadMore(kind);
      } else {
        const next = (list.page || 0) - 1;
        list.page = next >= 0 ? next : pages - 1;
        st.dirty = true;
      }
    }

    function toggleDanmaku() {
      const next = st.danmakuOn ? 'off' : 'on';
      try { if (ctx.settings && ctx.settings.set) ctx.settings.set('danmaku', next); } catch (e) { /* 忽略。 */ }
      st.danmakuOn = next === 'on';
      st.dirty = true;
      if (st.danmakuOn && st.detail && st.detail.full && st.detail.full.cid) {
        ensureDanmaku(st.detail.video.bvid, st.detail.full.cid, false);
      }
    }

    /* ---------------- 搜索 ---------------- */
    function recordSearch(term) {
      term = String(term == null ? '' : term).replace(/\s+/g, ' ').trim().slice(0, SEARCH_MAX);
      if (!term) return;
      st.searchHistory = [term].concat((st.searchHistory || []).filter((x) => x !== term)).slice(0, 8);
      saveSearchHistory(st.searchHistory);
    }

    function cancelSuggest() {
      if (suggestTimer) { clearTimeout(suggestTimer); suggestTimer = null; }
    }

    /** BLBL 的联想逻辑：输入后 200ms 请求一次，只用与当前输入匹配的结果。 */
    function scheduleSuggest(term) {
      cancelSuggest();
      const q = String(term == null ? '' : term).trim();
      if (!q) { st.suggest = { q: '', items: [], loading: false, error: null }; st.dirty = true; return; }
      const want = q.toLowerCase();
      st.suggest = { q: q, items: [], loading: true, error: null };
      st.dirty = true;
      suggestTimer = setTimeout(() => {
        suggestTimer = null;
        if (st.tab !== 'search' || st.searchView !== 'hot' || String(st.searchInput || '').trim().toLowerCase() !== want) return;
        Promise.resolve().then(() => (client.suggest ? client.suggest(want) : [])).then((items) => {
          if (st.tab !== 'search' || st.searchView !== 'hot' || String(st.searchInput || '').trim().toLowerCase() !== want) return;
          const arr = Array.isArray(items) ? items : [];
          st.suggest = {
            q: q, loading: false, error: null,
            items: arr.map((x) => String(x == null ? '' : x).trim()).filter(Boolean).slice(0, 8)
          };
          st.dirty = true;
        }).catch((e) => {
          if (st.tab !== 'search' || st.searchView !== 'hot' || String(st.searchInput || '').trim().toLowerCase() !== want) return;
          st.suggest = { q: q, items: [], loading: false, error: friendly(e) };
          st.dirty = true;
          log.warn('bilibili: suggest: ' + (e && e.stack || e));
        });
      }, 200);
    }

    function openSearchInput() {
      st.tab = 'search'; st.searchView = 'hot'; st.detail = null;
      st.searchInput = (st.lists.search && st.lists.search.keyword) || st.searchInput || '';
      st.dirty = true;
      ensureHot(false);
      scheduleSuggest(st.searchInput);
    }

    function runSearch(raw) {
      let keyword = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      // 与 BLBL 一致：输入为空时用服务端默认提示词作为本次搜索词。
      if (!keyword) keyword = String(st.searchDefault || '').trim();
      keyword = keyword.slice(0, SEARCH_MAX);
      if (!keyword) { markNotice('请输入搜索关键词'); return; }
      cancelSuggest();
      st.tab = 'search'; st.detail = null;
      st.searchInput = keyword; st.searchView = 'results';
      st.suggest = { q: '', items: [], loading: false, error: null };
      recordSearch(keyword);
      const list = st.lists.search;
      list.keyword = keyword; list.items = []; list.error = null; list.page = 0; list.apiPage = 0; list.done = false; list.at = 0;
      st.dirty = true;
      loadList('search', true);
    }

    function searchType(ch) {
      if (!ch) return;
      if ((st.searchInput || '').length >= SEARCH_MAX) { markNotice('关键词最多 60 个字符'); return; }
      st.searchInput = (st.searchInput || '') + ch; st.dirty = true;
      scheduleSuggest(st.searchInput);
    }

    /* ---------------- 详情 ---------------- */
    async function ensureRelated(bvid, force) {
      if (!bvid) return;
      if (!st.detail || !st.detail.video || st.detail.video.bvid !== bvid) return;
      if (!force && st.related && st.related.bvid === bvid) return;
      st.related = { bvid: bvid, items: [], loading: true, error: null };
      st.dirty = true;
      try {
        const items = await client.related(bvid);
        if (!st.detail || !st.detail.video || st.detail.video.bvid !== bvid) return;
        st.related.items = items || [];
      } catch (e) {
        if (st.detail && st.detail.video && st.detail.video.bvid === bvid) st.related.error = friendly(e);
        log.warn('bilibili: related: ' + (e && e.stack || e));
      }
      if (st.detail && st.detail.video && st.detail.video.bvid === bvid) { st.related.loading = false; st.dirty = true; }
    }

    async function ensureDanmaku(bvid, cid, force) {
      if (!bvid || !cid) return;
      if (!st.detail || !st.detail.video || st.detail.video.bvid !== bvid) return;
      if (!force && st.danmaku && st.danmaku.bvid === bvid) return;
      st.danmaku = { bvid: bvid, cid: cid, items: [], loading: true, error: null };
      st.dirty = true;
      try {
        const items = await client.danmaku(cid);
        if (!st.detail || !st.detail.video || st.detail.video.bvid !== bvid) return;
        st.danmaku.items = items || [];
      } catch (e) {
        if (st.detail && st.detail.video && st.detail.video.bvid === bvid) st.danmaku.error = friendly(e);
        log.warn('bilibili: danmaku: ' + (e && e.stack || e));
      }
      if (st.detail && st.detail.video && st.detail.video.bvid === bvid) { st.danmaku.loading = false; st.dirty = true; }
    }

    async function reloadDetail(force) {
      const d = st.detail;
      if (!d) return;
      d.loading = true; d.error = null; st.dirty = true;
      try {
        const full = await client.view(d.video.bvid);
        if (st.detail !== d) return;   // 等待期间用户已返回或打开了另一个视频，不覆盖当前详情。
        if (!full.owner) full.owner = d.video.owner;
        if (!full.tname) full.tname = d.video.tname;
        if (!full.views) full.views = d.video.views;
        d.full = full;
        if (d.video && d.video.bvid) {
          ensureRelated(d.video.bvid, !!force);
          if (st.danmakuOn && full.cid) ensureDanmaku(d.video.bvid, full.cid, !!force);
        }
      } catch (e) {
        d.error = friendly(e);
        log.warn('bilibili: view: ' + (e && e.stack || e));
      }
      d.loading = false; st.dirty = true;
    }

    function openItem(v) {
      if (!v || !v.bvid) return;
      stopQr();
      if (st.playback) stopPlayback();
      st.detail = { video: v, full: null, loading: true, error: null };
      st.related = { bvid: '', items: [], loading: false, error: null };
      st.danmaku = { bvid: '', cid: 0, items: [], loading: false, error: null };
      st.dirty = true;
      ensureRelated(v.bvid, true);
      reloadDetail();
    }

    function openVideo(index) {
      const kind = st.tab === 'search' && st.searchView === 'results' ? 'search' : st.tab;
      const list = st.lists[kind];
      const v = list && list.items && list.items[index];
      if (v) openItem(v);
    }

    function openRelated(bvid) {
      const rel = st.related;
      const v = rel && rel.items && rel.items.filter((x) => x.bvid === bvid)[0];
      if (v) openItem(v);
    }

    /* ---------------- 播放器 ---------------- */
    function currentPlayback() {
      const d = st.detail; if (!d) return null;
      const v = d.video || d.full || {};
      return st.playback && st.playback.bvid === v.bvid ? st.playback : null;
    }

    async function stopPlayback() {
      const pb = st.playback;
      st.playback = null; st.dirty = true;
      stopAudioRouteRetry();
      st.audioRouteReady = false;
      if (pb && pb.token) { try { await player.send({ op: 'stop' }); } catch (e) { /* ignore */ } }
      try { await route.disconnect(); } catch (e) { /* ignore */ }
      await closeProxy();
    }

    async function ensureProxy(routes) {
      await closeProxy();
      const p = await CdnProxy.start(dataDir, log, routes);
      proxy = p;
      return p;
    }
    async function closeProxy() {
      const p = proxy; proxy = null;
      if (p) { try { await p.close(); } catch (e) { /* ignore */ } }
    }

    function stopAudioRouteRetry() {
      if (audioRouteTimer) { clearTimeout(audioRouteTimer); audioRouteTimer = null; }
    }
    /**
     * 音频叠加通道（1048→1024）在实车约需 6 秒才 CS_CONNECTED，个别车机更慢或暂时拒绝。
     * 不阻塞视频开始：先带音频启动播放器，连接在后台等待/重试，就绪后声音自然可听；失败也不影响画面。
     */
    function beginAudioRoute(token) {
      stopAudioRouteRetry();
      const attempt = () => {
        audioRouteTimer = null;
        const pb = st.playback;
        if (!pb || pb.token !== token || !pb.audio) return;
        Promise.resolve().then(() => route.connect(20000)).then((ok) => {
          const cur = st.playback;
          if (!cur || cur.token !== token || !cur.audio) return;
          if (ok) {
            if (!st.audioRouteReady) { st.audioRouteReady = true; st.dirty = true; log.info('bilibili: 音频通道已就绪'); }
            return;
          }
          audioRouteTimer = setTimeout(attempt, 2500);
        }, (e) => {
          const cur = st.playback;
          if (!cur || cur.token !== token || !cur.audio) return;
          log.warn('bilibili: 音频通道连接失败，稍后重试: ' + (e && e.stack || e));
          audioRouteTimer = setTimeout(attempt, 2500);
        });
      };
      attempt();
    }

    async function playVideo() {
      const d = st.detail; if (!d) return;
      const v = d.video || {};
      if (st.playback && st.playback.phase === 'preparing') return;
      const supported = !!(ctx.videoSupported && ctx.videoSupported());
      st.videoSupported = supported;
      if (!supported) {
        st.playback = { bvid: v.bvid, token: 'unsupported-' + Date.now(), phase: 'error', position: 0,
          duration: Number(v.duration) || 0, message: '渲染器不支持视频，需要 mgu-render 0.4.0 或更新版本', audio: false, pausedBy: null, at: Date.now() };
        st.dirty = true; return;
      }
      if (speedGateOn()) {
        if (!speedFresh()) { markNotice('无法读取车速信号，已禁止播放视频（可在设置中关闭「车速限制」）'); return; }
        if (!parked()) { markNotice('车辆行驶中，请停车后再播放视频'); return; }
      }
      if (st.playback) await stopPlayback();
      const token = v.bvid + '-' + (++playSeq);
      st.playback = { bvid: v.bvid, token: token, phase: 'preparing', position: 0, duration: Number(v.duration) || 0,
        message: '正在获取播放地址…', pausedBy: null, audio: false, audioError: false, positionAt: Date.now(), at: Date.now() };
      st.audioRouteReady = false;
      st.dirty = true;
      const t0 = Date.now();
      try {
        if (!d.full) await reloadDetail();
        const full = d.full || v;
        if (!full.cid) throw new Error('缺少视频 cid，无法获取播放地址');
        const q = QUALITY[String(setting('quality', '480'))] || QUALITY['480'];
        const audioPref = String(setting('audio', 'native'));
        // 音乐流探测与 playurl 并行，省掉启动时约 0.6 秒的串行等待。
        let probePromise = null;
        if (audioPref === 'mix') {
          probePromise = player.send({ op: 'audio_probe' }).catch((e) => {
            log.warn('bilibili: audio probe: ' + (e && e.message || e)); return null;
          });
        }
        const pu = await client.playurl(v.bvid, full.cid, q.qn);
        if (!st.playback || st.playback.token !== token) return;
        if (!pu.video || !pu.video.url) throw new Error('该视频没有可用的视频流');
        const srcW = Number(pu.video.width) || 1280, srcH = Number(pu.video.height) || 720;
        let dh = even(Math.min(srcH, q.height)); if (dh < 16) dh = 16;
        let dw = even(srcW * dh / srcH); if (dw < 16) dw = 16;
        if (dh > 2048) dh = 2048;
        if (dw > 2048) dw = 2048;
        // 音频模式：ID8 默认 native，由 root 播放器取得 DynamicMediaPlayer 的媒体焦点并写 SmartX
        // 动态媒体端口，不依赖手机音乐。mix 仍可在有 CarPlay / Android Auto 音乐时手动选用。
        // overlay 保留作旧固件兼容；探测不到音乐流时不再自动回退到它。
        let useAudio = false, mixChannel = null;
        if (audioPref !== 'off' && pu.audio && pu.audio.url) {
          if (audioPref === 'mix') {
            let probe = probePromise ? await probePromise : null;
            if (!st.playback || st.playback.token !== token) return;
            if (probe && probe.ok && probe.preferred && /^[A-Za-z0-9_]+$/.test(String(probe.preferred))) mixChannel = String(probe.preferred);
            if (probe && probe.ok === false) log.warn('bilibili: audio probe failed: ' + (probe.error || 'unknown'));
            useAudio = !!mixChannel;
          } else {
            useAudio = true;
          }
        }
        const audioOn = !!useAudio;
        if (useAudio) {
          st.playback.audio = true;
          if (mixChannel) {
            st.audioRouteReady = true;
            st.playback.message = '正在混入当前音乐流…'; st.dirty = true;
            markNotice('音频将混入当前 ' + (mixChannel.indexOf('CarPlay') >= 0 ? 'CarPlay' : 'Android Auto') + ' 音乐流');
          } else if (audioPref === 'native') {
            st.audioRouteReady = true;
            st.playback.message = '正在申请车机媒体焦点…'; st.dirty = true;
            markNotice('音频将使用车机原生媒体播放（会暂停手机音乐）');
          } else {
            st.playback.message = '正在连接音频通道（约需数秒）…'; st.dirty = true;
            markNotice('正在连接音频通道（约需数秒）…');
            beginAudioRoute(token);
          }
        } else if (audioPref === 'mix' && pu.audio && pu.audio.url) {
          st.playback.audio = false;
          st.playback.message = '未检测到 CarPlay / Android Auto 音乐流';
          markNotice('未检测到正在播放的音乐流；本次仅播放画面（先播放 CarPlay 音乐后再重试，或改选叠加通道）');
        }
        if (!parked()) throw new Error(speedFresh() ? '车辆开始移动，已取消播放' : '车速信号不可用，已取消播放');
        // 本机媒体代理：App 用 Node https（租约 DNS，可访问 PCDN 非 443 端口）取上游流，再以普通 HTTP 给 ffmpeg。
        // 随包 ffmpeg 构建没有 httpproxy 协议，不能通过 -http_proxy 直接访问 HTTPS。
        const vh = { 'Referer': 'https://www.bilibili.com/video/' + v.bvid, 'User-Agent': Bili.UA };
        const routes = { video: { urls: [pu.video.url].concat(pu.video.backup || []), headers: vh, connectMs: 8000, stallMs: 9000 } };
        // 音频的 ALSA/SmartX 缓冲实测约 2 秒：上游停顿 1.5 秒就换备用镜像，避免先把缓冲耗尽成一次断音。
        if (useAudio && pu.audio) routes.audio = { urls: [pu.audio.url].concat(pu.audio.backup || []), headers: vh, connectMs: 8000, stallMs: 1500 };
        let px;
        try { px = await ensureProxy(routes); } catch (e) { throw new Error('无法启动本地媒体代理: ' + (e && e.message || e)); }
        if (!st.playback || st.playback.token !== token) return;
        st.playback.phase = 'starting'; st.playback.message = '正在启动播放器…'; st.playback.audio = audioOn; st.playback.at = Date.now(); st.dirty = true;
        const req = {
          op: 'play', id: token, title: full.title || v.title || '',
          videoUrl: px.url('video'), audioUrl: audioOn ? px.url('audio') : '',
          headers: vh,
          audioDevice: audioOn ? (mixChannel ? 'mix:' + mixChannel : (audioPref === 'native' ? 'native' : AUDIO_DEVICE)) : 'off',
          decodeWidth: dw, decodeHeight: dh, fps: Number(setting('fps', '24')) || 24,
          duration: Number(pu.timelength ? pu.timelength / 1000 : 0) || Number(full.duration) || 0,
          startAt: 0
        };
        const res = await player.send(req);
        if (!st.playback || st.playback.token !== token) return;
        if (!res || !res.ok) throw new Error((res && res.error) || '播放器没有响应');
        st.playback.width = dw; st.playback.height = dh; st.playback.at = Date.now();
        log.info('bilibili: play ' + v.bvid + ' in ' + (Date.now() - t0) + ' ms; audio=' +
          (useAudio ? (mixChannel ? 'mix:' + mixChannel : (audioPref === 'native' ? 'native' : 'overlay')) : 'off'));
      } catch (e) {
        const cur = st.playback;
        if (cur && cur.token === token) {
          cur.phase = 'error'; cur.message = friendly(e); cur.audio = false;
          stopAudioRouteRetry();
          st.audioRouteReady = false;
          try { await player.send({ op: 'stop' }); } catch (e2) { /* ignore */ }
          try { await route.disconnect(); } catch (e2) { /* ignore */ }
          await closeProxy();
        }
        log.warn('bilibili: play: ' + (e && e.stack || e));
      }
      st.dirty = true;
    }

    async function togglePause() {
      const pb = currentPlayback();
      if (!pb) { playVideo(); return; }
      if (pb.phase === 'playing' || pb.phase === 'starting') {
        const res = await player.send({ op: 'pause' });
        if (currentPlayback() !== pb) return;
        if (res && res.ok) { pb.phase = 'paused'; pb.pausedBy = 'user'; pb.message = '已暂停'; }
        else markNotice((res && res.error) || '暂停失败');
        st.dirty = true; return;
      }
      if (pb.phase === 'paused') {
        if (speedGateOn()) {
          if (!speedFresh()) { markNotice('无法读取车速信号，不能继续播放视频（可在设置中关闭「车速限制」）'); return; }
          if (!parked()) { markNotice('车辆行驶中，请停车后继续播放'); return; }
        }
        const res = await player.send({ op: 'resume' });
        if (currentPlayback() !== pb) return;
        if (res && res.ok) { pb.phase = 'playing'; pb.pausedBy = null; pb.message = ''; pb.positionAt = Date.now(); }
        else markNotice((res && res.error) || '恢复播放失败');
        st.dirty = true; return;
      }
      if (pb.phase === 'error' || pb.phase === 'ended') { playVideo(); return; }
    }

    function primaryAction() {
      const pb = currentPlayback();
      if (!pb) { playVideo(); return; }
      if (pb.phase === 'preparing') return;
      if (pb.phase === 'playing' || pb.phase === 'starting' || pb.phase === 'paused') { togglePause(); return; }
      if (pb.phase === 'error' || pb.phase === 'ended') { playVideo(); return; }
    }

    async function seekBy(delta) {
      const pb = currentPlayback();
      if (!pb) return;
      if (pb.phase === 'paused') { markNotice('暂停时不能跳转'); return; }
      if (pb.phase !== 'playing' && pb.phase !== 'starting') return;
      const dur = pb.duration || 0;
      const to = Math.max(0, Math.min(dur > 0 ? dur : 1e9, (pb.position || 0) + delta));
      const prevPhase = pb.phase;
      // 先切到“正在跳转/缓冲”状态：daemon 重启音频/视频的两个 ffmpeg 需要一点时间，
      // 旧版本会在这段时间继续显示上一帧，看起来就像画面卡死。
      pb.phase = 'starting'; pb.position = to; pb.positionAt = Date.now(); pb.message = '正在跳转…'; st.dirty = true;
      const res = await player.send({ op: 'seek', to: to });
      if (currentPlayback() !== pb) return;
      if (res && res.ok) {
        pb.message = '正在跳转…';
      } else if (res && res.unreachable) {
        pb.phase = 'error'; pb.message = res.error || '跳转超时';
        markNotice(res.error || '跳转失败');
      } else {
        pb.phase = prevPhase; pb.message = '';
        markNotice((res && res.error) || '跳转失败');
      }
      st.dirty = true;
    }

    function applyStatus(s, pb) {
      if (s.state === 'playing') {
        if (pb.phase !== 'playing') { pb.phase = 'playing'; pb.message = ''; pb.positionAt = Date.now(); }
      } else if (s.state === 'paused') {
        if (pb.phase !== 'paused') { pb.phase = 'paused'; pb.pausedBy = pb.pausedBy || 'user'; }
      } else if (s.state === 'ended') {
        if (pb.phase !== 'ended') {
          pb.phase = 'ended'; pb.message = '播放结束'; pb.pausedBy = null;
          stopAudioRouteRetry();
          st.audioRouteReady = false;
          route.disconnect().catch(() => {});
          closeProxy();
        }
      } else if (s.state === 'error') {
        if (pb.phase !== 'error') {
          pb.phase = 'error'; pb.message = s.error || '播放器错误'; pb.pausedBy = null;
          stopAudioRouteRetry();
          st.audioRouteReady = false;
          route.disconnect().catch(() => {});
          closeProxy();
        }
      } else if (s.state === 'loading') {
        if (pb.phase !== 'paused') pb.phase = 'starting';
        pb.message = '正在缓冲…';
      } else if (s.state === 'idle') {
        if ((pb.phase === 'starting' || pb.phase === 'playing') && Date.now() - (pb.at || 0) > PLAYER_START_GRACE_MS) {
          pb.phase = 'error'; pb.message = '播放器没有开始播放';
        }
      }
      if (s.audio === 'error' && pb.audio) {
        pb.audio = false; pb.audioError = true; pb.message = '音频输出失败，仅播放画面';
        stopAudioRouteRetry();
        st.audioRouteReady = false;
        route.disconnect().catch(() => {});
      }
      // 之后若跳转/重试让守护进程重新把音频拉起来（status.audio 回到 on），同步恢复应用侧状态。
      if (s.audio === 'on' && (!pb.audio || pb.audioError)) {
        pb.audio = true; pb.audioError = false; pb.message = '';
        const src = String(s.source || '');
        if (src.indexOf('mix:') === 0 || src === 'native') {
          st.audioRouteReady = true;
        } else if (src.indexOf('alsa:') === 0) {
          st.audioRouteReady = false;
          beginAudioRoute(pb.token);
        }
        st.dirty = true;
      }
    }

    async function pollPlayer(force) {
      const pb = currentPlayback();
      if (!pb || pollBusy) return;
      if (!force && Date.now() - lastPoll < PLAYER_POLL_MS) return;
      lastPoll = Date.now(); pollBusy = true;
      try {
        const s = await player.send({ op: 'status' });
        const cur = currentPlayback();
        if (!cur || cur.token !== pb.token) return;
        if (!s || !s.ok) {
          if (s && s.unreachable) { cur.phase = 'error'; cur.message = s.error || Player.UNREACHABLE; }
          return;
        }
        if (String(s.id || '') !== cur.token) return;
        cur.position = Number(s.position) || 0;
        cur.positionAt = Date.now();
        if (Number(s.duration)) cur.duration = Number(s.duration);
        if (s.width) cur.width = s.width;
        if (s.height) cur.height = s.height;
        applyStatus(s, cur);
      } catch (e) { /* 下一次轮询重试 */ }
      finally { pollBusy = false; st.dirty = true; }
    }

    function motionCheck() {
      const pb = currentPlayback();
      if (!pb || parked()) return;
      if (pb.phase === 'playing') {
        pb.phase = 'paused'; pb.pausedBy = 'motion'; pb.message = '行驶中已暂停，停车后可继续';
        markNotice('车辆行驶中，视频已暂停；停车后可继续');
        player.send({ op: 'pause' });
        st.dirty = true;
      } else if (pb.phase === 'starting') {
        pb.phase = 'error'; pb.message = speedFresh() ? '车辆开始移动，播放已取消；停车后请重新点击播放' : '车速信号不可用，播放已取消';
        stopAudioRouteRetry();
        st.audioRouteReady = false;
        st.dirty = true;
        player.send({ op: 'stop' });
        route.disconnect().catch(() => {});
        closeProxy();
      }
    }

    /* ---------------- 栏目 ---------------- */
    function switchTab(tab) {
      if (TABS.indexOf(tab) < 0) return;
      // 已在搜索结果页时再点顶部「搜索」标签，回到输入页修改关键词。
      if (tab === 'search' && st.tab === 'search' && !st.detail && st.searchView === 'results') { openSearchInput(); return; }
      if (tab !== 'search') cancelSuggest();
      if (st.playback) stopPlayback();
      st.tab = tab; st.detail = null; st.dirty = true;
      stopQr();
      if (tab === 'popular' || tab === 'ranking') loadList(tab, false);
      else if (tab === 'search') {
        st.searchView = 'hot';
        st.searchInput = (st.lists.search && st.lists.search.keyword) || st.searchInput || '';
        ensureHot(false);
        scheduleSuggest(st.searchInput);
      } else if (tab === 'mine') enterMine();
    }

    /* ---------------- 登录 ---------------- */
    function stopQr() { if (qrTimer) { clearTimeout(qrTimer); qrTimer = null; } }
    function scheduleQr(ms) { stopQr(); qrTimer = setTimeout(pollQr, ms || QR_POLL_MS); }

    async function startQr() {
      stopQr();
      const L = st.login;
      L.qrUrl = ''; L.qrKey = ''; L.matrix = null; L.error = null;
      if (L.status !== 'loading') { L.status = 'loading'; st.dirty = true; }
      try {
        const g = await client.qrGenerate();
        if (st.login !== L) return;
        L.qrUrl = g.url; L.qrKey = g.key;
        try { L.matrix = qr.encode(Buffer.from(g.url, 'utf8'), { ecl: 'M' }); }
        catch (e) { L.matrix = qr.encode(Buffer.from(g.url, 'utf8'), { ecl: 'L' }); }
        L.status = 'wait';
        scheduleQr();
      } catch (e) {
        L.status = 'error'; L.error = friendly(e);
        log.warn('bilibili: qr generate: ' + (e && e.stack || e));
      }
      st.dirty = true;
    }

    async function pollQr() {
      qrTimer = null;
      const L = st.login;
      if (!L.qrKey || (L.status !== 'wait' && L.status !== 'scan')) return;
      if (st.tab !== 'mine' || st.detail) return;
      try {
        const r = await client.qrPoll(L.qrKey);
        if (r.state === 'ok') {
          L.status = 'ok'; L.matrix = null; L.qrUrl = ''; L.qrKey = ''; st.dirty = true;
          const nav = await client.nav();
          if (nav.isLogin) {
            L.user = nav; L.status = 'ok'; L.offline = false; L.error = null;
            saveProfile(nav);
            if (client.save) { try { client.save(); } catch (e) { /* 忽略。 */ } }
            markNotice('登录成功：' + nav.uname);
          }
          else { L.status = 'error'; L.error = '登录状态确认失败，请点击二维码重试'; }
          st.dirty = true; return;
        }
        if (r.state === 'expired') { L.status = 'expired'; L.matrix = null; st.dirty = true; return; }
        if (r.state === 'scan') { L.status = 'scan'; st.dirty = true; }
        if (r.state === 'error') { L.status = 'error'; L.error = r.message || '登录失败'; st.dirty = true; return; }
        scheduleQr();
      } catch (e) {
        L.error = friendly(e);
        if (client.jar && client.jar.loggedIn && client.jar.loggedIn()) { L.status = 'offline'; L.offline = true; }
        else L.status = 'error';
        log.warn('bilibili: qr poll: ' + (e && e.stack || e));
        st.dirty = true;
      }
    }

    async function ensureLogin(forceQr) {
      const L = st.login;
      if (L.busy) return;
      L.busy = true; L.lastTry = Date.now(); st.dirty = true;
      const had = !!(client.jar && client.jar.loggedIn && client.jar.loggedIn());
      try {
        const nav = await client.nav();
        if (nav.isLogin) {
          L.user = nav; L.status = 'ok'; L.offline = false; L.error = null;
          L.matrix = null; L.qrUrl = ''; L.qrKey = ''; stopQr();
          saveProfile(nav);
          if (client.save) { try { client.save(); } catch (e) { /* 忽略。 */ } }
        }
        else {
          L.user = null; L.offline = false; L.status = 'idle';
          if (had && client.logout) { try { client.logout(); } catch (e) { /* 忽略。 */ } }
          removeProfile();
          await startQr();
        }
      } catch (e) {
        L.error = friendly(e);
        if (had || L.user) {
          // 网络暂时不可用时保留已保存的登录状态，界面显示资料并自动重试；不要退回扫码页。
          L.status = 'offline'; L.offline = true;
          log.warn('bilibili: login check offline: ' + (e && e.stack || e));
        } else {
          L.status = 'error';
          log.warn('bilibili: login check: ' + (e && e.stack || e));
        }
      }
      L.busy = false; st.dirty = true;
    }

    function enterMine() {
      const L = st.login;
      st.dirty = true;
      if (L.status === 'wait' || L.status === 'scan') { scheduleQr(100); return; }
      if (L.user && L.status === 'ok') return;
      if (L.status === 'loading' || L.busy) return;
      ensureLogin();
    }

    function logout(now) {
      if (st.logoutArmedUntil && st.logoutArmedUntil > now) {
        client.logout();
        removeProfile();
        st.logoutArmedUntil = 0;
        st.login = emptyLogin();
        markNotice('已退出登录');
        ensureLogin(true);
      } else {
        st.logoutArmedUntil = now + 4000;
        markNotice('再次点击「退出登录」确认');
        st.dirty = true;
      }
    }

    /* ---------------- 动作 ---------------- */
    function refresh() {
      if (st.detail) { reloadDetail(true); return; }
      if (st.tab === 'popular' || st.tab === 'ranking') loadList(st.tab, true);
      else if (st.tab === 'search') {
        if (st.searchView === 'results') loadList('search', true); else ensureHot(true);
      } else if (st.tab === 'mine') {
        const L = st.login;
        if (L.user) L.status = 'checking'; else L.status = 'idle';
        ensureLogin(true);
      }
    }

    function back() {
      if (st.detail) { stopPlayback(); st.detail = null; st.dirty = true; return; }
      if (st.tab === 'search' && st.searchView === 'results') {
        st.searchView = 'hot';
        st.searchInput = st.lists.search.keyword || st.searchInput || '';
        st.dirty = true; ensureHot(false); scheduleSuggest(st.searchInput); return;
      }
      if (st.tab !== 'popular') { switchTab('popular'); return; }
    }

    /** 左侧栏「设置」：复用 Kit 的 BTN_SETTINGS 处理器（设置面板或 HMI 设置页）。 */
    function openSettings() {
      try {
        if (ctx.display && typeof ctx.display.openSettings === 'function') { ctx.display.openSettings(); return; }
        if (ctx.ui && typeof ctx.ui.open === 'function') { ctx.ui.open('SETTINGS'); return; }
      } catch (e) { log.warn('bilibili: settings: ' + (e && e.stack || e)); }
    }

    function onHit(h) {
      if (!h) return;
      if (h.act === 'tab') switchTab(h.tab);
      else if (h.act === 'open') openVideo(h.index);
      else if (h.act === 'open-related') openRelated(h.bvid);
      else if (h.act === 'page') turnPage(h.delta);
      else if (h.act === 'danmaku') toggleDanmaku();
      else if (h.act === 'search') runSearch(h.keyword);
      else if (h.act === 'search-key') searchType(h.ch);
      else if (h.act === 'search-space') searchType(' ');
      else if (h.act === 'search-backspace') { if (st.searchInput) { st.searchInput = st.searchInput.slice(0, -1); st.dirty = true; scheduleSuggest(st.searchInput); } }
      else if (h.act === 'search-clear') { st.searchInput = ''; st.dirty = true; scheduleSuggest(''); }
      else if (h.act === 'search-submit') runSearch(st.searchInput);
      else if (h.act === 'search-edit') openSearchInput();
      else if (h.act === 'search-history-clear') { st.searchHistory = []; saveSearchHistory(st.searchHistory); st.dirty = true; }
      else if (h.act === 'settings') openSettings();
      else if (h.act === 'refresh') refresh();
      else if (h.act === 'back') back();
      else if (h.act === 'primary') primaryAction();
      else if (h.act === 'seek') seekBy(h.delta);
      else if (h.act === 'logout') logout(Date.now());
    }

    if (ctx.ui && ctx.ui.onClick) {
      ctx.ui.onClick('BTN_NEXT', () => {
        turnPage(1);
      });
      ctx.ui.onClick('BTN_REFRESH', refresh);
      ctx.ui.onClick('BTN_BACK', back);
      ctx.ui.onClick('BTN_TAB', () => switchTab(TABS[(TABS.indexOf(st.tab) + 1) % TABS.length]));
    }
    /* ---------------- 绘制循环 ---------------- */
    ctx.loop('MAIN', 10, () => {
      const now = Date.now();
      const sup = !!(ctx.videoSupported && ctx.videoSupported());
      if (sup !== st.videoSupported) { st.videoSupported = sup; st.dirty = true; }
      const gate = speedGateOn();
      if (gate !== st.speedGateOn) { st.speedGateOn = gate; st.dirty = true; }
      if (st.playback) { pollPlayer(false); motionCheck(); }
      coverCache.sync(UI.visibleCovers(st));
      const LG = st.login;
      if (st.tab === 'mine' && !st.detail && (LG.status === 'checking' || LG.status === 'offline') &&
        !LG.busy && now - (LG.lastTry || 0) > 5000) ensureLogin();
      // 播放中且弹幕可见时以约 22 fps 重绘，让滚动弹幕平滑移动；其余情况仍按 450ms/900ms 保活。
      const dmAnimate = !!(st.detail && st.playback && st.playback.phase === 'playing' && st.danmakuOn !== false &&
        st.danmaku && st.danmaku.items && st.danmaku.items.length);
      const interval = st.playback ? (dmAnimate ? 45 : 450) : 900;
      if (!st.dirty && now - lastDraw < interval) return undefined;
      const cv = ctx.canvas(UI.W, UI.H);
      if (cv.clear) cv.clear(UI.C.bg);
      UI.draw(cv, st, now);
      const hs = UI.hits(st, now);
      for (let i = 0; i < hs.length; i++) {
        const h = hs[i];
        cv.target(h.x, h.y, h.w, h.h, () => onHit(h), h.key, h.r);
      }
      st.dirty = false; lastDraw = now;
      return ctx.ui.image('MAIN_GFX', cv);
    });

    loadList('popular', true);
    log.info('bilibili: 前台已启动');
  },
  background() { /* 本阶段不需要后台服务。 */ }
});
