'use strict';
// 在加载 Kit 之前设置。否则 GPU 渲染器控制屏幕时，Kit 会接管 iDrive 旋钮，旋转会切换按钮焦点，无法调节音乐音量。页面通过触摸操作。
process.env.MGU_NO_GRAB = '1';
/*
 * 模拟声浪是面向 MGU Store 的应用，使用 idrive7-apps Kit 和 mgu.run 格式。
 * 应用通过 vehicle_feed.js 读取车辆数据，由 audio_link.js 发给音频服务。ui.js 负责绘制，与电脑端模拟器共用。
 * 播放操作包括旋钮调音量、按下切换音色，以及页面按钮和设置。
 * 以 root 身份运行的 iconix-audiod 生成音频并写入 SmartX 通道。服务请求输出时，应用通过 car_route.js 请求 BMW 音频管理器将对应音源接入扬声器。可在设置中选择音频路由，方便在车上逐一测试。
 * Kit 调用参考 idrive7-apps 的 mgu.js、record.js、display.js、signals.js 和 apps/redline/main.js。
 */
const os = require('os');
const mgu = require('./kit/mgu');
const Profiles = require('./profiles');
const UI = require('./ui');
const AudioLink = require('./audio_link');
const VehicleFeed = require('./vehicle_feed');
const CarRoute = require('./car_route');
const Diagnose = require('./diagnose');
const Clock = require('./clock');
const Demo = require('./demo');

const VERSION = '1.4.8'; // 音频服务协议与最低版本要求。Kit 顶栏在「设置」旁有独立的「声浪」选项卡，可退出设置并返回声浪页。
const TAB_INFO = { tabs: ['Sound'], sel: 0, badges: [] };
// 实车上音频管理器约需 6 秒才能进入可听的 CS_CONNECTED 状态。收到车辆唤醒后的首批数据就提前连接，发动机运行期间及停机后短时间内维持连接，避免每次启动或暂停后丢失前几秒声音。
const ROUTE_KEEP_MS = 120000;  // 收到最后一次播放、发动机运行或车辆唤醒信号后，保持音频连接的时长。
const BMW_SHOW_MS = 1800;      // 最后一次转动旋钮后，继续给 BMW 音量条留出显示区域的时长。
const WAKE_GAP_MS = 300000;    // 超过这个时长没有收到车况数据，视为车机已休眠。
const DEFAULTS = {
  enabled: true, profile: Profiles.DEFAULT, volume: 80, intensity: 70, overrunLevel: 0, overrunTone: 'crisp', overrunPattern: 'series', shiftLevel: 0, sport: false,
  muteParked: false, duck: true, knobMusic: true, radio: true, knobComp: 1, followMode: true, narrow: false, speedVol: 4, startSound: true, bassDb: 0, bark: 100, loadSource: 'auto', route: 'auto', knobCal: 'off', bmwVolume: true, maxTorque: 400, carIdle: 800, carRedline: 4800
};

function setting(settings, key) {
  let v;
  try { v = settings && settings.get ? settings.get(key) : undefined; } catch (e) { v = undefined; }
  return v === undefined || v === null ? DEFAULTS[key] : v;
}
function num(v, d) { const n = Number(v); return isFinite(n) ? n : d; }
function bool(v) { return v === true || v === 'true' || v === 1 || v === '1'; }

// ---------------------------------------------------------------------------
// 核心流程将车况发送给音频服务。每个进程只运行一份，前台和自动启动的后台共用，关闭页面后仍可播放。
// ---------------------------------------------------------------------------
let core = null;

function startCore(host) {
  if (core) return core;
  const log = host.log || console;
  const settings = host.settings;

  // 只在设置变化时读取并缓存，避免每帧或每次转速更新时读文件。
  let parkedMute = false;
  let driveMode = null;      // 驾驶模式取值为 eco、comfort、sport、sportplus。
  let last = null;
  let feedCfg = null, synthCfgCache = null, uiCfg = null;
  let effRoute = CarRoute.DEFAULT_ROUTE;   // 当前音频路由。自动模式可切换，见 CarRoute.pick。
  let volPreview = null;     // 滑块拖动期间的音量（0～100），松手后再保存。
  let demo = null;           // 试听：脚本化驾驶的样本列表、当前索引与定时器。

  const refresh = () => {
    const g = k => setting(settings, k);
    feedCfg = {
      loadSource: String(g('loadSource')),
      maxTorque: num(g('maxTorque'), 400),
      carIdle: num(g('carIdle'), 800)
    };
    synthCfgCache = {
      enabled: (bool(g('enabled')) && !parkedMute) || !!demo,
      profile: Profiles.ids.indexOf(String(g('profile'))) >= 0 ? String(g('profile')) : Profiles.DEFAULT,
      volume: Math.min(100, volPreview != null ? volPreview : num(g('volume'), 80)) / 100,
      intensity: num(g('intensity'), 70) / 100,
      overrunLevel: num(g('overrunLevel'), 0), shiftLevel: num(g('shiftLevel'), 0),
      overrunTone: String(g('overrunTone')), overrunPattern: String(g('overrunPattern')),
      sport: bool(g('sport')),
      carIdle: feedCfg.carIdle,
      carRedline: num(g('carRedline'), 4800),
      route: CarRoute.setting(String(g('route'))) ? String(g('route')) : 'auto',
      device: 'auto',
      duck: false,
      mode: bool(g('followMode')) ? driveMode : null,
      speedVol: num(g('speedVol'), 4),
      startSound: bool(g('startSound')),
      bassDb: num(g('bassDb'), 0),
      barkPct: num(g('bark'), 100) / 100
    };
    // 传给音频服务的设备名，指向当前路由的 SmartX 通道。
    const rt = CarRoute.route(effRoute);
    // 让音频服务检测 CarPlay 或 Android Auto 是否正在播放音乐。
    synthCfgCache.mixProbe = synthCfgCache.route === 'auto' ? CarRoute.MIX_CHANNELS : [];
    synthCfgCache.device = rt.device;
    synthCfgCache.steady = String(g('knobCal')) === 'on' && feed.speed() < 1;
    uiCfg = { parked: parkedMute && bool(g('enabled')), muteParked: bool(g('muteParked')), duck: bool(g('duck')), wide: !bool(g('narrow')), knobMusic: bool(g('knobMusic')), radio: bool(g('radio')), knobComp: num(g('knobComp'), 1), cal: String(g('knobCal')) };
  };

  const link = new AudioLink(log, VERSION);
  const feed = new VehicleFeed(host.signals, log, () => feedCfg);
  refresh();
  const synthCfg = () => synthCfgCache;
  let ducked = false, held = true;   // held 表示通道暂时不可听，例如连接中、已断开或正在转动旋钮，此时淡出。
  let outDb = 0;             // 旋钮音量补偿，见 CarRoute.compDb。
  const pushCfg = () => {
    refresh(); synthCfgCache.outDb = outDb; synthCfgCache.duck = ducked; synthCfgCache.hold = held; link.configure(synthCfgCache);
    if (core) { core.route.setDuck(uiCfg.duck); core.route.setKnob(uiCfg.knobMusic); core.route.setRadio(uiCfg.radio); core.route.setComp(uiCfg.knobComp); calMode(); }
  };
  // 音量校准时播放稳定音，使用加减按钮校准当前车机音量下的模拟声浪。
  let calOn = false;
  const setSetting = (k, v) => { try { settings.set(k, v); } catch (e) { log.warn('iconix: settings.set ' + k + ': ' + e.message); } };
  const calMode = () => {
    if (uiCfg.cal === 'reset') { core.route.resetCurve(); log.info('iconix: Abgleich zurückgesetzt'); uiCfg.cal = 'off'; setSetting('knobCal', 'off'); }
    const on = uiCfg.cal === 'on';
    if (on && !calOn) { calAnchor = false; lastActivity = Clock.now(); }
    calOn = on;
  };
  let calAnchor = false;
  let lastActivity = 0, lastData = 0, pendingTest = 0;

  // 在 QR 日志和音频诊断中记录车机启动到应用、转速、音频路由和声音就绪的时间。
  const marks = [];
  const mark = (name, text) => {
    if (marks.some(x => x.name === name)) return;
    const x = { name, text, up: Math.round(os.uptime()) };
    marks.push(x);
    log.info('iconix: Start: ' + text + ' ' + x.up + ' s nach dem Hochfahren');
  };
  mark('app', 'App (' + String((host.app && host.app.startReason) || '?') + ')');

  feed.on('sample', s => {
    const now = Clock.now();
    if (!lastData) mark('data', 'erste Drehzahl (' + Math.round(s.rpm) + ')');
    // 首批唤醒数据或发动机正在运行时，提前准备音频路由。
    if (now - lastData > WAKE_GAP_MS || s.rpm > 300) lastActivity = now;
    lastData = now;
    last = s;
    if (!demo) link.params(s);
    const shouldMute = uiCfg.muteParked && s.speed < 0.5;
    if (shouldMute !== parkedMute) { parkedMute = shouldMute; pushCfg(); }
  });

  // 启用声浪随驾驶模式变化后，节能模式较轻，运动模式较激进。
  feed.on('mode', m => { driveMode = m; log.info('iconix: Fahrmodus ' + m); pushCfg(); });

  pushCfg();
  link.connect();
  feed.start();

  // 从车机唤醒起，发动机运行或请求输出时维持音频管理器连接，见 ROUTE_KEEP_MS。
  const route = new CarRoute(host.signals, log, host.dataDir);
  let switching = null;
  const wantRoute = () => bool(setting(settings, 'enabled')) && lastActivity > 0 && Clock.now() - lastActivity < ROUTE_KEEP_MS;
  // 根据通道能否播放淡入或淡出，处理连接中、断开和旋钮调整。
  const syncRouteHold = () => {
    if (switching) return;
    const nextHold = !route.audible();
    if (held === nextHold) return;
    held = nextHold;
    synthCfgCache.hold = held;
    link.configure(synthCfgCache);
  };
  route.onChange = syncRouteHold;
  setInterval(() => {
    const ds = link.connected ? link.daemonStatus : null;
    const now = Clock.now();
    if (calOn) {
      lastActivity = now;
      if (!calAnchor && route.compVol !== null) { calAnchor = true; route.calStart(); }
      // 车辆开始行驶时退出校准。
      if (feed.speed() > 3) { uiCfg.cal = 'off'; setSetting('knobCal', 'off'); pushCfg(); }
    }
    if (link.connected) mark('daemon', 'Audio-Dienst verbunden');
    if (route.audible()) mark('route', 'Tonweg hörbar');
    if (ds && ds.playing) mark('play', 'Ton läuft' + (ds.openMs > 3000 ? ' (Kanal öffnete erst nach ' + Math.round(ds.openMs / 1000) + ' s)' : ''));
    if (ds && (ds.wants || ds.playing || ds.opening) && last && last.rpm > 100) lastActivity = now;
    const next = route.pick(synthCfgCache.route, ds && ds.mix, ds && ds.device === CarRoute.route(effRoute).device ? ds.error : null);
    // 切换路由前先淡出。
    if (next !== effRoute && !switching) {
      const apply = () => {
        switching = null;
        effRoute = next;
        route.want(effRoute, wantRoute());
        held = !route.audible();
        pushCfg();
      };
      if (ds && ds.playing && !held) { held = true; synthCfgCache.hold = true; link.configure(synthCfgCache); switching = setTimeout(apply, 200); }
      else apply();
    }
    if (!switching) {
      route.want(effRoute, wantRoute());
      syncRouteHold();
    }
    // 通话、导航播报和泊车提示音出现时降低声浪，由 CarRoute 监控音频管理器。
    if (route.ducked !== ducked) { ducked = route.ducked; synthCfgCache.duck = ducked; link.configure(synthCfgCache); }
    // 等待中的试听在通道可听时开始，最长等 10 秒。
    if (pendingTest && (route.audible() || now - pendingTest > 10000)) { pendingTest = 0; startDemo(); }
  }, 500);
  route.setDuck(uiCfg.duck);
  route.setKnob(uiCfg.knobMusic);
  route.setRadio(uiCfg.radio);
  // 转动旋钮时立即补偿模拟声浪音量，尽量保持听感一致。
  route.onComp = db => { if (db === outDb) return; outDb = db; synthCfgCache.outDb = db; link.configure(synthCfgCache); };
  route.setComp(uiCfg.knobComp);
  // 重启后结束此前遗留的校准状态。
  if (uiCfg.cal !== 'off') { setSetting('knobCal', 'off'); pushCfg(); }
  route.start();
  // 平台因更新或关机退出应用时释放音频路由。
  if (host.app && typeof host.app.on === 'function') host.app.on('shutdown', () => { if (demo) clearInterval(demo.timer); route.stop(); });
  log.info('iconix: Kern gestartet, Version ' + ((host.spec && host.spec.version) || VERSION) + ', Tonweg ' + synthCfgCache.route);

  // 试听循环，每秒 20 次把脚本化驾驶的样本交给 AudioLink。样本先经过 VehicleFeed 的实车事件识别，
  // 之后走与实车相同的 setParams、synth 音效和输出通道，避免固定扫频与实车规则脱节。
  const demoTick = () => {
    if (!demo) return;
    if (demo.index >= demo.list.length) {
      clearInterval(demo.timer);
      demo = null;
      lastActivity = Clock.now();
      pushCfg();
      return;
    }
    const s = demo.list[demo.index++];
    s.at = Clock.now();
    demo.current = s;
    lastActivity = Clock.now();
    link.params(s);
  };
  const startDemo = () => {
    if (demo) { clearInterval(demo.timer); demo = null; }
    const list = Demo.samples({
      loadSource: feedCfg.loadSource, maxTorque: feedCfg.maxTorque, carIdle: feedCfg.carIdle,
      carRedline: num(setting(settings, 'carRedline'), 4800)
    });
    demo = { list: list, index: 0, timer: null, current: null };
    lastActivity = Clock.now();
    pushCfg();                 // 试听期间临时启用声音，不修改已保存的开关。
    demoTick();
    if (demo) demo.timer = setInterval(demoTick, Demo.TICK_MS);
  };
  // 试听时立即申请路由。若通道正在连接，待可听后再开始播放。
  const test = () => { lastActivity = Clock.now(); if (route.audible()) startDemo(); else pendingTest = Clock.now(); };
  // 拖动滑块时即时预览音量，避免每步都写入设置文件。
  const previewVolume = v => {
    if (v === volPreview) return;
    const prev = volPreview;
    volPreview = v;
    // 预览与最终保存的值相同，无需重复发送。
    if (v == null && prev === num(setting(settings, 'volume'), 80)) return;
    pushCfg();
  };
  const cal = () => (calOn ? { vol: route.compVol, db: route.compVol === null ? 0 : route.curveAt(route.compVol), off: !uiCfg.knobComp } : null);
  core = { link, feed, route, pushCfg, cal, calAdjust: d => route.calAdjust(d), synthCfg, test, previewVolume, ui: () => uiCfg, last: () => last, demo: () => (demo && demo.current) || null, speed: () => feed.speed(),
    marks,
    diag: () => Diagnose.build({ connected: link.connected, waiting: link.waiting(), why: link.why(), ds: link.connected ? link.daemonStatus : null, version: VERSION, outdated: outdated(link),
      rpm: last ? last.rpm : null, rpmAge: last ? Clock.now() - last.at : 0, src: last ? last.src : null, gear: last ? last.gear : null, speed: feed.speed(), enabled: bool(setting(settings, 'enabled')), volume: synthCfgCache.volume, route: route.info(), marks }) };
  return core;
}

// ---------------------------------------------------------------------------
// 图形适配器将 ui.js 的绘图调用转给 kit/runtime/record.js，已与 idrive7-apps 对照。
// fillRect、roundRect 使用位置和尺寸。text 使用基线坐标，选项含 font、align、literal。
// arc 使用角度，从 12 点方向开始顺时针绘制。颜色格式为 #rrggbb。
// Kit 字体自 1.1.1 支持德语变音字母、ß 和引号，见 kit/tools/bake_german.py。
// ---------------------------------------------------------------------------
const kitGfx = require('./graphics');


/** 按数字逐段比较版本号，判断 a 是否小于 b，例如 1.0.4。 */
function olderVersion(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** 若只更新了应用，旧版音频服务可能不认识新增音色，此时显示更新提示。 */
function outdated(link) {
  const ds = link.connected ? link.daemonStatus : null;
  return ds && ds.version && olderVersion(String(ds.version), VERSION) ? String(ds.version) : '';
}

// 路由与服务状态变化时才生成新的状态栏对象。
let audioCache = { key: '', val: null };
function audioStatus(c) {
  const l = c.link, ds = l.connected ? l.daemonStatus : null, r = c.route.short(), old = outdated(l);
  const routeReady = c.route.audible();
  const svc = !l.connected ? (l.waiting() ? 'verbinde …' : l.why()) : !ds ? 'verbunden' : ds.error ? ds.error : (!routeReady || ds.opening) ? 'öffnet Kanal' : ds.playing ? 'spielt' : 'bereit';
  const ok = l.connected && routeReady && !(ds && ds.error);
  const key = svc + '|' + ok + '|' + r + '|' + old;
  if (key !== audioCache.key) {
    audioCache = { key, val: old ? { ok: false, text: 'Sound Drive Audio ' + old + ' veraltet – bitte auf ' + VERSION + ' aktualisieren' }
      : !l.connected ? { ok: false, text: 'Audio-Dienst: ' + svc } : { ok, text: r + ' · ' + svc } };
  }
  return audioCache.val;
}

// 诊断内容按页面宽度换行，每行约 64 字符。
function wrapLines(lines, width) {
  const W = width || 64;
  const out = [];
  lines.forEach(l => {
    let s = String(l);
    while (s.length > W) {
      const cut = Math.max(s.lastIndexOf(', ', W), s.lastIndexOf(' ', W));
      const i = cut > 20 ? cut + 1 : W;
      out.push(s.slice(0, i));
      s = '   ' + s.slice(i).replace(/^\s+/, '');
    }
    out.push(s);
  });
  return out;
}

mgu.run({
  // app.json 中启用 autostart 后，车机启动即在后台运行。仅启动数据转发和音频路由，之后打开前台时由 start() 复用。
  // kit/runtime/mgu.js 提供的 bg 包含 app、log、settings、signals、spec、dataDir。
  background(bg) { return startCore(bg); },
  async start(ctx) {
    const c = startCore(ctx);
    const log = ctx.log || console;
    const get = k => setting(ctx.settings, k);
    // settings.set 会调用 onChange 并触发 pushCfg，只有缺少 onChange 时才手动发送，避免发送两次。
    const hasOnChange = !!(ctx.settings && ctx.settings.onChange);
    const set = (k, v) => {
      try { ctx.settings.set(k, v); } catch (e) { log.warn('iconix: settings.set ' + k + ': ' + e.message); }
      if (!hasOnChange) c.pushCfg();
    };

    if (hasOnChange) ctx.settings.onChange(() => c.pushCfg());

    const nextProfile = () => set('profile', Profiles.next(String(get('profile')), 1));
    const changeVolume = steps => {
      if (c.cal()) { c.calAdjust(steps); return; }
      const v = Math.max(0, Math.min(100, Math.round((num(get('volume'), 80) + steps * 5) / 5) * 5));
      set('volume', v);
    };

    // 按钮由 app.json 定义。
    ctx.ui.onClick('BTN_PROFILE', nextProfile);
    // Kit 接管屏幕时，通过页面按钮切换音色，由顶栏进入设置。底栏移除「切换声浪」，为「音频诊断」腾出宽度。
    if (ctx.hideButton) { ctx.hideButton('BTN_PROFILE'); ctx.hideButton('BTN_MUTE'); }
    ctx.ui.onClick('BTN_MUTE', () => set('enabled', !bool(get('enabled'))));
    ctx.ui.onClick('BTN_TEST', () => c.test());
    // 切换音频诊断。先显示概况，技术详情异步读取音频管理器和服务状态，也可从 QR 日志查看。
    let menu = false, diag = null, routeLines = [];
    const diagText = () => {
      const ds = c.link.connected && c.link.daemonStatus;
      const failure = ds && (ds.error || ds.lastFailure);
      const lines = failure ? ['Audio: ' + failure] : [];
      // 即使还没有触发过音效，也显示回火/换挡识别的当前状态，便于判断卡在哪一项条件。
      try { lines.push(c.feed.trace()); } catch (e) { /* 忽略诊断异常。 */ }
      // 仅实车数据路径填充这些记录，试听扫频不会写入。
      for (const fx of ds && ds.driveEffects || []) {
        lines.push('Drive FX: ' + fx.type + ' / ' + (fx.source || '--') + ' / D' + (fx.gear || '--') +
          ' / ' + Math.round(fx.rpm) + ' rpm / load ' + Math.round(fx.load * 100) + '%');
        if (Number.isFinite(fx.shiftRpm) && Number.isFinite(fx.shiftDrop))
          lines.push('Shift RPM: ' + fx.shiftRpm + ' / drop ' + fx.shiftDrop + ' rpm');
        const preset = fx.type === 'overrun' ? fx.tone + ' / ' + fx.pattern + ' / ' : '';
        lines.push('FX: ' + preset + 'level ' + fx.level + ' / ' +
          (fx.accepted ? fx.pulses + ' pulses' : 'not triggered'));
      }
      return wrapLines(lines.concat(c.link.daemonDiag || ['(Dienst wird abgefragt …)'],
        routeLines.length ? routeLines : ['(Audiomanager wird abgefragt …)'],
        'Start: ' + c.marks.map(x => x.text + ' ' + x.up + ' s').join(' · ') + ' (nach dem Hochfahren)'), c.ui().wide ? 100 : 64);
    };
    const refreshDiag = d => { if (d && diag === d) d.lines = diagText(); };
    const openDiag = () => {
      menu = false;
      const d = diag = { model: c.diag(), at: Clock.now(), details: false, lines: [], page: 0 };
      d.lines = diagText();
      c.link.diagnose();
      c.route.diagLines().then(l => { routeLines = l; refreshDiag(d); }, e => { routeLines = ['Audiomanager: ' + e]; refreshDiag(d); });
    };
    ctx.ui.onClick('BTN_DIAG', () => { if (diag) diag = null; else openDiag(); });
    c.link.on('diag', () => refreshDiag(diag));

    // 可操作区域（音色按钮、音量加减、静音）的几何参数来自 ui.js。
    const act = h => {
      if (h.act === 'menu') menu = true;
      else if (h.act === 'back') menu = false;
      else if (h.act === 'profile') { set('profile', h.arg); menu = false; }
      else if (h.act === 'intensity' || h.act === 'overrunTone' || h.act === 'overrunPattern') set(h.act, h.arg);
      else if (h.act === 'vol') changeVolume(h.arg);
      else if (h.act === 'mute') set('enabled', !bool(get('enabled')));
      else if (h.act === 'diagMode' && diag) { diag.details = !diag.details; diag.page = 0; refreshDiag(diag); }
      else if (h.act === 'diagNext' && diag) diag.page++;
      else if (h.act === 'diagClose') diag = null;
    };
    // 每个视图的触摸目标，窄屏保留侧窗，宽屏使用整页。
    const mkHits = wide => ({ main: UI.hits(Profiles.list, wide).map(h => Object.assign({ run: () => act(h) }, h)),
      menu: UI.hits(Profiles.list, wide, true).map(h => Object.assign({ run: () => act(h) }, h)),
      diag: UI.hitsDiag(wide, false).map(h => Object.assign({ run: () => act(h) }, h)),
      details: UI.hitsDiag(wide, true).map(h => Object.assign({ run: () => act(h) }, h)) });
    const HITS_BY = { narrow: mkHits(false), wide: mkHits(true) };

    // Kit 有两种输入模式，见 kit/runtime/display.js。
    // GPU 渲染器接管页面（cv.own）时，Kit 通过 cv.target 注册的目标处理触摸和旋钮。旋转切换焦点，按下触发。ctx.controller.onInput 不会再接收这些事件。
    // 其他模式通过页面按钮和设置操作。应用不调用 controller.grab，避免离开页面后旋钮仍被占用而无法调节音乐。
    let own = false, bounds = null;
    if (ctx.controller && ctx.controller.grab) { try { ctx.controller.grab(false); } catch (e) { /* 忽略异常。 */ } }
    // 兼容仅通过 onTap 上报触摸的 Kit 版本。Kit 接管屏幕时，点击顶栏「声浪」会关闭设置并返回声浪页。
    if (ctx.onLayout) ctx.onLayout(() => { lastKey = ''; });
    if (ctx.onTab) ctx.onTab(() => { menu = false; diag = null; lastKey = ''; });
    // 通过 ctx.onTouch 处理点击和拖动，音量以 5% 为步进。拖动时立即预览，最多每 60 毫秒通知一次音频服务，松手后再保存。
    const volOf = f => Math.round(f * 20) * 5;
    const setVolFrac = f => {
      const v = volOf(f);
      c.previewVolume(v);                                  // 若拖动时已应用该值，无需再次发送。
      if (v !== num(get('volume'), 80)) set('volume', v);
      c.previewVolume(null);
    };
    let volDrag = null;
    // 若未收到松手事件，例如拖动时打开了设置，停止移动 1.5 秒后提交音量，避免预览一直覆盖已保存的设置。
    const endDrag = () => { const d = volDrag; if (!d) return; volDrag = null; clearTimeout(d.timer); setVolFrac(d.f); };
    const armDrag = () => { clearTimeout(volDrag.timer); volDrag.timer = setTimeout(endDrag, 1500); };
    if (ctx.onTouch) {
      ctx.onTouch((phase, x, y) => {
        if (phase === 1) {
          if (volDrag) endDrag();
          if (diag || menu || c.cal()) return false;
          const f = UI.volAt(x, y, c.ui().wide, false, bounds);
          if (f < 0) return false;
          volDrag = { t: Clock.now(), f, timer: null };
          armDrag();
          c.previewVolume(volOf(f));
          return true;
        }
        if (!volDrag) return false;
        volDrag.f = UI.volAt(x, y, c.ui().wide, true, bounds);
        if (phase === 3) { endDrag(); return true; }
        armDrag();
        if (Clock.now() - volDrag.t >= 60) { volDrag.t = Clock.now(); c.previewVolume(volOf(volDrag.f)); }
        return true;
      });
    }
    // 转动旋钮时给系统音量条留出显示区域，防止被应用页面盖住。
    c.route.page = true;
    if (ctx.ui.onVisible) ctx.ui.onVisible((name, on) => { if (name === 'MAIN') c.route.page = !!on; });
    c.route.onTurn = () => { if (ctx.peekVolume && bool(get('bmwVolume')) && c.route.page) ctx.peekVolume(BMW_SHOW_MS); };
    if (ctx.onTap) {
      ctx.onTap((x, y) => {
        const h = UI.hitAt(Profiles.list, x, y, diag, c.ui().wide, menu, bounds);
        if (h) { act(h); return; }
        const f = diag || menu || c.cal() ? -1 : UI.volAt(x, y, c.ui().wide, false, bounds);
        if (f >= 0) setVolFrac(f);
      });
    }

    // 每帧从 ctx.canvas(W, H) 取得已重置的同一个记录器，绘制到 <SCREEN>_GFX，参考 apps/redline/main.js。
    // GPU 路径每秒最多回调 60 次，只推送发生变化的帧。PNG 路径按请求频率工作，20 帧足够显示转速。
    // 复用状态对象以减少分配。有可见变化才重绘，行驶时最多 30 帧每秒，其他情况下每秒最多一帧。
    const st = { profiles: Profiles.list };
    let lastKey = '', lastDraw = 0;
    let outputSamples = [], outputEvents = [], lastOutputSample = null, lastOutputEvent = null;
    ctx.loop('MAIN', 20, () => {
      // 试听时页面显示脚本化驾驶的转速、挡位和车速，与听到的声音对应。
      const d = c.demo();
      const s = d || c.last();
      const cfg = c.synthCfg();
      const a = audioStatus(c), now = Clock.now(), k = c.cal();
      if (diag && now - diag.at >= 500) { const m = c.diag(); if (JSON.stringify(m) !== JSON.stringify(diag.model)) { diag.model = m; diag.at = now; } }
      // 界面显示实测转速。读数过期时显示为不可用。音频预测转速仅用于合成。
      const fresh = d || (s && c.feed.fresh('rpm'));
      const rpm = fresh ? Math.round((d ? s.measuredRpm : c.feed.v.rpm) / 10) * 10 : null;
      const load = fresh ? Math.round(s.load * 100) / 100 : null;
      const speed = d ? Math.round(s.speed) : (c.feed.speedAvailable() ? Math.round(c.speed()) : null);
      const gear = fresh ? s.gear : null;
      const ds = c.link.connected && c.link.daemonStatus;
      const showOutput = c.ui().wide && !menu && !diag;
      const routeReady = c.route.audible() && !cfg.hold;
      const outputOn = !!(ds && ds.playing && routeReady && !ds.error && cfg.enabled && !c.ui().parked);
      const peak = outputOn && Number.isFinite(ds.outputPeakDb) ? ds.outputPeakDb : null;
      const report = outputOn && ds.outputEffect;
      const effect = report && Number.isFinite(report.id) && Number.isFinite(report.age) ? report : null;
      if (showOutput) {
        const previous = outputSamples[outputSamples.length - 1];
        if (lastOutputSample === null || now - lastOutputSample >= 250 || (previous && previous.peak !== null && peak === null)) {
          outputSamples.push({at:now, peak});
          lastOutputSample = now;
        }
        if (effect && effect.id !== lastOutputEvent) {
          outputEvents.push({at:now - effect.age, type:effect.type, peak});
          lastOutputEvent = effect.id;
        }
        while (outputSamples.length && outputSamples[0].at < now - UI.OUTPUT_WINDOW_MS) outputSamples.shift();
        while (outputEvents.length && outputEvents[0].at < now - UI.OUTPUT_WINDOW_MS) outputEvents.shift();
      }
      if (!ds) lastOutputEvent = null;
      const output = showOutput ? {
        now, peak, active: effect && effect.active ? effect.type : null,
        playing: outputOn && peak !== null, opening: !!(ds && !ds.error && (ds.opening || (!routeReady && !c.route.skipped()))), ducked: outputOn && !!ds.ducked,
        samples: outputSamples, events: outputEvents
      } : null;
      const key = [menu, rpm, load, speed, gear, output && (outputEvents.length > 0 || outputSamples.some(point => point.peak !== null)) && Math.floor(now / 125),
        output && output.peak, output && output.active,
        output && output.playing, output && output.opening, output && output.ducked, c.feed.mode, cfg.intensity, cfg.overrunTone, cfg.overrunPattern, c.ui().parked].join('|') + '|' + cfg.profile + '|' + cfg.enabled + '|' + cfg.volume + '|' + cfg.sport + '|' + cfg.mode + '|' + c.ui().wide + '|' + cfg.carRedline + '|' +
        a.text + '|' + a.ok + '|' +
        (diag ? diag.details + ':' + diag.page + ':' + diag.lines.length + ':' + diag.at : '') + (k ? '|' + k.vol + '|' + k.db + '|' + k.off : '');
      if (now - lastDraw < 33 || (key === lastKey && now - lastDraw < 1000)) return undefined;
      lastKey = key; lastDraw = now;
      const cv = ctx.canvas(UI.W, UI.H);
      // 用页面背景清除整个画布，避免全屏时底部和边沿露出车机 HMI 的灰底。
      if (cv.clear) cv.clear(UI.colors.bg);
      // 点击「设置」旁的「声浪」选项卡可返回主页。
      cv.tabInfo = TAB_INFO;
      const g = kitGfx(cv);
      if (!!cv.own !== own) { own = !!cv.own; log.info('iconix: Kit führt den Bildschirm: ' + own); lastKey = ''; }
      bounds = cv.own && c.ui().wide ? UI.homeBounds(cv.place) : null;
      st.bounds = bounds;
      st.profile = cfg.profile;
      st.rpm = rpm; st.load = load; st.speed = speed; st.gear = gear; st.output = output; st.intensity = cfg.intensity;
      st.overrunTone = cfg.overrunTone; st.overrunPattern = cfg.overrunPattern;
      st.menu = menu; st.parked = c.ui().parked;
      st.redline = cfg.carRedline; st.volume = cfg.volume; st.enabled = cfg.enabled;
      st.sport = cfg.sport; st.demo = !s; st.mode = c.feed.mode; st.wide = c.ui().wide; st.own = own;
      st.audio = a; st.cal = k;
      st.diag = diag;
      UI.draw(g, st);
      // 绘制后再注册触摸目标。参照 apps/dyno 和 live_data，仅在 cv.own 时注册。
      if (own && typeof cv.target === 'function') {
        const hb = HITS_BY[c.ui().wide ? 'wide' : 'narrow'];
        const list = diag ? (diag.details ? hb.details : hb.diag) : menu ? hb.menu :
          bounds ? UI.hits(Profiles.list, true, false, bounds) : hb.main;
        for (let i = 0; i < list.length; i++) { const h = list[i]; cv.target(h.x, h.y, h.w, h.h, h.run || (() => act(h)), h.key, h.r); }
      }
      return ctx.ui.image('MAIN_GFX', cv);
    });

    log.info('iconix: Vordergrund gestartet');
  }
});
