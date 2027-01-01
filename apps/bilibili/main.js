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
function emptyLogin() { return { status: 'idle', qrUrl: '', qrKey: '', matrix: null, user: null, error: null, busy: false }; }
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
    const client = new Bili.BiliClient({ log: log, dataDir: dataDir, cookieFile: path.join(dataDir, 'cookies.json') });
    client.load();
    const player = new Player.PlayerClient({ log: log });
    const route = new OverlayRoute(ctx.signals, log, dataDir);
    Promise.resolve(route.cleanup()).catch(() => {});

    const st = {
      tab: 'popular',
      lists: { popular: emptyList(), ranking: emptyList(), search: emptyList() },
      hot: { items: [], loading: false, error: null, at: 0 },
      searchView: 'hot',
      detail: null,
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
    // 封面：当前页面 5 个可见视频各占一个图像槽；下载/解码失败时界面用渐变占位图。
    const coverCache = new Cover.CoverCache({
      dataDir: dataDir, log: log, covers: st.covers,
      setImage: function (id, w, h, data) { Record.setImage(id, w, h, data); },
      onChange: function () { st.dirty = true; }
    });
    let qrTimer = null;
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
      const pages = Math.max(1, Math.ceil(list.items.length / 5));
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
      try { st.hot.items = await client.hotSearch(10); st.hot.at = Date.now(); }
      catch (e) { st.hot.error = friendly(e); log.warn('bilibili: hot: ' + (e && e.stack || e)); }
      st.hot.loading = false; st.dirty = true;
    }

    /* ---------------- 详情 ---------------- */
    async function reloadDetail() {
      const d = st.detail;
      if (!d) return;
      d.loading = true; d.error = null; st.dirty = true;
      try {
        const full = await client.view(d.video.bvid);
        if (!full.owner) full.owner = d.video.owner;
        if (!full.tname) full.tname = d.video.tname;
        if (!full.views) full.views = d.video.views;
        d.full = full;
      } catch (e) {
        d.error = friendly(e);
        log.warn('bilibili: view: ' + (e && e.stack || e));
      }
      d.loading = false; st.dirty = true;
    }

    function openVideo(index) {
      const kind = st.tab === 'search' && st.searchView === 'results' ? 'search' : st.tab;
      const list = st.lists[kind];
      const v = list && list.items && list.items[index];
      if (!v) return;
      stopQr();
      if (st.playback) stopPlayback();
      st.detail = { video: v, full: null, loading: true, error: null };
      st.dirty = true;
      reloadDetail();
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
        message: '正在获取播放地址…', pausedBy: null, audio: false, at: Date.now() };
      st.audioRouteReady = false;
      st.dirty = true;
      try {
        if (!d.full) await reloadDetail();
        const full = d.full || v;
        if (!full.cid) throw new Error('缺少视频 cid，无法获取播放地址');
        const q = QUALITY[String(setting('quality', '480'))] || QUALITY['480'];
        const pu = await client.playurl(v.bvid, full.cid, q.qn);
        if (!st.playback || st.playback.token !== token) return;
        if (!pu.video || !pu.video.url) throw new Error('该视频没有可用的视频流');
        const srcW = Number(pu.video.width) || 1280, srcH = Number(pu.video.height) || 720;
        let dh = even(Math.min(srcH, q.height)); if (dh < 16) dh = 16;
        let dw = even(srcW * dh / srcH); if (dw < 16) dw = 16;
        if (dh > 2048) dh = 2048;
        if (dw > 2048) dw = 2048;
        // 音频模式：默认 mix（混入正在播放的 CarPlay / Android Auto 音乐流，48 kHz 立体声效果，不压低音乐）。
        // 探测不到活动音乐流时回退叠加通道（24 kHz 单声道，走音频管理器 1048→1024）；overlay 设置则直接走叠加通道。
        const audioPref = String(setting('audio', 'mix'));
        let useAudio = false, mixChannel = null;
        if (audioPref !== 'off' && pu.audio && pu.audio.url) {
          useAudio = true;
          if (audioPref === 'mix') {
            let probe = null;
            try { probe = await player.send({ op: 'audio_probe' }); } catch (e) { log.warn('bilibili: audio probe: ' + (e && e.message || e)); }
            if (!st.playback || st.playback.token !== token) return;
            if (probe && probe.ok && probe.preferred && /^[A-Za-z0-9_]+$/.test(String(probe.preferred))) mixChannel = String(probe.preferred);
          }
        }
        const audioOn = !!useAudio;
        if (useAudio) {
          st.playback.audio = true;
          if (mixChannel) {
            st.audioRouteReady = true;
            st.playback.message = '正在混入当前音乐流…'; st.dirty = true;
            markNotice('音频将混入当前 ' + (mixChannel.indexOf('CarPlay') >= 0 ? 'CarPlay' : 'Android Auto') + ' 音乐流');
          } else {
            st.playback.message = '正在连接音频通道（约需数秒）…'; st.dirty = true;
            markNotice(audioPref === 'mix' ? '未检测到正在播放的音乐流，改用叠加通道' : '正在连接音频通道（约需数秒）…');
            beginAudioRoute(token);
          }
        }
        if (!parked()) throw new Error(speedFresh() ? '车辆开始移动，已取消播放' : '车速信号不可用，已取消播放');
        // 本机媒体代理：App 用 Node https（租约 DNS，可访问 PCDN 非 443 端口）取上游流，再以普通 HTTP 给 ffmpeg。
        // 随包 ffmpeg 构建没有 httpproxy 协议，不能通过 -http_proxy 直接访问 HTTPS。
        const vh = { 'Referer': 'https://www.bilibili.com/video/' + v.bvid, 'User-Agent': Bili.UA };
        const routes = { video: { urls: [pu.video.url].concat(pu.video.backup || []), headers: vh } };
        if (useAudio && pu.audio) routes.audio = { urls: [pu.audio.url].concat(pu.audio.backup || []), headers: vh };
        let px;
        try { px = await ensureProxy(routes); } catch (e) { throw new Error('无法启动本地媒体代理: ' + (e && e.message || e)); }
        if (!st.playback || st.playback.token !== token) return;
        st.playback.phase = 'starting'; st.playback.message = '正在启动播放器…'; st.playback.audio = audioOn; st.playback.at = Date.now(); st.dirty = true;
        const req = {
          op: 'play', id: token, title: full.title || v.title || '',
          videoUrl: px.url('video'), audioUrl: audioOn ? px.url('audio') : '',
          headers: vh,
          audioDevice: audioOn ? (mixChannel ? 'mix:' + mixChannel : AUDIO_DEVICE) : 'off',
          decodeWidth: dw, decodeHeight: dh, fps: Number(setting('fps', '24')) || 24,
          duration: Number(pu.timelength ? pu.timelength / 1000 : 0) || Number(full.duration) || 0,
          startAt: 0
        };
        const res = await player.send(req);
        if (!st.playback || st.playback.token !== token) return;
        if (!res || !res.ok) throw new Error((res && res.error) || '播放器没有响应');
        st.playback.width = dw; st.playback.height = dh; st.playback.at = Date.now();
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
        if (res && res.ok) { pb.phase = 'playing'; pb.pausedBy = null; pb.message = ''; }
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
      const res = await player.send({ op: 'seek', to: to });
      if (currentPlayback() !== pb) return;
      if (res && res.ok) { pb.position = to; pb.phase = 'starting'; pb.message = '正在跳转…'; }
      else markNotice((res && res.error) || '跳转失败');
      st.dirty = true;
    }

    function applyStatus(s, pb) {
      if (s.state === 'playing') {
        if (pb.phase !== 'playing') { pb.phase = 'playing'; pb.message = ''; }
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
        pb.audio = false; pb.message = '音频输出失败，仅播放画面';
        stopAudioRouteRetry();
        st.audioRouteReady = false;
        route.disconnect().catch(() => {});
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
      if (st.playback) stopPlayback();
      st.tab = tab; st.detail = null; st.dirty = true;
      stopQr();
      if (tab === 'popular' || tab === 'ranking') loadList(tab, false);
      else if (tab === 'search') {
        if (st.searchView === 'results' && st.lists.search.keyword) loadList('search', false);
        else ensureHot(false);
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
          if (nav.isLogin) { L.user = nav; L.status = 'ok'; markNotice('登录成功：' + nav.uname); }
          else { L.status = 'error'; L.error = '登录状态确认失败，请点击二维码重试'; }
          st.dirty = true; return;
        }
        if (r.state === 'expired') { L.status = 'expired'; L.matrix = null; st.dirty = true; return; }
        if (r.state === 'scan') { L.status = 'scan'; st.dirty = true; }
        if (r.state === 'error') { L.status = 'error'; L.error = r.message || '登录失败'; st.dirty = true; return; }
        scheduleQr();
      } catch (e) {
        L.status = 'error'; L.error = friendly(e);
        log.warn('bilibili: qr poll: ' + (e && e.stack || e));
        st.dirty = true;
      }
    }

    async function ensureLogin(forceQr) {
      const L = st.login;
      if (L.busy) return;
      L.busy = true; st.dirty = true;
      try {
        const nav = await client.nav();
        if (nav.isLogin) { L.user = nav; L.status = 'ok'; L.matrix = null; L.qrUrl = ''; L.qrKey = ''; stopQr(); }
        else {
          L.user = null;
          const needQr = forceQr || L.status === 'idle' || L.status === 'ok' || L.status === 'expired' || L.status === 'error';
          if (needQr) await startQr();
        }
      } catch (e) { L.status = 'error'; L.error = friendly(e); log.warn('bilibili: login check: ' + (e && e.stack || e)); }
      L.busy = false; st.dirty = true;
    }

    function enterMine() {
      const L = st.login;
      st.dirty = true;
      if (L.user) return;
      if (L.status === 'wait' || L.status === 'scan') { scheduleQr(100); return; }
      if (L.status === 'loading' || L.busy) return;
      ensureLogin();
    }

    function logout(now) {
      if (st.logoutArmedUntil && st.logoutArmedUntil > now) {
        client.logout();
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
      if (st.detail) { reloadDetail(); return; }
      if (st.tab === 'popular' || st.tab === 'ranking') loadList(st.tab, true);
      else if (st.tab === 'search') {
        if (st.searchView === 'results') loadList('search', true); else ensureHot(true);
      } else if (st.tab === 'mine') {
        const L = st.login;
        if (L.user) { L.user = null; L.status = 'idle'; }
        ensureLogin(true);
      }
    }

    function back() {
      if (st.detail) { stopPlayback(); st.detail = null; st.dirty = true; return; }
      if (st.tab === 'search' && st.searchView === 'results') { st.searchView = 'hot'; st.dirty = true; ensureHot(false); return; }
      if (st.tab !== 'popular') { switchTab('popular'); return; }
    }

    function onHit(h) {
      if (!h) return;
      if (h.act === 'tab') switchTab(h.tab);
      else if (h.act === 'open') openVideo(h.index);
      else if (h.act === 'search') {
        const list = st.lists.search;
        list.keyword = h.keyword; list.items = []; list.error = null; list.page = 0; list.apiPage = 0; list.done = false; list.at = 0;
        st.searchView = 'results'; st.tab = 'search'; st.detail = null;
        stopQr();
        loadList('search', true);
      } else if (h.act === 'refresh') refresh();
      else if (h.act === 'back') back();
      else if (h.act === 'primary') primaryAction();
      else if (h.act === 'seek') seekBy(h.delta);
      else if (h.act === 'logout') logout(Date.now());
    }

    if (ctx.ui && ctx.ui.onClick) {
      ctx.ui.onClick('BTN_NEXT', () => {
        if (st.detail) return;
        if (st.tab === 'popular' || st.tab === 'ranking') loadMore(st.tab);
        else if (st.tab === 'search' && st.searchView === 'results') loadMore('search');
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
      const interval = st.playback ? 450 : 900;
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
