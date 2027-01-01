'use strict';
/*
 * 通过 Kit 的 ctx.signals.watch 异步订阅 SOME/IP 车况。接口和缩放系数参考 idrive7-apps 的 live_data/signals.js 与 kit/runtime/car.js。
 * 转速取 CDS.statusEngineSpeed2.actualValueRPMEngineCrankshaft，原值 × 0.25，65535 无效。
 * 车速取 Vehicle2.statusCarSpeed2.speedVehicleCentreOfGravity，原值 × 0.015625，65535 无效。
 * 扭矩取 FES.statusActualValueTorque2.actualValueTorqueCrankshaft，原值 × 0.5 − 1023.5 N·m，4095 无效。
 * 踏板取 AcceleratorPedal.AngleAcceleratorPedal.actualValueAngleAcceleratorPedal，原值 × 0.025%，比例尚待实车验证。
 * 每种信号的首批原始值写入 data/iconix_sounds.log。
 */
const EventEmitter = require('events');
const Clock = require('./clock');

const IF = {
  CDS: 'de.bmw.infotainment.vehicle.CDS',
  V2: 'de.bmw.infotainment.vehicle.Vehicle2',
  FES: 'de.bmw.infotainment.drivingexcitement.FES',
  PEDAL: 'de.bmw.powertrain.AcceleratorPedal',
  GEAR: 'de.bmw.infrastructure.VehicleInformation'
};
const FRESH_MS = 1500;
// 扭矩和踏板状态量也可能只在变化时上报；匀速巡航时不能因 1.5 秒未更新就退回转速估算。
const LOAD_FRESH_MS = 300000;
// 车速仅在变化时上报。界面显示沿用 8 秒有效期；回火/换挡判定使用最后已知车速，避免匀速巡航时被判为静止。
const SPEED_FRESH_MS = 8000;
// 挡位和转速走不同的回调，真实变速箱的挡位信号可能早于或晚于转速变化。
// 保留 600ms 转速历史找换挡前转速，给换挡确认 900ms 窗口。
const RPM_HIST_MS = 600, SLOPE_WINDOW_MS = 250;
const SHIFT_WINDOW_MS = 900, SHIFT_LOOKBACK_MS = 600, UPSHIFT_SETTLE_MS = 50;
// 收油只需约 70ms 即可确认并开始回火；候选拉转状态仍保留较长时间，兼容慢回调与换挡信号。
const PULL_GAP_MS = 2000;
// 降挡保留 150ms 确认，等待换挡后稍晚到达的油门（强制降挡）信号。
const OVERRUN_CONFIRM_MS = 70, DOWNSHIFT_SETTLE_MS = 150;
// 扭矩/踏板更新可提前驱动一次判定，最快约 25ms 一次，降低松油门后的反应延迟。
const SIGNAL_SAMPLE_GAP_MS = 25;
// 实车初始门槛，均以实测转速为准。
const UPSHIFT_MIN_DROP = 120, DOWNSHIFT_MIN_RISE = 200;
const DOWNSHIFT_MIN_BEFORE = 2100, DOWNSHIFT_MIN_AFTER = 2500, CLOSED_THROTTLE_MS = 150;
// 车机自动启动时，车辆服务可能尚未就绪。按毫秒间隔重试订阅，最后一个间隔持续使用。
const RETRY_MS = [3000, 5000, 10000, 20000, 60000];
// 转速订阅成功却没有收到数据时，逐步延长重订间隔。
const SILENT_MS = [30000, 60000, 120000, 300000];
// 用最近约 250 毫秒的斜率预测转速，以补偿音频缓冲延迟；限制幅度，防止换挡时过冲。
const PREDICT_S = 0.04, PREDICT_MAX = 250;

function pick(v, member) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v[member] === 'number') return v[member];
  return null;
}
function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }

/**
 * 将 FES.statusFESVehicleDynamicSwitchHMI.actualValueModeDrivingExperience 转成驾驶模式。
 * 1～3、15、16、23、28 为运动或增强，4～6、10 为舒适或自适应，7～9 为节能，17～22 为混动或电动。
 * 文本枚举 SPORT_PLUS 映射为 sportplus。
 */
function driveModeOf(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!isNaN(n)) return (n >= 1 && n <= 3) || n === 15 || n === 16 || n === 23 || n === 28 ? 'sport'
    : (n >= 7 && n <= 9) ? 'eco' : (n >= 4 && n <= 6) || n === 10 || (n >= 17 && n <= 22) ? 'comfort' : null;
  const w = String(raw).toUpperCase();
  return /SPORT.?PLUS|SPORT\+|BOOST/.test(w) ? 'sportplus' : /SPORT/.test(w) ? 'sport' : /ECO/.test(w) ? 'eco'
    : /COMFORT|ADAPTIV|HYBRID|ELECTRIC|TRAFFIC/.test(w) ? 'comfort' : null;
}

class VehicleFeed extends EventEmitter {
  /**
   * @param signals Kit 的 ctx.signals。
   * @param log 应用上下文的 ctx.log。
   * @param getCfg 返回负载来源、最大扭矩和怠速配置（loadSource、maxTorque、carIdle）。
   * @param clock 可选时钟，默认使用单调时钟 Clock。试听回放会传入模拟时钟。
   */
  constructor(signals, log, getCfg, clock) {
    super();
    this.signals = signals;
    this.log = log;
    this.getCfg = getCfg;
    this.clock = clock || Clock;
    this.v = { rpm: 0, rpmAt: 0, speed: 0, speedAt: 0, torque: 0, torqueAt: 0, pedal: 0, pedalAt: 0 };
    this.rpmHist = [];
    this.load = 0;
    this.watches = [];
    this.logged = {};
    this.mode = null;
    this.lastSampleAt = 0;
  }

  start() {
    if (!this.signals || typeof this.signals.watch !== 'function') {
      this.log.warn('iconix: ctx.signals.watch nicht verfügbar – keine Fahrzeugdaten');
      return;
    }
    this._watch(IF.CDS, {
      statusEngineSpeed2: v => {
        const raw = pick(v, 'actualValueRPMEngineCrankshaft');
        this._first('rpm', v);
        if (raw === null || raw === 65535) return;
        this.v.rpm = raw * 0.25; this.v.rpmAt = this.clock.now();
        this._sample();
      }
    });
    this._watch(IF.V2, {
      statusCarSpeed2: v => {
        const raw = pick(v, 'speedVehicleCentreOfGravity');
        this._first('speed', v);
        if (raw === null || raw === 65535) return;
        this.v.speed = raw * 0.015625; this.v.speedAt = this.clock.now();
      }
    });
    this._watch(IF.FES, {
      statusFESVehicleDynamicSwitchHMI: v => {
        const raw = v && typeof v === 'object' ? v.actualValueModeDrivingExperience : v;
        this._first('mode', v);
        const m = driveModeOf(raw);
        if (m && m !== this.mode) { this.mode = m; this.emit('mode', m); }
      },
      statusActualValueTorque2: v => {
        const raw = pick(v, 'actualValueTorqueCrankshaft');
        this._first('torque', v);
        if (raw === null || raw >= 4095) return; // 12 位字段，4095 表示无数据，见 car.js。
        this.v.torque = raw * 0.5 - 1023.5; this.v.torqueAt = this.clock.now();
        this._sampleSoon();
      }
    });
    this._watch(IF.GEAR, {
      statusGearboxDrive: v => {
        const raw = v && v.statusActualGearDrive;
        const gear = typeof raw === 'number' ? raw - 2 :
          raw === 'R' ? -1 : raw === 'N_OR_P' ? 0 : /^G(?:10|[1-9])$/.test(raw) ? Number(raw.slice(1)) : NaN;
        if (!Number.isInteger(gear) || gear < -1 || gear > 10) return;
        this.hasActualGear = true;
        this._gear(gear);
      },
      DataPowerTrain2: v => {
        if (this.hasActualGear) return;
        const raw = v && v.statusGearSelectionDrive;
        if (Number.isInteger(raw) && raw >= 1 && raw <= 13) this._gear(raw === 2 ? -1 : Math.max(0, raw - 4));
        else if (/^_[1-9]$/.test(raw)) this._gear(Number(raw.slice(1)));
        else if (raw === 'R') this._gear(-1);
        else if (raw === 'P' || raw === 'N' || raw === 'NP') this._gear(0);
      }
    });
    this.startAt = this.clock.now();
    this._watchSilent(0);
    // 即使基础声浪优先用扭矩，也用踏板识别踩油降挡和松油补转。
    this._watchPedal();
  }

  _watchPedal() {
    if (this.pedalOn) return;
    this.pedalOn = true;
    this.log.info('iconix: Gaspedal wird als Lastquelle abonniert');
    this._watch(IF.PEDAL, {
      AngleAcceleratorPedal: v => {
        const raw = pick(v, 'actualValueAngleAcceleratorPedal');
        this._first('pedal', v);
        if (raw === null) return;
        const pct = raw * 0.025;
        if (pct < -2 || pct > 102) return;
        this.v.pedal = clamp(pct, 0, 100); this.v.pedalAt = this.clock.now();
        // 记住发生在两次转速回调之间的短促踩踏。
        if (this.v.pedal > 3) this.demandAt = this.v.pedalAt;
        this._sampleSoon();
      }
    });
  }

  stop() {
    this.stopped = true;
    if (this.silentTimer) clearTimeout(this.silentTimer);
    this.watches.forEach(w => { try { if (w && w.shutdown) w.shutdown(); } catch (e) { /* 忽略关闭异常。 */ } });
    this.watches = [];
  }

  // signals.watch 异步返回 { iface, available, proxy, error, shutdown }。
  _watch(iface, handlers, attempt) {
    const n = attempt || 0;
    const again = () => {
      if (this.stopped) return;
      const t = setTimeout(() => { if (!this.stopped) this._watch(iface, handlers, n + 1); }, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]);
      if (t.unref) t.unref();
    };
    // 永久缺失的接口无需重试，例如不支持该信号的车辆或离线预览。
    const never = e => /no SOME\/IP config|native module not available|^preview$/.test(String(e));
    if (iface === IF.CDS) this.cds = handlers;
    let p;
    try { p = this.signals.watch(iface, '1', handlers, this.log); } catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(w => {
      if (!w) return;
      if (w.error) {
        if (n < 3 || n % 10 === 0) this.log.warn('iconix: ' + iface + ' nicht verfügbar' + (n ? ' (Versuch ' + (n + 1) + ')' : '') + ': ' + w.error);
        try { if (w.shutdown) w.shutdown(); } catch (e) { /* 忽略关闭异常。 */ }   // 关闭未完成的订阅。
        if (!never(w.error)) again();
        return;
      }
      if (this.stopped) { try { if (w.shutdown) w.shutdown(); } catch (e) { /* 忽略关闭异常。 */ } return; }
      this.watches.push(w);
      if (iface === IF.CDS) this.cdsWatch = w;
      this.log.info('iconix: ' + iface + ' abonniert' + (n ? ' (Versuch ' + (n + 1) + ')' : ''));
    }).catch(e => { this.log.warn('iconix: watch ' + iface + ' fehlgeschlagen: ' + (e && e.message)); again(); });
  }

  // 转速订阅已建立但一直无数据时，重新订阅，车辆服务可能还未就绪。
  _watchSilent(n) {
    this.silentTimer = setTimeout(() => {
      if (this.stopped || this.v.rpmAt) return;
      const old = this.cdsWatch;
      if (old) {
        this.log.warn('iconix: noch keine Drehzahl – abonniere neu (' + (n + 1) + ')');
        this.cdsWatch = null;
        this.watches = this.watches.filter(w => w !== old);
        try { if (old.shutdown) old.shutdown(); } catch (e) { /* 忽略关闭异常。 */ }
        this._watch(IF.CDS, this.cds);
      }
      this._watchSilent(n + 1);
    }, SILENT_MS[Math.min(n, SILENT_MS.length - 1)]);
    if (this.silentTimer.unref) this.silentTimer.unref();
  }

  // 记录前几条原始值，便于核对比例。
  _first(name, v) {
    const n = this.logged[name] || 0;
    if (n < 3) {
      this.logged[name] = n + 1;
      try { this.log.info('iconix: raw ' + name + ' = ' + JSON.stringify(v)); } catch (e) { /* 忽略日志异常。 */ }
    }
  }

  fresh(key, ms) {
    const at = this.v[key + 'At'];
    return !!at && this.clock.now() - at < (ms || FRESH_MS);
  }

  /* 当前车速（km/h）独立于转速；发动机关闭滑行时可能不再上报转速。 */
  speedAvailable() { return !!this.v.speedAt && this.clock.now() - this.v.speedAt < SPEED_FRESH_MS; }
  speed() { return this.speedAvailable() ? this.v.speed : 0; }

  _gear(gear) {
    const previous = this.gear;
    this.gear = gear;
    if (gear <= 0 || !(previous > 0)) this.gearChange = null;
    else if (gear !== previous) {
      const at = this.clock.now(), up = gear > previous;
      const recent = this.rpmHist.filter(point => at - point[0] <= SHIFT_LOOKBACK_MS);
      if (!recent.length) { this.gearChange = null; return; }
      const rpmBefore = recent.reduce((rpm, point) => up ? Math.max(rpm, point[1]) : Math.min(rpm, point[1]), recent[0][1]);
      this.gearChange = { at, up, rpmBefore };
    }
  }

  _confirmGearEffect(now, rpm, idle, throttleClosed) {
    const change = this.gearChange;
    const age = now - change.at;
    if (age > SHIFT_WINDOW_MS || (!change.up && !throttleClosed)) {
      this.gearChange = null;
      return;
    }
    // 升挡先收集掉转。降挡多等一会儿，以捕捉稍晚到达的踩油信号。
    if (age < (change.up ? UPSHIFT_SETTLE_MS : DOWNSHIFT_SETTLE_MS)) return;
    const drop = change.rpmBefore - rpm;
    if (change.up) {
      if (change.rpmBefore < idle + 700 || drop < UPSHIFT_MIN_DROP) return;
    } else if (change.rpmBefore < DOWNSHIFT_MIN_BEFORE || rpm < DOWNSHIFT_MIN_AFTER ||
        drop > -DOWNSHIFT_MIN_RISE) return;
    this.gearChange = null;
    this.effectFromGear = true;
    if (change.up) {
      this.shiftRpm = change.rpmBefore;
      this.shiftDrop = drop;
    }
    return change.up ? 'shift' : 'downshift';
  }

  // 用实测转速和未平滑负载判断事件，避免合成补油影响识别。
  _effect(now, rpm, load, coast, idle, inferred, throttleClosed) {
    // 最后已知车速用于判定车辆是否在行驶；信号只在变化时上报，长时间匀速不能当作数据过期。
    const speed = this.v.speedAt ? this.v.speed : 0, prev = this.effectAt;
    this.effectAt = now;
    // 转速回调可能只在变化时到达，间隔超过 300ms 并不表示数据中断。
    // 车速只在变化时上报，长时间匀速时保持最后已知值；只有从未收到才视为 0。
    if (!prev || speed < 10 || rpm < idle + 400) {
      this.gearChange = null;
      this.pull = null;
      return;
    }
    if (this.gearChange) {
      // 确认真实换挡时暂停推断，但不立即丢弃拉转状态：换挡信号常与收油同时发生，
      // 若换挡未构成有效音效，随后的滑行仍应能触发收油回火。
      this.effectCooldown = Math.max(this.effectCooldown || 0, this.gearChange.at + 400);
      const gearEffect = this._confirmGearEffect(now, rpm, idle, throttleClosed);
      if (gearEffect) this.pull = null;
      return gearEffect;
    }
    if (this.gear <= 0 || now < this.effectCooldown) {
      this.pull = null;
      return;
    }
    let p = this.pull;
    if (p && now - p.at > PULL_GAP_MS) this.pull = p = null;
    if (!p) {
      if (load >= 0.16 && !coast && rpm >= idle + 850)
        this.pull = { at:now, start:now, rpm, speed, load };
      return;
    }
    if (load >= 0.16 && !coast && rpm >= p.rpm - 100) {
      p.rpm = rpm; p.at = now; p.speed = speed; p.load = load; p.lift = 0;
      return;
    }
    if (p.at - p.start < 50) return;
    // 换挡前也可能短暂断扭矩，稍等再确认收油。
    if (coast && !p.lift) p.lift = now;
    if (!coast) p.lift = 0;
    const drop = p.rpm - rpm;
    let event;
    if (this.gear === undefined && drop >= Math.max(260, p.rpm * 0.09) && drop < p.rpm * 0.48 &&
        drop >= (now - p.at) * 1.05 && load >= (inferred ? 0.18 : 0.10) && !coast) event = 'shift';
    else if (p.lift && now - p.lift >= OVERRUN_CONFIRM_MS && drop >= -30 &&
        drop < Math.max(260, p.rpm * (this.gear > 0 ? 0.5 : 0.13))) event = 'overrun';
    if (event) {
      if (event === 'overrun') this.liftLoad = p.load;
      else {
        // 回退推断也保留换挡前转速和掉转量。
        this.shiftRpm = p.rpm;
        this.shiftDrop = drop;
      }
      this.pull = null;
      this.effectCooldown = now + 400;
    }
    return event;
  }

  /** 当前回火/换挡识别的内部状态，供音频诊断与车机日志判断触发条件卡在哪一步。 */
  trace() {
    const st = this.lastState;
    if (!st) return 'FX 状态: 无车况数据';
    const now = this.clock.now();
    const p = this.pull, gc = this.gearChange;
    const parts = [
      'FX 状态: rpm=' + Math.round(st.rpm), 'src=' + st.src,
      'load=' + st.load.toFixed(2), 'speed=' + st.speed.toFixed(0) +
        '(' + (this.v.speedAt ? Math.round((now - this.v.speedAt) / 100) / 10 : '?') + 's前)',
      'gear=' + (this.gear === undefined ? '?' : this.gear),
      'ped=' + (st.pedalKnown ? st.pedal.toFixed(0) : '?'),
      'coast=' + (st.coast ? 1 : 0), 'thr=' + (st.throttleClosed ? 1 : 0)
    ];
    parts.push('pull=' + (p ? Math.round(p.rpm) + '/' + p.load.toFixed(2) + '/' +
      Math.round(now - p.at) + 'ms' + (p.lift ? '/c' + Math.round(now - p.lift) : '') : '-'));
    parts.push('shift=' + (gc ? (gc.up ? 'U' : 'D') + '/' + Math.round(now - gc.at) + 'ms' : '-'));
    parts.push('cd=' + Math.max(0, Math.round((this.effectCooldown || 0) - now)));
    parts.push('fx=' + (st.effect || '-'));
    return parts.join(' ');
  }

  /** 扭矩/踏板回调变化时立即补一次判定；转速数据需足够新，并限制最小间隔避免刷爆判定。 */
  _sampleSoon() {
    if (this.stopped) return;
    const now = this.clock.now();
    if (!this.v.rpmAt || now - this.v.rpmAt > 1500) return;
    if (now - this.lastSampleAt < SIGNAL_SAMPLE_GAP_MS) return;
    this._sample();
  }

  _sample() {
    const cfg = this.getCfg();
    const now = this.clock.now();
    this.lastSampleAt = now;
    const rpm = this.v.rpm;
    let load = 0, overrun = false, inferred = false, src = cfg.loadSource;
    const torqueFresh = this.fresh('torque', LOAD_FRESH_MS), pedalFresh = this.fresh('pedal', LOAD_FRESH_MS);
    if (src === 'auto') {
      // 最近 1.5 秒有更新的信号优先；两者都长时间未变时，使用最后更新的那一路状态量，最后才退回转速估算。
      if (this.fresh('torque')) src = 'torque';
      else if (this.fresh('pedal')) src = 'pedal';
      else if (torqueFresh || pedalFresh) src = (torqueFresh ? this.v.torqueAt : -1) >= (pedalFresh ? this.v.pedalAt : -1) ? 'torque' : 'pedal';
      else src = 'rpm';
    }
    // 保留 600ms 转速历史供换挡识别；变化率只取最近约 250 毫秒（rpm/s）。
    this.rpmHist.push([now, rpm]);
    while (this.rpmHist.length > 2 && now - this.rpmHist[0][0] > RPM_HIST_MS) this.rpmHist.shift();
    let h0 = this.rpmHist[this.rpmHist.length - 1];
    for (let i = this.rpmHist.length - 1; i >= 0; i--) {
      if (now - this.rpmHist[i][0] <= SLOPE_WINDOW_MS) h0 = this.rpmHist[i];
      else break;
    }
    const dt = (now - h0[0]) / 1000;
    const slope = dt > 0.05 ? (rpm - h0[1]) / dt : 0;

    if (src === 'torque' && torqueFresh) {
      load = clamp(this.v.torque / (cfg.maxTorque || 400), 0, 1);
      overrun = this.v.torque < -3 && rpm > cfg.carIdle + 300;
    } else if (src === 'pedal' && pedalFresh) {
      load = this.v.pedal / 100;
      overrun = this.v.pedal < 1 && rpm > cfg.carIdle + 400;
    } else {
      inferred = true;
      // 缺少直接负载信号时，用转速变化率估算。
      load = clamp(slope / 1500, 0, 1);
      overrun = slope < -300 && rpm > cfg.carIdle + 400;
    }
    const prev = this.rpmHist[this.rpmHist.length - 2];
    // 仅有转速时，250 毫秒斜率可能滞后。等待掉转后出现回升，持续快速掉转本身不足以判断升挡。
    const recent = prev && now > prev[0] ? (rpm - prev[1]) * 1000 / (now - prev[0]) : 0;
    const useRecent = inferred && this.pull;
    // 某些车收油时扭矩接近零，而不会报负值。
    const coasting = useRecent ? recent < -220 :
      overrun || (!inferred && load <= 0.025 && recent <= 100);
    // 用平滑及补油前的驾驶员需求结束连响。优先看真实踏板；没踏板时保守参考扭矩，因为自动补油也可能产生正扭矩。
    const pedalKnown = this.fresh('pedal', LOAD_FRESH_MS);
    const liftResume = pedalKnown ? this.v.pedal > 3 : inferred ? recent > 300 : !overrun && load > 0.08;
    const demandKnown = pedalKnown || !inferred;
    const pedalOpen = pedalKnown ? this.v.pedal > 3 : !inferred && load > 0.06;
    if (pedalOpen) this.demandAt = now;
    const throttleClosed = demandKnown && !pedalOpen &&
      (this.demandAt === undefined || now - this.demandAt >= CLOSED_THROTTLE_MS);
    this.liftLoad = undefined;
    this.shiftRpm = this.shiftDrop = undefined;
    this.effectFromGear = false;
    const effect = this._effect(now, rpm, useRecent ? clamp(recent / 1500, 0, 1) : load,
      coasting, cfg.carIdle, inferred, throttleClosed);
    const effectSpeed = this.v.speedAt ? this.v.speed : 0;
    this.lastState = { now: now, rpm: rpm, load: useRecent ? clamp(recent / 1500, 0, 1) : load,
      src: src, speed: effectSpeed, coast: coasting, overrun: overrun, inferred: inferred,
      throttleClosed: throttleClosed, pedalKnown: pedalKnown, pedal: this.v.pedal, effect: effect };
    // 行驶时每 3 秒记录一次触发状态，便于从车机日志判断回火/换挡为何没有触发。
    if (effectSpeed >= 10 && rpm >= cfg.carIdle + 400 && (!this.lastTraceLog || now - this.lastTraceLog >= 3000)) {
      this.lastTraceLog = now;
      try { this.log.info('iconix: ' + this.trace()); } catch (e) { /* 忽略日志异常。 */ }
    }
    // 降挡补油时转速可能快速上升而扭矩很小。短暂抬高负载，让声底表现出补油。
    if (slope > 900 && rpm > cfg.carIdle + 200) {
      // 延长补油前，只保留尚未过期的较高估算值。
      const prev = this.blipUntil > now ? this.blip || 0 : 0;
      this.blipUntil = now + 250;
      this.blip = Math.max(prev, clamp((slope - 900) / 2500, 0.25, 0.75));
    }
    if (this.blipUntil > now) { load = Math.max(load, this.blip); overrun = false; } else this.blip = 0;
    // 平滑负载以避免跳变噪声，负载上升比下降跟得更快。
    this.load += (load - this.load) * (load > this.load ? 0.6 : 0.4);

    // 趋势反转、熄火或数据中断时停止外推。
    const ahead = prev && now - prev[0] <= 220 && rpm > 300 && prev[1] > 300 &&
      (rpm - prev[1]) * slope > 0 ? clamp(slope * PREDICT_S, -PREDICT_MAX, PREDICT_MAX) : 0;
    this.emit('sample', {
      rpm: Math.max(0, rpm + ahead),
      measuredRpm: rpm,
      load: this.load,
      speed: effectSpeed,
      overrun: overrun, effect: effect, liftLoad: this.liftLoad,
      liftResume: liftResume, effectFromGear: this.effectFromGear,
      shiftRpm: this.shiftRpm, shiftDrop: this.shiftDrop,
      src: src, gear: this.gear,
      at: now
    });
  }
}

module.exports = VehicleFeed;
module.exports.IF = IF;
module.exports.RETRY_MS = RETRY_MS;
module.exports.SILENT_MS = SILENT_MS;
module.exports.driveModeOf = driveModeOf;
