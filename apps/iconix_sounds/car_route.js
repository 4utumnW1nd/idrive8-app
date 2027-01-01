'use strict';
/*
 * 通过 BMW 音频管理器（GENIVI AM）将模拟声浪送到车内扬声器。
 * iconix-audiod 写入 ALSA 的 plug:smartx:<通道>，这里根据 app.json 中的 org.genivi.am.* 信号通过 SOME/IP 请求连接音源和输出端。
 * 叠加路由将 1048 OAPGenericOverlay（Media_Overlay_Converter_Source，24 kHz 单声道）连接 1024 MediaSink_Front，车机会降低原音乐音量。此方法参考 M850i-amn/idrive7-apps、loenne007/idrive-enginesound 和 Moonride。
 * 实车拒绝 1 MainSink 和 130 第二功放输入（E_UNKNOWN），CarLife 音源会暂停音乐。1.1.2 收音机测试显示，功放仅在已登记连接时播放车机发送的声音。
 * CarPlay 或 Android Auto 播放音乐时可直接混入对应环形缓冲，由 alsa_play.py mix 处理。此路径下旋钮同时调节音乐和声浪，音乐不会被压低或中断。自动模式优先使用正在播放的音乐流，其余情况走叠加路由。
 * 将本应用的连接和 boot ID 写入 dataDir/iconix_route.json，同一次开机期间应用重启时先拆除遗留连接。使用 Node 8 兼容语法。
 */
const fs = require('fs');
const path = require('path');
const Clock = require('./clock');
const AudioLink = require('./audio_link');

const AM = 'org.genivi.am.commandinterface.CommandControl';
const INSTANCE = '1';
const SINK_FRONT = 1024, SINK_MAIN = 1;
// 车机会主动通知音量变化，信号名称随固件而异。没收到通知时主动查询。
const VOL_EVENTS = ['volumeChanged', 'mainVolumeChanged', 'sinkVolumeChanged'];
const CHECK_MS = 500;       // 控制定时周期，保持较短可在暂停后更快恢复。
const VERIFY_MS = 5000;     // 检查本应用连接是否仍在的间隔。
const RETRY_MS = 1500;      // 音频路由出错后的重试时间，例如 CarPlay 播报期间返回 E_NOT_POSSIBLE。
const CALL_MS = 5000;

// device 指定音频服务的通道。服务在 /dev/shm 查找全名或首个名称前缀匹配的通道，再打开 plug:smartx:<通道>。
const ROUTES = {
  overlay:     { label: 'Overlay-Mix', source: 1048, sink: SINK_FRONT, device: 'smartx:Media_Overlay_Converter_Source_CF_24_MONO' },
  // music 是音频管理器中正在播放的音源，channel 是其 SmartX 通道。
  mixCarplay:  { label: 'In der CarPlay-Musik', source: null, sink: null, device: 'mix:CarPlayMain_CF_48_STEREO', channel: 'CarPlayMain_CF_48_STEREO', music: 266 },
  mixAndroid:  { label: 'In der Android-Auto-Musik', source: null, sink: null, device: 'mix:AndroidAutoMedia_CF_48_STEREO', channel: 'AndroidAutoMedia_CF_48_STEREO', music: 273 }
};
const DEFAULT_ROUTE = 'overlay';
const MIX_IDS = ['mixCarplay', 'mixAndroid'];
const MIX_CHANNELS = MIX_IDS.map(function (k) { return ROUTES[k].channel; });
// 在音乐流混音和叠加混音间切换前确认播放或暂停持续一段时间，忽略换曲间隙。
const MIX_ON_MS = 600, MIX_OFF_MS = 2000;
const MIX_BLOCK_MS = 60000;     // 混入音乐失败后，在这段时间内使用叠加路由。
const MUSIC_POLL_MS = 1000;     // 无本应用连接时，按此间隔查看当前音乐来源。
const MUSIC_OLD_MS = 10000;     // 超过时限的读数视为未知。
// 通话、语音助手、泊车提示和警示音可触发声浪降低。导航和交通播报不压低声浪。名称来自 getListMainSources，忽略音乐来源。
const DUCK_RE = /phone|tel|call|hfp|handsfree|siri|assist|sds|pdc|park|chime|gong|warn|alert|ecall|bcall/i;
const NO_DUCK_RE = /media|radio|tuner|usb|a2dp|music|audio_stream|carlife|overlay|iconix|navi|guidance|tts|prompt|announce|traffic/i;
const DUCK_POLL_MS = 1500;
// 叠加路由被车机视为提示音，连接时旋钮可能控制声浪。主输出端（1）的音量反映旋钮变化。
// 检测到旋钮操作后暂停声浪并断开叠加路由，将控制还给音乐，旋钮静止 KNOB_REST_MS 后恢复。
// 应用不调用 setVolume 或 setConnectionVolumeStep。loenne007/idrive-enginesound 1.2.5/1.2.6 实测调用后音乐无法调高。
// 等待时间要覆盖连续旋转，避免中途重接造成音乐衰减和音量来回跳变。
const KNOB_POLL_MS = 100, KNOB_REST_MS = 2200;
const KNOB_IDLE_MS = 200;      // 未转动时按此间隔查询，转动时用 KNOB_POLL_MS。相邻查询的突变可能由系统播报造成，例如 34 降至 23 后再恢复。
const KNOB_STEP_MAX = 7;
// 导航、通话等其他连接刚改变时，这段时间内将音量变化归为系统操作。
const KNOB_OTHERS_MS = 2500;
// 判定旋钮操作所用的最后一次读数的最大有效期。
const KNOB_GAP_MS = 3000;
// 本应用建立或断开叠加路由时，车机会调整主输出端音量。此后短时间只更新读数，避免误判为旋钮动作。
const KNOB_SETTLE_MS = 2500;
// 收到 CS_CONNECTED 后视为可听，实车约需 6 秒。没有状态时最多等待 8 秒。
const AUDIBLE_AFTER_MS = 8000;
// 以此车机音量作为参考，应用音量保持原值。旋钮每变化一档就反向补偿，最大音量受通道限制。
const COMP_REF = 25, COMP_MAX_DB = 14, COMP_MIN_DB = -36;
const COMP_STABLE_MS = 4000;   // 非旋钮操作造成的变化稳定此时长后也可接受。
const COMP_JUMP_MS = 500;      // 无播报时的快速大幅调整需保持稳定此时长。
const LOST_MAX_MS = 20000;     // 持续快速断连时，重试间隔逐步增加至此上限。
// CP_ENTERTAINMENT 类为音乐来源。前排通道的其他来源包括播报和通话。
const MUSIC_SOURCES = [1, 266, 273, 287, 1024, 1033, 1034, 1035, 1036, 1044, 1045, 1046, 1049];
const CS = ['CS_UNKNOWN', 'CS_CONNECTING', 'CS_CONNECTED', 'CS_DISCONNECTING', 'CS_DISCONNECTED', 'CS_SUSPENDED'];

function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (e) { return null; }
}
function okReply(r) {
  const e = r && typeof r === 'object' ? r.amError : r;
  return e === undefined || e === 'E_OK' || e === 0 || e === 'E_ALREADY_EXISTS';
}
function errOf(r) {
  const e = r && typeof r === 'object' ? r.amError : r;
  return e === undefined ? null : String(e);
}
/** 取列表接口返回结果中的首个数组，例如 listMainConnections、listConnections 或 listMainSources。 */
function listOf(r, prefer) {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== 'object') return [];
  for (let i = 0; i < prefer.length; i++) if (Array.isArray(r[prefer[i]])) return r[prefer[i]];
  const k = Object.keys(r).filter(function (x) { return Array.isArray(r[x]); })[0];
  return k ? r[k] : [];
}
function csName(v) { return typeof v === 'number' ? (CS[v] || String(v)) : String(v); }

class CarRoute {
  /**
   * @param signals Kit 的代理和调用接口。没有原生 SOME/IP 时不启用。
   * @param log 应用上下文的 ctx.log。
   * @param dataDir iconix_route.json 所在目录。
   */
  constructor(signals, log, dataDir) {
    this.signals = signals;
    this.log = log || console;
    this.file = dataDir ? path.join(dataDir, 'iconix_route.json') : null;
    this.am = null; this.proxyErr = null;
    this.routeId = DEFAULT_ROUTE;
    this.wanted = false;
    this.conn = null;           // 保存连接编号、路由编号、音源和输出端。
    this.state = 'aus';
    this.connState = null;
    this.lastError = null;
    this.busy = false;
    this.nextTry = 0; this.lastVerify = 0;
    this.timer = null;
    this.cleanupDone = false;
    this.duckOn = true;         // 通话和提示音压低声浪的设置。
    this.ducked = false; this.duckBy = null;
    this.duckBusy = false; this.lastDuck = 0;
    this.srcNames = {}; this.srcAt = 0;
    this.knobOn = true;         // 旋钮控制音乐音量的设置。
    this.knobVol = null; this.knobAt = 0; this.knobBusy = false; this.knobTimer = null; this.knobErr = null;
    this.knobSig = null; this.knobQuiet = 0; this.knobIgnored = 0; this.knobTurns = 0; this.knobWake = null; this.knobReadAt = 0;
    this.others = null; this.othersAt = 0;   // 其他活跃连接和变化时间，包括音乐和播报。
    this.warned = null; this.warnedAt = 0;
    this.stopped = false; this.unavail = 0;
    this.orphans = []; this.sweepAt = 0;     // 未能断开的连接编号。
    this.compStep = 0; this.compVol = null; this.compCand = null; this.compAt = 0; this.compDbLast = 0;
    this.interrupt = false;     // 播报或通话是否活跃。
    this.onComp = null;         // 补偿 dB 变化时的回调。
    this.page = false;          // 页面可见时继续采集音量读数。
    this.onTurn = null;         // 旋钮被转动时回调并提供当前音量。
    this.curve = {}; this.curveFile = dataDir ? path.join(dataDir, 'iconix_volume.json') : null;   // 校准表，以车机音量为键，补偿 dB 为值。
    this.volMovedAt = 0; this.volReadAt = 0; this.volEvents = 0;
    this.lost = 0;              // 音频连接在可听前就断开的次数。
    this._loadCurve();
    this.auto = false; this.pickId = DEFAULT_ROUTE; this.goodId = null; this.goodAt = 0; this.badAt = 0; this.mixBlock = 0;
    this.radioOn = true; this.startAt = Clock.now();   // 收音机等媒体播放时是否输出声浪。
    this.music = null; this.musicAt = 0;     // 前排扬声器路由正在使用的音乐源编号和查询时间。
    this.onChange = null;       // 可听或暂缓状态变化时通知应用淡入或淡出。
    this.lastAudible = null;
  }

  static route(id) { return ROUTES[id] || ROUTES[DEFAULT_ROUTE]; }

  /** 检查音频路由设置是否有效。 */
  static setting(id) { return id === 'auto' || id === 'overlayOnly' || !!ROUTES[id]; }

  /**
   * 根据设置选择路由。自动模式在 CarPlay 或 Android Auto 播放时混入音乐流，其他情况用叠加混音。
   * @param mix 音频服务回报的各通道状态（alive、err、ring），旧服务返回 null。
   * @param err 音频服务的输出错误。
   */
  pick(id, mix, err) {
    this.auto = id === 'auto';
    this.mixSeen = !!mix;        // 音频服务监控音乐流。
    if (!this.auto) return (this.pickId = id === 'overlayOnly' || !ROUTES[id] ? DEFAULT_ROUTE : id);
    const now = Clock.now(), known = this.musicAt > 0 && now - this.musicAt < MUSIC_OLD_MS;
    if (MIX_IDS.indexOf(this.pickId) < 0 && this.pickId !== DEFAULT_ROUTE) this.pickId = DEFAULT_ROUTE;
    const cur = ROUTES[this.pickId], mixing = !!cur.channel;
    if (mixing && err && now >= this.mixBlock) {
      this.mixBlock = now + MIX_BLOCK_MS;
      this.log.warn('iconix: Mischen in die Musik geht nicht (' + String(err).slice(0, 120) + ') – nehme den Overlay-Weg');
    }
    const good = now < this.mixBlock ? null : MIX_IDS.filter((k) => {
      const m = mix && mix[ROUTES[k].channel];
      // 播报可能让音乐源短暂消失，保持当前路由。
      return !!(m && m.alive) && (!known || this.music == null || this.music === ROUTES[k].music);
    })[0] || null;
    if (good !== this.goodId) { this.goodId = good; this.goodAt = now; }
    let next = this.pickId;
    if (good) {
      this.badAt = 0;
      if (good !== this.pickId && now - this.goodAt >= MIX_ON_MS) next = good;
    } else if (mixing) {
      if (!this.badAt) this.badAt = now;
      // 更换音乐源或禁止混音时立即切换。暂停或曲间间隙先等待。
      if (now - this.badAt >= MIX_OFF_MS || now < this.mixBlock || (known && this.music != null && this.music !== cur.music)) next = DEFAULT_ROUTE;
    }
    if (next !== this.pickId) {
      this.pickId = next; this.badAt = 0;
      const c = ROUTES[next].channel;
      this.log.info('iconix: Tonweg jetzt: ' + ROUTES[next].label + (c ? ' (Ringpuffer ' + mix[c].ring + ')' : ''));
    }
    return next;
  }

  /** 查询前排扬声器通道正在播放的音乐源。 */
  _noteMusic(list) {
    // 排除本应用的音源，包括刚断开但仍在列表中的连接。
    const l = list.filter((c) => c.sink === SINK_FRONT && !Object.keys(ROUTES).some((k) => ROUTES[k].source === c.source) && (!c.state || c.state === 'CS_CONNECTED'));
    this.interrupt = l.some((c) => MUSIC_SOURCES.indexOf(c.source) < 0);
    const hit = l.filter((c) => MIX_IDS.some((k) => ROUTES[k].music === c.source))[0] || l[0];
    const music = hit ? hit.source : null;
    // 只记录真正的音源切换，忽略 CarPlay 换曲时暂时没有音源。
    if (music !== null && music !== this.loggedMusic) this.log.info('iconix: Musikquelle jetzt ' + (music === null ? 'keine' : music + (this.srcNames[music] ? ' ' + this.srcNames[music] : '')));
    if (music !== null) this.loggedMusic = music;
    this.music = music;
    this.musicAt = Clock.now();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._step(), CHECK_MS);
    // 正在调音量时缩短查询间隔。
    this.knobTimer = setInterval(() => {
      const now = Clock.now();
      if (now - this.volMovedAt < 2000 || now - this.volReadAt >= KNOB_IDLE_MS - 10) this._knobTick(); else this._changed();
    }, KNOB_POLL_MS);
    this._step();
  }

  /** 应用退出时释放连接，使车机恢复音乐音量并避免下次启动接手残留连接。 */
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.knobTimer) clearInterval(this.knobTimer);
    if (this.knobWake) clearTimeout(this.knobWake);
    this.timer = this.knobTimer = this.knobWake = null;
    this.wanted = false;
    // 断开失败最多尝试 3 次。平台约留出 200 毫秒。
    const again = (n) => (n > 0 && this.orphans.length && this.am ? this._sweep().catch(() => again(n - 1)) : Promise.resolve());
    return this.conn && this.am ? this._disconnect().catch(() => {}).then(() => again(3)) : again(3);
  }

  /** 收音机、蓝牙和 USB 的声浪开关。这些音源不经过 CarPlay 通道，只能用叠加路由。 */
  setRadio(on) { this.radioOn = !!on; }

  /** 自动模式下，检查当前正在播放的媒体是否按设置禁用声浪。 */
  skipped() {
    if (this.radioOn || !this.auto || !this.needsAm() || !this.mixSeen) return false;
    const now = Clock.now();
    if (!this.musicAt) return now - this.startAt < 5000;           // 服务刚启动时先查一次。
    return now - this.musicAt < MUSIC_OLD_MS && this.music != null && this._musicPlays();
  }

  /** 启用或禁用将音量旋钮交给音乐。 */
  setKnob(on) { this.knobOn = !!on; if (!on) this.knobAt = 0; }

  /** 旋钮每一档的声浪反向补偿，单位 dB。为 0 时关闭补偿。 */
  setComp(dbPerStep) {
    const v = Number(dbPerStep), n = isFinite(v) ? Math.max(0, Math.min(3, v)) : 0;
    if (n === this.compStep) return;
    this.compStep = n;
    if (!n) this.compVol = null;
    // 校准数据和校准时选用的补偿强度绑定。
    if (n && this.curveStep !== undefined && this.curveStep !== n) this.resetCurve();
    this._compChanged();
  }

  // 车机各音量区间的变化幅度不同。每个手动校准点用其设定值，两点之间线性插值，超出范围使用边界点。
  _loadCurve() {
    if (!this.curveFile) return;
    try {
      const x = JSON.parse(fs.readFileSync(this.curveFile, 'utf8'));
      Object.keys(x.points || {}).forEach((k) => { const v = Number(x.points[k]); if (/^\d{1,3}$/.test(k) && isFinite(v) && Math.abs(v) <= 24) this.curve[k] = v; });
      if (isFinite(Number(x.step))) this.curveStep = Number(x.step);
    } catch (e) { this.curve = {}; }
  }
  _saveCurve() {
    this.curveStep = this.compStep;
    if (!this.curveFile) return;
    try { fs.writeFileSync(this.curveFile, JSON.stringify({ step: this.compStep, points: this.curve })); } catch (e) { this.log.warn('iconix: Abgleich nicht gespeichert: ' + (e && e.message || e)); }
  }
  resetCurve() { this.curve = {}; this._saveCurve(); this._compChanged(); }
  curveAt(v) {
    const ks = Object.keys(this.curve).map(Number).sort((a, b) => a - b);
    if (!ks.length) return 0;
    if (v <= ks[0]) return this.curve[ks[0]];
    for (let i = 1; i < ks.length; i++) {
      if (v <= ks[i]) return this.curve[ks[i - 1]] + (this.curve[ks[i]] - this.curve[ks[i - 1]]) * (v - ks[i - 1]) / (ks[i] - ks[i - 1]);
    }
    return this.curve[ks[ks.length - 1]];
  }
  curveText() { const k = Object.keys(this.curve); return k.length ? k.map((x) => x + ': ' + (this.curve[x] > 0 ? '+' : '') + this.curve[x]).join(', ') : 'keiner'; }
  /** 开始校准时固定当前音量基准，避免新增点修改原基准。 */
  calStart() { if (this.compStep && this.compVol !== null) { this._point(this.compVol, this.curveAt(this.compVol)); this._saveCurve(); } }
  /** 当前车机音量下，按 d dB 调整声浪。 */
  calAdjust(d) {
    if (!this.compStep || this.compVol === null) return false;
    this._point(this.compVol, Math.max(-24, Math.min(24, Math.round((this.curveAt(this.compVol) + d) * 2) / 2)));
    this._saveCurve();
    this._compChanged();
    this.log.info('iconix: Abgleich (' + this.compStep + ' dB je Stufe): ' + this.curveText());
    return true;
  }
  _point(v, db) {
    Object.keys(this.curve).forEach((k) => { if (Number(k) !== v && Math.abs(Number(k) - v) <= 1) delete this.curve[k]; });
    this.curve[v] = db;
  }

  /** 按车机音量计算电平补偿，单位 dB。 */
  compDb() {
    if (!this.compStep || this.compVol === null) return 0;
    return Math.max(COMP_MIN_DB, Math.min(COMP_MAX_DB, (COMP_REF - this.compVol) * this.compStep + this.curveAt(this.compVol)));
  }
  _compChanged() {
    const d = this.compDb();
    if (d === this.compDbLast) return;
    this.compDbLast = d;
    if (this.onComp) { try { this.onComp(d); } catch (e) { /* 忽略异常。 */ } }
  }
  _setVol(v) { this.compVol = v; this.compCand = null; this._compChanged(); }

  /**
   * 读取主输出端的音量用于补偿。叠加路由的读数是本应用音量，可立即采用。音乐流路径应跳过播报期间临时切换的音量读数。
   */
  async _noteVol(v, mixing) {
    if (!this.compStep || v === this.compVol) { this.compCand = null; return; }
    if (this.compVol === null || !mixing) { this._setVol(v); return; }
    const now = Clock.now();
    if (v !== this.compCand) { this.compCand = v; this.compAt = now; }
    if (this.interrupt || this.ducked) { this.compAt = now; return; }
    // 查询播报是否刚开始，以区分系统音量调整与手动旋钮。
    let calm = true;
    try { const list = await this._connections(); this._noteMusic(list); if (this._noteOthers(list)) calm = false; } catch (e) { /* 列表读不到时按音量变化幅度判断。 */ }
    if (this.interrupt) { this.compAt = Clock.now(); return; }
    if (Clock.now() - this.othersAt <= KNOB_OTHERS_MS && this.othersAt) calm = false;
    const held = Clock.now() - this.compAt, step = Math.abs(v - this.compVol);
    if (calm ? step <= KNOB_STEP_MAX || held >= COMP_JUMP_MS : held >= COMP_STABLE_MS) this._setVol(v);
  }

  /** 正在旋转或距离最后旋转不足 KNOB_REST_MS 时，声浪通道让出音量控制。 */
  knobHeld() { return this.knobOn && this.knobAt > 0 && Clock.now() - this.knobAt < KNOB_REST_MS; }

  /**
   * 判断通道是否可听。直混模式视为可用。经音频管理器的模式需要有效连接，且已收到连接完成状态或超过等待时限，旋钮也必须已停止调整。
   */
  audible() {
    if (!this.needsAm()) return true;
    if (!this.conn || this.knobHeld()) return false;
    return this.connState === 'CS_CONNECTED' || Clock.now() - (this.conn.at || 0) > AUDIBLE_AFTER_MS;
  }

  _changed() {
    if (this.conn && this.connState === 'CS_CONNECTED') this.wasOn = this.conn.id;
    const a = this.audible();
    if (a !== this.lastAudible) { this.lastAudible = a; if (this.onChange) { try { this.onChange(a); } catch (e) { /* 忽略异常。 */ } } }
  }

  /** 需要声浪路由时，读取主输出端音量以监测旋钮变化。 */
  async _knobTick() {
    this._changed();
    const t0 = Clock.now();
    // 仅在连接存在或为旋钮操作暂停时查询。延续旋转会延长暂停，启动期间不查询。
    const r = CarRoute.route(this.routeId), mixing = !!r.channel;
    const knob = this.knobOn && this.needsAm() && !!(this.conn || this.knobHeld());
    const watch = this.compStep > 0 && this.wanted && (mixing || !!this.conn);
    if (!(knob || watch || this.page) || this.knobBusy) return;
    this.knobBusy = true;
    try {
      if (!(await this._proxies())) return;
      const sinks = listOf(await this._call(this.am, 'getListMainSinks', {}, 1500), ['listMainSinks']);
      const s1 = sinks.filter((x) => x.sinkID === SINK_MAIN)[0];
      const v = s1 ? Number(s1.volume) : NaN;
      this.volReadAt = t0;
      // 本应用连接或状态刚变化时，暂时只观察音量。
      const sig = this.conn ? this.conn.id + ':' + this.connState : '-';
      if (this.knobSig === null && !this.conn) this.knobSig = sig;
      if (sig !== this.knobSig) { this.knobSig = sig; this.knobQuiet = Clock.now() + KNOB_SETTLE_MS; }
      if (isFinite(v) && v !== this.volLast) {
        const step = this.volLast === undefined ? 0 : Math.abs(v - this.volLast);
        if (step) this.volMovedAt = t0;
        this.volLast = v;
        // 确认为手动旋转时，显示 BMW 原生音量提示。
        if (step && step <= KNOB_STEP_MAX && !this.interrupt && !this.ducked && (this.knobHeld() || Clock.now() >= this.knobQuiet) && this.onTurn) { try { this.onTurn(v); } catch (e) { /* 忽略异常。 */ } }
      }
      this.knobErr = s1 ? null : 'Haupt-Senke 1 fehlt';
      if (watch && isFinite(v)) await this._noteVol(v, mixing);
      if (!knob) return;
      const now = Clock.now();
      // 暂停期间的连续音量变化延长静默，包括自身断开后的稳定期，避免旋钮尚在转动时恢复。
      // 其余时间只在连接可听且过了稳定期后计为旋钮操作。无状态上报的车机在 AUDIBLE_AFTER_MS 后视为可听。
      // 自身断开引起的音量变化最多延长一次暂停，重新建立路由后会重新经过稳定期。
      const counts = this.knobHeld() || (now >= this.knobQuiet && this.audible());
      if (isFinite(v)) {
        // 音频管理器曾不响应时，旧值已失效，只保存新读数。
        if (now - this.knobReadAt > KNOB_GAP_MS) this.knobVol = null;
        this.knobReadAt = now;
        const moved = this.knobVol !== null && v !== this.knobVol;
        const step = moved ? Math.abs(v - this.knobVol) : 0;
        // 暂停中按变化幅度判断，本应用断开也可能改变其他连接状态。当前没有音乐时，声浪无需为音乐让出音量旋钮。
        const hand = moved && counts && (this.knobHeld() || this._musicPlays()) && (this.knobHeld() ? step <= KNOB_STEP_MAX : await this._byHand(step));
        if (moved && !hand) this.knobIgnored++;
        if (hand) {
          const was = this.knobHeld();
          this.knobAt = Clock.now();
          // 静默计时结束时立即恢复，无需等待下一个轮询周期。
          if (this.timer) {
            if (this.knobWake) clearTimeout(this.knobWake);
            this.knobWake = setTimeout(() => { this.knobWake = null; this._changed(); this._step(); }, KNOB_REST_MS + 20);
          }
          if (!was) {
            this.knobTurns++;
            this.log.info('iconix: Lautstärkeknopf gedreht (' + this.knobVol + ' -> ' + v + ') – Motorsound macht der Musik Platz');
            this._changed();
            setTimeout(() => this._step(), 100);   // 先由应用淡出，再释放连接。
          }
        }
        this.knobVol = v;
      }
    } catch (e) { this.knobErr = String(e && e.message || e).slice(0, 60); } finally { this.knobBusy = false; }
  }

  /**
   * 判断是否有应由旋钮控制的音乐，未知按有音乐处理。自动模式下 CarPlay 或 Android Auto 暂停才使用叠加路由。
   */
  _musicPlays() {
    if (!this.musicAt || Clock.now() - this.musicAt > MUSIC_OLD_MS) return true;
    if (this.music == null) return false;
    return !(this.auto && this.mixSeen && MIX_IDS.some((k) => ROUTES[k].music === this.music));
  }

  /** 更新其他活跃连接的快照。发生变化时返回 true。 */
  _noteOthers(list) {
    const own = this.conn ? this.conn.source : CarRoute.route(this.routeId).source;
    const sig = list.filter((c) => c.source !== own && (!c.state || c.state === 'CS_CONNECTED' || c.state === 'CS_CONNECTING'))
      .map((c) => c.source).sort((a, b) => a - b).join(',');
    const changed = this.others !== null && sig !== this.others;
    if (changed) this.othersAt = Clock.now();
    this.others = sig;
    return changed;
  }

  /** 区分手动转动旋钮和播报切换触发的车机音量调整。 */
  async _byHand(step) {
    if (step > KNOB_STEP_MAX) return false;
    try { if (this._noteOthers(await this._connections())) return false; } catch (e) { /* 无法读取列表时按变化幅度判断。 */ }
    return Clock.now() - this.othersAt > KNOB_OTHERS_MS;
  }

  /** 设置所需路由和是否需要输出，下一个控制周期应用。 */
  want(routeId, on) {
    const id = ROUTES[routeId] ? routeId : DEFAULT_ROUTE;
    if (id !== this.routeId) { this.compVol = null; this.compCand = null; this.routeId = id; this.nextTry = 0; this.lastError = null; }
    if (!!on !== this.wanted) { this.wanted = !!on; this.nextTry = 0; }
  }

  /** 开关播报压低声浪。 */
  setDuck(on) { this.duckOn = !!on; if (!on) { this.ducked = false; this.duckBy = null; } }

  /** 按音源名称判断是否要压低声浪。排除本应用和音乐音源。 */
  static duckName(name) { return !!name && DUCK_RE.test(name) && !NO_DUCK_RE.test(name); }

  /** 检查其他活跃连接以决定是否衰减声浪，例如通话、导航播报或泊车提示。 */
  async _pollDuck() {
    if (this.duckBusy) return;
    this.duckBusy = true; this.lastDuck = Clock.now();
    try {
      if (!(await this._proxies())) return;
      const c0 = this.conn;      // 查询前记录连接。查询期间若重建了连接，结果不能用于判断新连接。
      const list = await this._connections();
      // 检测本应用连接丢失时立即置为静音，例如 CarPlay 导航占用了叠加槽。
      if (c0 && c0 === this.conn && !this.busy && !list.some((x) => (c0.id != null && x.id === c0.id) || (x.source === c0.source && x.sink === c0.sink))) {
        this.log.warn('iconix: AM-Verbindung ' + c0.id + ' ist weg – verbinde neu');
        this._lost();
        this.conn = null; this.connState = null; this.state = 'verbinde';
        this._save(); this._changed();
      } else if (c0 && c0 === this.conn) {
        const hit0 = list.filter((x) => (c0.id != null && x.id === c0.id) || (x.source === c0.source && x.sink === c0.sink))[0];
        if (hit0 && hit0.state && hit0.state !== this.connState) { this.log.info('iconix: AM-Verbindung ' + hit0.id + ': ' + hit0.state); this.connState = hit0.state; this._changed(); }
      }
      this._noteOthers(list);
      this._noteMusic(list);
      if (!this.duckOn) return;
      const own = this.conn ? this.conn.source : null;
      const active = list.filter((c) => c.source !== own && (!c.state || c.state === 'CS_CONNECTED' || c.state === 'CS_CONNECTING'));
      // 遇到未知源时补查名称，最多每 30 秒查询一次。
      if (active.some((c) => !(c.source in this.srcNames)) && Clock.now() - this.srcAt > 30000) {
        this.srcAt = Clock.now();
        try {
          const src = listOf(await this._call(this.am, 'getListMainSources', {}, 3000), ['listMainSources']);
          src.forEach((x) => { this.srcNames[x.sourceID] = String(x.name || ''); });
        } catch (e) { this.srcAt = Clock.now() - 27000; /* 3 秒后重试，缺少来源名称时不应用衰减。 */ }
      }
      const hit = active.filter((c) => CarRoute.duckName(this.srcNames[c.source]))[0];
      const by = hit ? this.srcNames[hit.source] + ' (' + hit.source + ')' : null;
      if (!!hit !== this.ducked) this.log.info('iconix: ' + (hit ? 'leiser wegen ' + by : 'wieder normal laut'));
      this.ducked = !!hit; this.duckBy = by;
    } catch (e) { /* 列表不可读时保留当前状态。 */ } finally { this.duckBusy = false; }
  }

  needsAm() { const r = ROUTES[this.routeId]; return !!(r && r.source != null); }

  /** 提供给 diagnose.js 的诊断状态。 */
  info() {
    const r = CarRoute.route(this.routeId);
    return { label: r.label, state: this.state, conn: this.connState, needsAm: this.needsAm(), error: this.lastError, mixing: !!r.channel, held: this.knobHeld(), skipped: this.wanted && this.skipped(),
      vol: this.compVol, compStep: this.compStep, compDb: this.compDb(), compMax: COMP_MAX_DB, points: Object.keys(this.curve).length };
  }

  /** 状态栏简短说明。 */
  short() {
    const r = CarRoute.route(this.routeId);
    if (r.channel) return r.label + (this.ducked ? ' · leiser (Telefon/PDC)' : '');
    if (!this.needsAm()) return r.label + ' (ohne Audiomanager)';
    const state = this.state === 'verbunden' && !this.audible() ? 'verbinde' : this.state;
    let s = r.label + ': ' + state;
    if (this.state === 'verbunden' && this.connState && this.connState !== 'CS_CONNECTED') s += ' (' + this.connState + ')';
    if (this.lastError && this.state !== 'verbunden') s += ' – ' + this.lastError;
    if (this.ducked) s += ' · leiser (Telefon/PDC)';
    return s;
  }

  async _proxies() {
    if (this.am) return true;
    if (!this.signals || !this.signals.proxy) { this.proxyErr = 'kein SOME/IP'; return false; }
    try {
      this.am = await this.signals.proxy(AM, INSTANCE);
      // 车机启动时若接口服务较晚就绪，需要先完成此订阅，接口才接受调用。
      if (this.signals.on) {
        VOL_EVENTS.forEach((n) => {
          try { Promise.resolve(this.signals.on(this.am, n, () => { this.volEvents++; this._knobTick(); }, this.log)).catch(() => {}); } catch (e) { /* 当前环境没有该接口。 */ }
        });
      }
      if (this.signals.onAvailable) Promise.resolve(this.signals.onAvailable(this.am, () => {})).catch(() => {});
      this.proxyErr = null;
      return true;
    } catch (e) {
      this.proxyErr = 'Audiomanager nicht erreichbar: ' + (e && e.message || e);
      return false;
    }
  }

  async _call(p, method, params, ms) {
    try {
      const r = await this.signals.call(p, method, params || {}, ms || CALL_MS);
      this.unavail = 0;
      return r;
    } catch (e) {
      // 音频管理器可能在开机时重启。连接持续无响应时重建。
      if (/unavailable/i.test(String(e && e.message || e)) && ++this.unavail >= 5) {
        this.unavail = 0;
        this.log.warn('iconix: Audiomanager antwortet nicht – baue die Verbindung neu auf');
        const x = this.am;
        try { if (x && x.shutdown) Promise.resolve(x.shutdown()).catch(() => {}); } catch (x2) { /* 忽略异常。 */ }
        this.am = null;
      }
      throw e;
    }
  }

  async _connections() {
    const r = await this._call(this.am, 'getListMainConnections', {});
    return listOf(r, ['listMainConnections', 'listConnections']).map(function (c) {
      return { id: c.mainConnectionID, source: c.sourceID, sink: c.sinkID, state: c.connectionState !== undefined ? csName(c.connectionState) : null };
    });
  }

  _save() {
    if (!this.file) return;
    try {
      if (this.conn) fs.writeFileSync(this.file, JSON.stringify({ mainConnectionID: this.conn.id, source: this.conn.source, sink: this.conn.sink, bootId: bootId() }));
      else fs.unlinkSync(this.file);
    } catch (e) { /* 忽略异常。 */ }
  }

  /** 断开同一次车机开机中，应用重启前遗留的连接。 */
  async _cleanup() {
    this.cleanupDone = true;
    if (!this.file) return;
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { saved = null; }
    if (!saved || saved.mainConnectionID == null) return;
    if (saved.bootId && saved.bootId === bootId()) {
      try {
        await this._call(this.am, 'disconnect', { mainConnectionID: saved.mainConnectionID });
        this.log.info('iconix: alte eigene AM-Verbindung ' + saved.mainConnectionID + ' getrennt');
      } catch (e) { /* 连接已不存在。 */ }
    }
    try { fs.unlinkSync(this.file); } catch (e) { /* 忽略异常。 */ }
  }

  async _step() {
    if (this.stopped) return;
    const now = Clock.now();
    if ((this.duckOn || this.knobOn || this.auto || this.compStep) && this.conn && now - this.lastDuck >= DUCK_POLL_MS) this._pollDuck();
    else if (this.auto && this.wanted && !this.conn && now - this.lastDuck >= MUSIC_POLL_MS) this._pollDuck();
    else if (!this.wanted && this.ducked) { this.ducked = false; this.duckBy = null; }
    if (this.busy) return;
    if (this.orphans.length && now - this.sweepAt > RETRY_MS) {
      this.sweepAt = now; this.busy = true;
      try { if (await this._proxies()) await this._sweep(); } catch (e) { /* 下次重试。 */ } finally { this.busy = false; }
    }
    const skip = this.skipped();
    const target = this.wanted && this.needsAm() && !this.knobHeld() && !skip ? this.routeId : null;
    const rest = () => (this.knobHeld() ? 'Pause (Lautstärkeknopf)' : skip && this.wanted ? 'aus bei Radio' : null);
    const r = target ? ROUTES[target] : null;
    // 检查是否有路由操作待执行。
    if (!target && !this.conn) {
      if (!this.wanted) this.lastError = null;
      if (skip) this.lastError = null;
      this.state = rest() || (this.lastError ? 'Fehler' : 'aus');
      return;
    }
    if (target && this.conn && this.conn.routeId === target && now - this.lastVerify < (this.connState === 'CS_CONNECTED' ? VERIFY_MS : CHECK_MS - 100)) return;
    if (target && !this.conn && now < this.nextTry) return;
    this.busy = true;
    try {
      if (!(await this._proxies())) { this.state = 'Fehler'; this.lastError = this.proxyErr; this.nextTry = now + RETRY_MS; return; }
      if (!this.cleanupDone) await this._cleanup();
      // 当前路由已变化或不再需要时断开。
      if (this.conn && (!target || this.conn.routeId !== target)) await this._disconnect();
      if (!target) { this.state = rest() || 'aus'; return; }
      if (this.conn) await this._verify();
      else await this._connect(target, r);
    } catch (e) {
      this.lastError = String(e && e.message || e).slice(0, 80);
      this.state = 'Fehler';
      this.nextTry = Clock.now() + RETRY_MS;
      // 播报期间车机会拒绝连接。相同错误最多每 15 秒写一次日志。
      if (this.lastError !== this.warned || now - this.warnedAt > 15000) { this.warned = this.lastError; this.warnedAt = now; this.log.warn('iconix: Audiomanager: ' + this.lastError); }
    } finally {
      this.busy = false;
    }
  }

  async _connect(id, r) {
    this.state = 'verbinde';
    // 接管同一音源已存在的连接。
    let list = [];
    try { list = await this._connections(); } catch (e) { list = []; }
    const same = list.filter(function (c) { return c.source === r.source; });
    for (let i = 0; i < same.length; i++) {
      if (same[i].sink === r.sink) {
        // 若此前运行已建立连接，直接复用。
        this.conn = { id: same[i].id, routeId: id, source: r.source, sink: r.sink, at: Clock.now() - (same[i].state === 'CS_CONNECTING' ? 0 : AUDIBLE_AFTER_MS) };
        this.connState = same[i].state;
        this.state = 'verbunden'; this.lastError = null; this.lastVerify = Clock.now();
        this._save(); this._changed();
        this.log.info('iconix: AM-Verbindung ' + same[i].id + ' (' + r.source + ' -> ' + r.sink + ') übernommen');
        return;
      }
      try { await this._call(this.am, 'disconnect', { mainConnectionID: same[i].id }); } catch (e) { /* 忽略异常。 */ }
      this.log.info('iconix: fremde AM-Verbindung ' + same[i].id + ' der Quelle ' + r.source + ' getrennt');
    }
    const res = await this._call(this.am, 'connect', { sourceID: r.source, sinkID: r.sink });
    if (!okReply(res)) {
      throw new Error('connect ' + r.source + '->' + r.sink + ' abgelehnt: ' + errOf(res));
    }
    let cid = res && res.mainConnectionID;
    // 从列表查连接编号和状态，E_ALREADY_EXISTS 不携带编号。收到 CS_CONNECTED 后才视为可听。
    this.connState = null;
    try {
      const hit = (await this._connections()).filter(function (c) { return (cid != null && c.id === cid) || (c.source === r.source && c.sink === r.sink); })[0];
      if (hit) { if (cid == null) cid = hit.id; this.connState = hit.state; }
    } catch (e) { /* 忽略异常。 */ }
    this.conn = { id: cid, routeId: id, source: r.source, sink: r.sink, at: Clock.now() };
    this.state = 'verbunden'; this.lastError = null; this.lastVerify = Clock.now();
    this._save(); this._changed();
    this.log.info('iconix: AM verbunden ' + r.source + ' -> ' + r.sink + ' (' + r.label + '), mainConnectionID ' + cid + ', amError ' + errOf(res));
  }

  /**
   * 连接丢失时处理重试。从未可听且被车机迅速断开的连接需要增加等待时间，例如车机音频关闭时，避免每 4 秒重连。
   */
  _lost() {
    this.lost = this.connState === 'CS_CONNECTED' || this.wasOn === (this.conn && this.conn.id) ? 0 : this.lost + 1;
    this.nextTry = this.lost > 1 ? Clock.now() + Math.min(LOST_MAX_MS, 2500 * Math.pow(2, this.lost - 2)) : 0;
  }

  async _verify() {
    this.lastVerify = Clock.now();
    let list;
    try { list = await this._connections(); } catch (e) { return; } // 读取列表失败时保留当前状态。
    const c = this.conn;
    if (!c) return;                       // _pollDuck 已检测到此连接丢失。
    const hit = list.filter(function (x) { return (c.id != null && x.id === c.id) || (x.source === c.source && x.sink === c.sink); })[0];
    if (!hit) {
      this.log.warn('iconix: AM-Verbindung ' + c.id + ' ist weg – verbinde neu');
      this._lost();
      this.conn = null; this.connState = null; this.state = 'verbinde';
      this._save(); this._changed();
      return;
    }
    if (hit.state !== this.connState) this.log.info('iconix: AM-Verbindung ' + hit.id + ': ' + hit.state);
    this.connState = hit.state;
    this._changed();
  }

  async _disconnect() {
    const c = this.conn;
    if (!c) return;
    this.conn = null; this.connState = null;
    this._save(); this._changed();
    if (c.id != null) {
      try { await this._call(this.am, 'disconnect', { mainConnectionID: c.id }); } catch (e) {
        // 断开失败后稍后重试。否则车机可能维持音乐衰减，旋钮也仍控制声浪。
        this.log.warn('iconix: AM disconnect: ' + e);
        this.orphans.push(c.id);
      }
    }
    this.log.info('iconix: AM getrennt ' + c.source + ' -> ' + c.sink);
  }

  /** 重试断开失败的连接。先确认该编号仍属于本应用音源，避免编号重用后断开其他音源。 */
  async _sweep() {
    const ids = this.orphans.slice();
    const list = await this._connections();
    for (let i = 0; i < ids.length; i++) {
      const x = list.filter((y) => y.id === ids[i])[0];
      const ours = x && Object.keys(ROUTES).some((k) => ROUTES[k].source === x.source) && !(this.conn && this.conn.id === x.id);
      if (ours) await this._call(this.am, 'disconnect', { mainConnectionID: x.id });   // 调用抛错时继续保留在重试列表。
      this.orphans = this.orphans.filter((y) => y !== ids[i]);
      if (ours) this.log.info('iconix: AM-Verbindung ' + x.id + ' nachträglich getrennt');
    }
  }

  /**
   * 每次应用启动时只读查询一次音源及分类、输出端和连接，写入 QR 日志。跳过不支持的接口。
   */
  async _logCar(src) {
    if (this.loggedCar) return;
    this.loggedCar = true;
    const put = (t) => AudioLink.logLong(this.log, t);
    put('AM-Quellen ' + src.map((x) => x.sourceID + ' ' + x.name + (x.sourceClassID !== undefined ? ' K' + x.sourceClassID : '')).join(', '));
    const each = async (m, key, what, params, fn) => {
      try { const l = listOf(await this._call(this.am, m, params, 3000), [key]); put(what + ' ' + (l.map(fn).join(', ') || 'keine')); } catch (e) { put(what + ': ' + String(e && e.message || e).slice(0, 120)); }
    };
    await each('getListMainSinks', 'listMainSinks', 'AM-Senken', {}, (x) => x.sinkID + ' ' + (x.name || '') + (x.sinkClassID !== undefined ? ' K' + x.sinkClassID : '') + ' vol ' + x.volume);
    await each('getListMainConnections', 'listConnections', 'AM-Verbindungen', {}, (c) => c.sourceID + '->' + c.sinkID + ' ' + csName(c.connectionState));
    put('Lautstärke: Auto ' + this.volLast + ', Ausgleich ' + this.compStep + ' dB je Stufe, Abgleich ' + this.curveText() + ', Meldungen vom Auto ' + this.volEvents);
  }

  /** 为音频诊断生成路由、连接、音源和输出端详情。 */
  async diagLines() {
    const r = CarRoute.route(this.routeId);
    const out = ['--- Tonweg (Audiomanager) ---', 'Weg: ' + r.label + (r.source != null ? ' · Quelle ' + r.source + ' -> Senke ' + r.sink : '') +
      (r.device ? ' · Kanal ' + r.device.replace(/^smartx:/, '') : '')];
    out.push('Status: ' + this.short() + (this.conn ? ' · ID ' + this.conn.id : ''));
    out.push('Lautstärkeknopf (Overlay-Weg): ' + (!this.knobOn ? 'regelt den Motorsound (wie im Auto vorgesehen)' : 'regelt die Musik – Motorsound macht beim Drehen Platz') +
      (this.knobVol !== null ? ' · Senke 1: ' + this.knobVol : '') + (this.knobTurns ? ' · ' + this.knobTurns + 'x gedreht' : '') + (this.knobIgnored ? ' · ' + this.knobIgnored + ' Änderungen durchs Auto ignoriert' : '') + (this.knobErr ? ' · ' + this.knobErr : ''));
    if (this.auto) out.push('Musik: ' + (!this.musicAt ? 'unbekannt' : this.music == null ? 'keine' : 'Quelle ' + this.music + (this.srcNames[this.music] ? ' ' + this.srcNames[this.music] : '')) + ' · gewählt: ' + ROUTES[this.pickId].label + (Clock.now() < this.mixBlock ? ' · Mischen gesperrt (Fehler)' : ''));
    out.push('Ausgleich: ' + (!this.compStep ? 'aus (Motorsound folgt dem Knopf)' : this.compStep + ' dB je Stufe' + (this.compVol === null ? '' : ' · Auto ' + this.compVol + ' -> ' + (this.compDb() > 0 ? '+' : '') + this.compDb().toFixed(1) + ' dB · Abgleich ' + this.curveText())) + (this.volEvents ? ' · Auto meldet Änderungen' : ''));
    out.push('Absenken: ' + (!this.duckOn ? 'aus' : this.ducked ? 'aktiv wegen ' + this.duckBy : 'bereit (Telefon, PDC, Gong – nicht bei Navigation)'));
    if (!(await this._proxies())) { out.push(this.proxyErr); return out; }
    const fmt = (a, idKey) => a.map(function (x) { return x[idKey] + ' ' + (x.name || ''); }).join(', ');
    try {
      const conns = await this._connections();
      out.push('Verbindungen: ' + (conns.length ? conns.map(function (c) { return c.id + ': ' + c.source + '->' + c.sink + (c.state ? ' ' + c.state.replace('CS_', '') : ''); }).join(', ') : 'keine'));
    } catch (e) { out.push('Verbindungen: ' + e); }
    try {
      const src = listOf(await this._call(this.am, 'getListMainSources', {}, 3000), ['listMainSources']);
      out.push('Quellen: ' + (fmt(src, 'sourceID') || 'keine'));
      await this._logCar(src);
    } catch (e) { out.push('Quellen: ' + e); }
    try {
      const snk = listOf(await this._call(this.am, 'getListMainSinks', {}, 3000), ['listMainSinks']);
      out.push('Senken: ' + (fmt(snk, 'sinkID') || 'keine'));
    } catch (e) { out.push('Senken: ' + e); }
    return out;
  }
}

module.exports = CarRoute;
module.exports.ROUTES = ROUTES;
module.exports.DEFAULT_ROUTE = DEFAULT_ROUTE;
module.exports.COMP_REF = COMP_REF;
module.exports.COMP_STABLE_MS = COMP_STABLE_MS;
module.exports.MIX_CHANNELS = MIX_CHANNELS;
module.exports.MIX_ON_MS = MIX_ON_MS;
module.exports.MIX_OFF_MS = MIX_OFF_MS;
module.exports.DUCK_POLL_MS = DUCK_POLL_MS;
module.exports.KNOB_REST_MS = KNOB_REST_MS;
module.exports.KNOB_SETTLE_MS = KNOB_SETTLE_MS;
module.exports.AUDIBLE_AFTER_MS = AUDIBLE_AFTER_MS;
