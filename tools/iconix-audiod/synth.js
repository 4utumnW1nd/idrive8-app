/*
 * 模拟声浪的燃油与电机声合成器，第 2 版，采用基于物理的模型。
 * 在车机 Node 8 音频服务及应用的备用路径中运行，使用 ES2017 语法。
 * 创建 IconixSynth(48000)，用 configure 设置音色和音量，用 setParams 设置转速、负载、车速和是否收油，再用 render 向交错的双声道浮点缓冲区写入采样并返回峰值。
 * 燃油模型参考 Baldan 等（2015）的发动机声合成论文及 engine-sound-lab、ice-engine-simulator 的思路和参数量级。
 * 曲轴以 720° 为一个点火周期。按点火顺序为各缸生成排气压力脉冲，升沿较缓，排气提前开启后快速下降并拖尾。脉冲宽度随转速、尖锐度随负载变化，引入逐周期和逐缸差异。
 * 两排歧管分别通过不同长度的波导汇入集气管和主管。主管末端产生反相反射，随后经梳状消声器、低通和末端辐射。辐射由气流及滤波后的变化率组成，再去除直流分量。低通后的点火脉冲用来模拟车身传入的低频振动。
 * 脉冲最短升沿 0.7 毫秒，平滑负载变化以避免突发杂音。只给脉冲加少量纹理噪声。
 * 车厢模型增强 60～90 Hz 的共鸣，经约 2～3 kHz 低通、软饱和和 6.5 kHz 保护低通。
 * 发动机声来自压力脉冲。车内以低阶成分为主，约 2 kHz 以上被强烈衰减。半阶成分由点火顺序、歧管分组和各缸差异共同形成。
 * 每个采样只处理少量活跃脉冲、4 条延迟线和约 8 个双二阶滤波器。控制量每 CR（32 个采样）更新，音频循环内无内存分配。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./profiles'));
  else root.IconixSynth = factory(root.IconixProfiles);
})(typeof self !== 'undefined' ? self : this, function (Profiles) {
  'use strict';

  var TWO_PI = Math.PI * 2;
  var CR = 32;               // 控制周期。
  var INV32 = 1 / 4294967296;
  var C_EXH = 520;           // 热排气中的声速，单位 m/s。
  var MAXP = 24;             // 高转速区的重叠脉冲峰值接近上限。在饱和前提升更易感知的 200～600 Hz，从最高转速的一半起逐步增加到音色的 topDb，增加厚度并限制尖峰。
  var TOP_HZ = 330, TOP_Q = 0.55, TOP_DB = 3, TOP_FROM = 0.45, TOP_FULL = 0.85;
  // 100% 音量相当于旧版的 150%，超过 1 的部分交由限幅器处理。
  var VOL_SCALE = 1.5;
  // 驾驶模式决定声浪的激进程度。-1 为节能，0 为舒适，1 为运动，1.4 为运动增强。切换约用 1 秒平滑过渡。
  var MODE_AGG = { eco: -1, comfort: 0, sport: 1, sportplus: 1.4 };
  // 随车速增加补偿风噪和胎噪。50 km/h 开始，130 km/h 达到 cfg.speedVol。
  var SPD_FROM = 50, SPD_FULL = 130;
  // 声音模拟起动机带转、点火升转和回落至怠速。起动机阶段约 0.25 秒，之后立即跟随实测转速，叠加短暂衰减的升转效应，避免固定曲线造成延迟。
  var START_CRANK = 0.25, START_END = 1.1;
  // 在两次转速上报之间外推，最长 RPM_AHEAD，斜率上限 RPM_GLITCH，单位为每秒转速变化。
  var RPM_AHEAD = 180, RPM_GLITCH = 9000, RPM_RATE_MAX = 2500;   // 对换挡等快速变化限制外推，减少声调过冲。
  var DUCK_GAIN = 0.25;      // 通话或播报时衰减约 12 dB。
  var LIM_FROM = 0.9, LIM_SLOPE = 0.45;
  // 电平映射替代容易抹平部分负荷和全油门差异的压缩器。以约 67% 音量下的满幅峰值为参考。
  // 用怠速无负荷基准、负载、转速比例的 1.3 次方以及收油增量算出目标电平。最高 MAP_TOP_DB，剩余峰值由限幅器处理，再计入音色的 levelDb。
  // 映射思路参考 Sound Drive 的衍生项目 TomWrks Sound 1.4.0（pnda420/sounds，MIT）。
  var MAP_BASE_DB = -12, MAP_LOAD_DB = 8, MAP_RPM_DB = 10, MAP_OVR_DB = 1, MAP_TOP_DB = 4;
  // 归一化参考为约 200 毫秒的有效值乘以 MAP_CREST（约 8 dB 峰值因数），并受 MAP_PK_SHARE 的峰值下限约束。快速降低增益，约 200 毫秒恢复。静音后以 1 / PK_FLOOR_START 起步。
  var MAP_UP_S = 0.15;
  var MAP_CREST = 2.5, MAP_PK_SHARE = 0.85, PK_FLOOR = 0.006, PK_SILENT = 0.004, PK_FLOOR_START = 0.3;

  function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }
  function finite(x, d) { return (typeof x === 'number' && isFinite(x)) ? x : d; }
  // 超过 0.8 开始软限幅，避免在 1 处硬削波。
  function softLimit(s) { var a = s < 0 ? -s : s, y = 0.85 + 0.13 * Math.tanh((a - 0.85) / 0.13); return s < 0 ? -y : y; }
  function val(v, d) { return v == null ? d : v; }
  function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
  // 高转速和大转速落差时，音效达到原电平。较低转速或较小落差只衰减，以保留限幅余量。
  function effectRpmGain(rpm) { return 0.30 + 0.70 * smooth((rpm - 1500) / 2700); }
  function upshiftGain(rpmBefore, drop) {
    return effectRpmGain(rpmBefore) * (0.25 + 0.75 * smooth((drop - 120) / 1100));
  }

  // ---------------------------------------------------------------------------
  // 合成组件。
  // ---------------------------------------------------------------------------
  /** RBJ 公式的双二阶滤波器，转置直接二型。 */
  function Biquad() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
  Biquad.prototype.set = function (type, f, q, sr, db) {
    f = clamp(f, 10, sr * 0.45);
    var w = TWO_PI * f / sr, cs = Math.cos(w), sn = Math.sin(w), al = sn / (2 * q);
    var A = Math.pow(10, (db || 0) / 40), b0, b1, b2, a0, a1, a2, sq;
    if (type === 'lp') { b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (type === 'hp') { b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = b0; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (type === 'bp') { b0 = al; b1 = 0; b2 = -al; a0 = 1 + al; a1 = -2 * cs; a2 = 1 - al; }
    else if (type === 'peak') { b0 = 1 + al * A; b1 = -2 * cs; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cs; a2 = 1 - al / A; }
    else { // 低频搁架滤波。
      sq = 2 * Math.sqrt(A) * al;
      b0 = A * ((A + 1) - (A - 1) * cs + sq); b1 = 2 * A * ((A - 1) - (A + 1) * cs); b2 = A * ((A + 1) - (A - 1) * cs - sq);
      a0 = (A + 1) + (A - 1) * cs + sq; a1 = -2 * ((A - 1) + (A + 1) * cs); a2 = (A + 1) + (A - 1) * cs - sq;
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
    return this;
  };
  Biquad.prototype.run = function (x) {
    var y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  };
  Biquad.prototype.reset = function () { this.z1 = 0; this.z2 = 0; };

  /** 延迟线长度为二的幂，使用线性插值。read(d) 读取 d 个采样前的值。 */
  function Delay(maxSamples) {
    var n = 1; while (n < maxSamples + 4) n <<= 1;
    this.buf = new Float32Array(n); this.mask = n - 1; this.size = n; this.w = 0;
  }
  Delay.prototype.read = function (d) {
    var p = this.w - d + this.size, i = p | 0, f = p - i, m = this.mask, b = this.buf;
    return b[i & m] + (b[(i + 1) & m] - b[i & m]) * f;
  };
  Delay.prototype.write = function (x) { this.buf[this.w] = x; this.w = (this.w + 1) & this.mask; };
  Delay.prototype.reset = function () { this.buf.fill(0); };

  function onePole(f, sr) { return 1 - Math.exp(-TWO_PI * f / sr); }

  // 为每缸生成固定的 [-1, 1] 个体偏差。
  function hash(i, salt) {
    var x = Math.sin((i + 1) * 12.9898 + salt * 78.233) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  }

  // ---------------------------------------------------------------------------
  // 每次切换音色时预处理模型参数。
  // ---------------------------------------------------------------------------
  function prepare(p) {
    if (p._prep) return p._prep;
    var r = { n: 0 };
    // 按 720° 周期内的角度对点火事件排序，记录缸组及各缸固定差异。
    var ev = p.layout.map(function (e, k) { return { a: (e[0] % 720) / 720, bank: e[1] ? 1 : 0, k: k }; })
      .sort(function (x, y) { return x.a - y.a; });
    var N = ev.length;
    r.n = N;
    r.ang = new Float64Array(N); r.bank = new Int8Array(N);
    r.trim = new Float64Array(N); r.uAmp = new Float64Array(N); r.uTime = new Float64Array(N); r.hdr = new Float64Array(N);
    var mean = 0, k2;
    for (k2 = 0; k2 < N; k2++) {
      r.ang[k2] = ev[k2].a; r.bank[k2] = ev[k2].bank;
      r.trim[k2] = 1 + hash(k2, 1) * 0.03;            // 固定 ±3% 的差异。
      r.uAmp[k2] = hash(k2, 2); r.uTime[k2] = hash(k2, 3);
      r.hdr[k2] = hash(k2, 4) * (p.headerSpread || 0); // 不等长的排气歧管，单位米。
      mean += r.uAmp[k2];
    }
    mean /= N;
    for (k2 = 0; k2 < N; k2++) r.uAmp[k2] -= mean;   // 零直流偏置，只调整平衡。
    r.cylVol = (p.displacement || 3) / N;
    p._prep = r;
    return r;
  }

  // ---------------------------------------------------------------------------
  function Synth(sampleRate) {
    this.sr = sampleRate || 48000;
    this.cfg = {
      enabled: true, profile: Profiles.DEFAULT,
      volume: 0.6, overrunLevel: 0, overrunTone: 'crisp', overrunPattern: 'series', shiftLevel: 0, intensity: 0.7, sport: false, duck: false, mode: null, hold: false,
      speedVol: 4, startSound: true, bassDb: 0, barkPct: 1,
      carIdle: 800, carRedline: 4800
    };
    this.target = { rpm: 800, load: 0, speed: 0, overrun: false };
    this.stale = false;
    this.pending = null;
    this.rpm = 800; this.load = 0; this.speed = 0;
    this.gain = 0; this.vol = 0; this.amp = 0; this.ampStep = 0;
    this.seed = 0x2545F491;
    this.cnt = 0;

    var sr = this.sr;
    function k(sec) { return 1 - Math.exp(-CR / (sr * sec)); }
    // 基于增益前峰值（约 250 毫秒衰减）和有效值（约 200 毫秒）计算归一化。
    this.prePk = 0; this.pkEnv = 0; this.kPk = Math.exp(-CR / (sr * 0.25)); this.preSq = 0; this.preN = 0; this.msEnv = 0;
    this.kMs = k(0.2); this.normG = 1 / PK_FLOOR_START; this.kNormUp = k(0.2); this.mapG = 0; this.kMapUp = k(MAP_UP_S);
    this.dly = new Float32Array(128); this.dlyI = 0;
    // 车机每秒约上报 10～20 次转速。这里记录音频时间、最近上报时间、斜率和间隔供外推使用。
    this.now = 0; this.rpmAt = -1; this.rpmRate = 0; this.rpmGap = 0;
    this.offTime = -1; this.startT = -1; this.runG = 0; this.kRun = k(0.08);      // 发动机停机时长（-1 表示运行中或未知）及启动音效进度。
    this.agg = 0; this.aggCab = 0; this.kAgg = k(1.0); this.barkMul = 1;
    this.kR = k(0.012); this.kL = k(0.04); this.kS = k(0.2); this.kG = k(0.12); this.kGd = k(0.07); this.kV = k(0.1);

    // 脉冲对象池。
    this.pR = new Float64Array(MAXP); this.pE1 = new Float64Array(MAXP); this.pE2 = new Float64Array(MAXP);
    this.pKr = new Float64Array(MAXP); this.pK1 = new Float64Array(MAXP); this.pK2 = new Float64Array(MAXP);
    this.pAmp = new Float64Array(MAXP); this.pTail = new Float64Array(MAXP); this.pNz = new Float64Array(MAXP);
    this.pWait = new Int32Array(MAXP); this.pBank = new Int8Array(MAXP); this.pOn = new Uint8Array(MAXP);
    this.pHigh = 0;

    // 管路最大延迟 60 毫秒。
    var maxD = Math.ceil(sr * 0.06);
    this.hdr0 = new Delay(maxD); this.hdr1 = new Delay(maxD); this.pipe = new Delay(maxD); this.cham = new Delay(maxD);

    // 滤波器。
    this.fMuff = new Biquad(); this.fCabin = new Biquad(); this.fCabin2 = new Biquad(); this.fBoom = new Biquad();
    this.fGuard = new Biquad(); this.fDc = new Biquad();
    this.fBass = new Biquad(); this.fTop = new Biquad(); this.topDb = 0;
    this.fGuard.set('lp', 6500, 0.71, sr); // 车厢低通之后只需二阶滤波。
    this.fDc.set('hp', 24, 0.7, sr);

    this.liftSeed = 0x3f0ca3;
    this.liftVoices = Array.from({length:6}, function () { return {active:false}; });
    this.liftSerial = 0;
    this._setProfile(this.cfg.profile);
    this._reset();
  }

  Synth.prototype._setProfile = function (id) {
    var p = Profiles.get(id), sr = this.sr;
    this.profile = p;
    this.cfg.profile = p.id;
    this.prep = prepare(p);
    var d = p.drive || 1.2;
    this.drive = d; this.driveNorm = (1 + d) / d;
    // 音色固定滤波器。
    this._setBoom();
    this.fCabin.set('lp', p.cabinHz || 2600, 0.6, sr); this.aggCab = 0; // 驾驶模式适配变更时重置控制值。
    this.fCabin2.set('peak', 1100, 0.9, sr, p.midDb || 0);
    var P = this.prep;
    this.dH0 = Math.max(2, 2 * (p.headerM || 0.75) * sr / C_EXH);
    this.dH1 = Math.max(2, 2 * (p.headerM || 0.75) * (p.headerRatio || 1.07) * sr / C_EXH);
    this.dPipe = 2 * (p.pipeM || 3) * sr / C_EXH;
    this.dCham = 2 * (p.chamberM || 0.38) * sr / C_EXH;
    this.kHdrLp = onePole(3200, sr); this.kPipeLp = onePole(p.pipeLp || 2200, sr); this.kChamLp = onePole(3500, sr);
    this.kRadLp = onePole(2000, sr); this.kNz = onePole(2000, sr);
    this.kVib = onePole(p.vibHz || 120, sr);
    this.bark = p.bark != null ? p.bark : 0.8; this.exMix = p.exhaust != null ? p.exhaust : 0.6; this.vibMix = p.vib != null ? p.vib : 1.5;
    // 将各缸不同歧管长度换算成采样延迟。
    this.hdrWait = new Int32Array(P.n);
    for (var i = 0; i < P.n; i++) this.hdrWait[i] = Math.max(0, Math.round(P.hdr[i] / C_EXH * sr));
  };

  /** 音色共鸣增强与用户设定的低音增益，单位 dB。 */
  Synth.prototype._setBoom = function () {
    var p = this.profile;
    this.bassSet = this.cfg.bassDb;
    this.fBoom.set('lowshelf', p.boomHz || 80, 0.7, this.sr, p.boomDb || 4);
    // 低音设定由饱和后的独立滤波器处理，避免低音增益被饱和压平。
    this.useBass = this.cfg.bassDb !== 0;
    if (this.useBass) this.fBass.set('lowshelf', 110, 0.7, this.sr, this.cfg.bassDb);
  };

  Synth.prototype.cancelLift = function () {
    this.lift = null;
    this.liftVoiceCount = 0;
    for (var i = 0; i < this.liftVoices.length; i++) this.liftVoices[i].active = false;
  };

  Synth.prototype._reset = function () {
    this.cancelLift();
    this.burst = null;
    this.phase = 0; this.dist = this.prep && this.prep.ang ? this.prep.ang[0] + 1e-6 : 0; this.next = 0;
    this.pOn.fill(0); this.pHigh = 0;
    this.hdr0.reset(); this.hdr1.reset(); this.pipe.reset(); this.cham.reset();
    this.hLp0 = 0; this.hLp1 = 0; this.pLp = 0; this.pLp2 = 0; this.cLp = 0; this.radLp = 0; this.yPrev = 0;
    this.nz1 = 0; this.nz2 = 0;
    this.cycVar = 0; this.bump = 0; this.vib1 = 0; this.vib2 = 0; this.combS = 0.2;
    this.fBass.reset(); this.fTop.reset();
    var fl = [this.fMuff, this.fCabin, this.fCabin2, this.fBoom, this.fGuard, this.fDc];
    for (var i = 0; i < fl.length; i++) fl[i].reset();
    // 重置电平测量，下一段声音以较低增益起步。
    this.prePk = 0; this.pkEnv = 0; this.preSq = 0; this.preN = 0; this.msEnv = 0; this.normG = 1 / PK_FLOOR_START;
    this.dly.fill(0); this.dlyI = 0;
  };

  Synth.prototype.rand = function () {
    var x = this.seed;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.seed = x | 0;
    return (x >>> 0) * INV32 * 2 - 1;
  };
  Synth.prototype.gauss = function () { return (this.rand() + this.rand() + this.rand()) * 0.577; };

  Synth.prototype.configure = function (c) {
    if (!c) return;
    for (var k in c) {
      if (!Object.prototype.hasOwnProperty.call(c, k) || k === 'profile') continue;
      if (Object.prototype.hasOwnProperty.call(this.cfg, k)) this.cfg[k] = c[k];
    }
    this.cfg.volume = clamp(finite(+this.cfg.volume, 0.8), 0, 1);
    this.cfg.intensity = clamp(finite(+this.cfg.intensity, 0.7), 0, 1);
    this.cfg.overrunLevel = clamp(Math.round(finite(+this.cfg.overrunLevel, 0)), 0, 3);
    this.cfg.shiftLevel = clamp(Math.round(finite(+this.cfg.shiftLevel, 0)), 0, 3);
    this.cfg.carIdle = clamp(finite(+this.cfg.carIdle, 800), 300, 2000);
    this.cfg.carRedline = clamp(finite(+this.cfg.carRedline, 4800), this.cfg.carIdle + 500, 12000);
    this.cfg.speedVol = clamp(finite(+this.cfg.speedVol, 4), 0, 8);
    this.cfg.bassDb = clamp(finite(+this.cfg.bassDb, 0), -8, 8);
    this.cfg.barkPct = clamp(finite(+this.cfg.barkPct, 1), 0.3, 1.6);
    if (this.cfg.bassDb !== this.bassSet && this.profile) this._setBoom();
    if (c.profile) {
      var want = Profiles.get(c.profile).id;
      // 淡出前选回当前音色时取消待处理的切换。
      if (want === this.cfg.profile) this.pending = null;
      else if (want !== this.pending) this.pending = want;
    }
  };

  Synth.prototype.setParams = function (p) {
    if (!p) return;
    var r = finite(+p.rpm, -1);
    // 发动机停机至少 0.3 秒（低于 150 rpm）后恢复转速，触发启动音效。
    if (r >= 300 && this.offTime >= 0.3 && this.cfg.startSound) this.startT = 0;
    if (r >= 0 && r < 150) { if (this.offTime < 0) this.offTime = 0; } else if (r >= 150) this.offTime = -1;
    var nr = clamp(finite(+p.rpm, this.target.rpm), 0, 12000);
    if (nr !== this.target.rpm) {
      // 用相邻两次上报计算斜率。换挡或数据中断造成的快速跳变不外推。
      var dt = this.rpmAt >= 0 ? this.now - this.rpmAt : 0, rate = 0;
      if (dt > 0.015 && dt < 0.3 && nr > 300 && this.target.rpm > 300) {
        rate = (nr - this.target.rpm) / dt;
        if (Math.abs(rate) > RPM_GLITCH) rate = 0;
        else if (rate * this.rpmRate > 0) rate = 0.7 * rate + 0.3 * this.rpmRate;
        this.rpmGap = this.rpmGap > 0 ? this.rpmGap * 0.85 + dt * 0.15 : dt;
      }
      this.rpmRate = rate; this.rpmAt = this.now; this.target.rpm = nr;
    }
    this.target.load = clamp(finite(+p.load, this.target.load), 0, 1);
    this.effectRpm = clamp(finite(p.measuredRpm, nr), 0, 12000);
    this.target.speed = clamp(finite(+p.speed, this.target.speed), 0, 400);
    this.target.overrun = !!p.overrun;
    var resumed = typeof p.liftResume === 'boolean' ? p.liftResume : !this.target.overrun && this.target.load > 0.12;
    if (resumed) this.lift = null;
    // 一次收油可产生多个脉冲，换挡事件只生成一声。
    if (p.effect === 'overrun') {
      if (this.cfg.overrunLevel && this._canBurst()) {
        var energy = clamp((finite(p.liftLoad, this.load) - 0.16) * 1.7, 0, 1.25);
        if (energy > 0.085) this.lift = { at:this.now, energy:energy,
          // 第一次点火立刻安排脉冲（不再等 18～96ms），后续脉冲才按随机间隔连响。
          next:this.now, first:true,
          until:this.now + Math.min(0.95, 0.3 + energy * 0.99),
          single:this.cfg.overrunPattern === 'single', heavy:this.cfg.overrunTone === 'heavy' };
      }
    } else if (p.effect === 'shift' || p.effect === 'downshift') {
      this.lift = null;
      var key = p.effect === 'shift' ? 'shiftLevel' : 'overrunLevel';
      if (this.cfg[key] && this._canBurst()) {
        var up = p.effect === 'shift';
        var center = up ? 820 : 1220;
        var gain = up ? upshiftGain(finite(p.shiftRpm, this.effectRpm), finite(p.shiftDrop, 400)) :
          effectRpmGain(this.effectRpm);
        this.burst = { key:key, shift:up, frame:0, seed:up ? 922033 : 552867,
          center:center, filter:new Biquad().set('bp', center, 0.75, this.sr),
          duration:up ? 0.102 : 0.13, hz:up ? 117 : 192, glide:up ? 390 : 520,
          bodyTime:up ? 0.027 : 0.034, snapTime:up ? 0.011 : 0.025,
          mix:up ? 0.27 : 0.56, gain:gain * (up ? 0.84 : 0.78) };
      }
    }
  };

  Synth.prototype._liftRandom = function () {
    var x = this.liftSeed;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.liftSeed = x;
    return (x >>> 0) * INV32;
  };

  Synth.prototype._scheduleLift = function (cyl) {
    var l = this.lift, now = this.now;
    if (now > l.until || this.effectRpm < Math.max(1300, this.cfg.carIdle + 400)) {
      this.lift = null;
      return;
    }
    if (now < l.next) return;
    // 最近负载与其衰减决定是否产生脉冲。触发时按转速设定增益，使降转过程中后续脉冲逐步减弱。
    var energy = l.energy * Math.exp(-(now - l.at) / 0.51);
    var opportunity = energy * clamp((this.effectRpm - 1450) / 2750, 0.1, 1);
    if (opportunity < 0.085) return;
    // 首个回火脉冲不掷概率骰子，保证松油门后第一时间出声；后续连响仍保留随机节奏。
    if (!l.first && this._liftRandom() > Math.min(0.68, opportunity * 0.79)) return;
    for (var i = 0; i < this.liftVoices.length; i++) {
      var v = this.liftVoices[i];
      if (v.active) continue;
      var gain = this._liftRandom(), gap = this._liftRandom(), tail = this._liftRandom();
      v.active = true;
      v.bank = this.prep.bank[cyl];
      v.frame = 0;
      v.width = Math.round(this.sr * (l.heavy ? 0.002 + 0.0025 * tail : 0.0018 + 0.002 * tail));
      v.heavy = l.heavy;
      v.gain = (0.4 + 0.74 * gain) * Math.sqrt(energy) * effectRpmGain(this.effectRpm) * (l.heavy ? 0.68 : 0.56) *
        (l.single ? 1.35 : 1);
      v.seed = this.liftSeed ^ 0x19a23f;
      v.noise = v.upper = v.lower = 0;
      v.decay = Math.exp(-1 / (v.width * 0.63));
      v.frontDecay = Math.exp(-1 / (this.sr * 0.0022));
      v.env = v.front = 1;
      this.liftVoiceCount++;
      this.liftSerial++;
      l.first = false;
      l.energy *= 0.79 + 0.09 * tail;
      l.next = now + (gap < 0.6 ? 0.022 + 0.071 * gap : 0.11 + 0.27 * (gap - 0.6));
      if (l.single) this.lift = null;
      return;
    }
  };

  Synth.prototype._liftPressure = function (bank) {
    var sum = 0;
    for (var i = 0; i < this.liftVoices.length; i++) {
      var v = this.liftVoices[i];
      if (!v.active || v.bank !== bank) continue;
      var n = v.frame++, w = v.width;
      if (n >= 5 * w) { v.active = false; this.liftVoiceCount--; continue; }
      var pressure = n < w ? Math.sin(Math.PI * n / w) :
        n < 3 * w ? -0.5 * Math.sin(Math.PI * (n - w) / (2 * w)) : 0;
      var x = v.seed;
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5; v.seed = x;
      var white = (x >>> 0) * INV32 * 2 - 1;
      v.noise += 0.28 * (white - v.noise);
      var crack = (white - 0.45 * v.noise) * (v.heavy ? 0.51 : 0.40) * Math.min(1, n / 9) * v.env;
      v.env *= v.decay;
      if (v.heavy) sum += v.gain * (pressure + crack);
      else {
        v.upper += 0.52 * (white - v.upper);
        v.lower += 0.17 * (white - v.lower);
        var front = (v.upper - v.lower) * Math.min(1, n / 6) * v.front;
        v.front *= v.frontDecay;
        sum += v.gain * (0.64 * pressure + 0.47 * crack + 2.5 * front);
      }
    }
    return sum;
  };

  Synth.prototype._canBurst = function () {
    var c = this.cfg;
    return c.enabled && c.volume > 0 && !c.hold && !c.duck && !this.stale && !this.pending &&
      this.startT < 0 && this.target.rpm > c.carIdle + 250 && this.target.speed >= 10;
  };

  // 每次换挡生成一个压力瞬态，使用离线试听的包络。
  Synth.prototype._burstSample = function () {
    var b = this.burst, t = b.frame++ / this.sr;
    if (t >= b.duration) { this.burst = null; return 0; }
    var seed = b.seed;
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    b.seed = seed;
    var shell = smooth(t / 0.0018) * smooth((b.duration - t) / 0.009);
    var phase = TWO_PI * (b.hz * t - 0.5 * b.glide * t * t);
    var body = (Math.sin(phase) + 0.20 * Math.sin(2.06 * phase)) * Math.exp(-t / b.bodyTime);
    var pressure = b.filter.run(seed / 2147483648 + 0.38 * Math.sin(TWO_PI * b.center * t));
    var snap = pressure * Math.exp(-t / b.snapTime);
    return shell * b.gain * ((1 - b.mix) * body + b.mix * snap) *
      this.cfg[b.key] * this.gain * this.runG * Math.min(1, this.vol);
  };

  // 在相邻转速上报间按斜率外推，最多到预计的下次上报时间，之后回到末次实测值。这样可减轻加速时的阶梯感。
  Synth.prototype._rpmNow = function () {
    var r = this.target.rpm;
    if (this.rpmRate === 0 || this.rpmAt < 0) return r;
    var age = this.now - this.rpmAt, win = Math.min(this.rpmGap, 0.1);
    var d = clamp(this.rpmRate, -RPM_RATE_MAX, RPM_RATE_MAX) * Math.min(age, win) * 0.9;
    if (age > win) { d *= 1 - (age - win) / 0.12; if (age > win + 0.12) { d = 0; this.rpmRate = 0; } }
    return Math.max(0, r + clamp(d, -RPM_AHEAD, RPM_AHEAD));
  };

  // 将实测转速映射到音色定义的虚拟转速。
  Synth.prototype._virtualRpm = function (real) {
    var p = this.profile, c = this.cfg;
    if (real < 100) return 0;
    var x = (real - c.carIdle) / (c.carRedline - c.carIdle);
    return clamp(p.idleRpm + x * (p.maxRpm - p.idleRpm), p.idleRpm * 0.6, p.maxRpm * 1.03);
  };

  // ---------------------------------------------------------------------------
  // 控制周期更新。
  // ---------------------------------------------------------------------------
  Synth.prototype._control = function () {
    var c = this.cfg, sr = this.sr;
    this.now += CR / sr;
    if (this.pending && this.gain < 0.01) {
      this._setProfile(this.pending);
      this.pending = null;
      this._reset();
    }
    var p = this.profile;
    // 路由连接中、断开或转动旋钮时平滑淡出，可听后再淡入。
    if (this.burst && (!this._canBurst() || !c[this.burst.key])) this.burst = null;
    if ((this.lift || this.liftVoiceCount) && (!this._canBurst() || !c.overrunLevel)) this.cancelLift();
    var tgtGain = (c.enabled && !c.hold && !this.stale && !this.pending) ? 1 : 0;
    // 音量曲线为 v 的 1.5 次方，当前 60% 约等于旧版 70%。超过 1 的增益按 0.75 次方送入限幅。各音色由电平映射归一化后加上 levelDb。
    var vk = c.sport ? 1.3 : 1;
    var vc = Math.pow(c.volume * VOL_SCALE, 1.5), vLin = vc > 1 ? Math.pow(vc, 0.75) : vc;
    var aggT = MODE_AGG[c.mode] || 0;
    this.agg += (aggT - this.agg) * this.kAgg;
    var tgtVol = vLin * vk * (c.duck ? DUCK_GAIN : 1) * (1 + (this.agg < 0 ? 0.3 : 0.2) * this.agg);
    // 取增益前上一块的峰值和有效值，时间常数约为 250 和 200 毫秒。音频延迟两个控制周期，让测量与之后施加增益的采样一致。
    this.pkEnv = this.prePk > this.pkEnv ? this.prePk : this.pkEnv * this.kPk;
    if (this.preN) { var ms = this.preSq / this.preN; this.msEnv += (ms - this.msEnv) * this.kMs; }
    this.prePk = 0; this.preSq = 0; this.preN = 0;
    // 归一化增益快速下降，约 200 毫秒升回。静音时保持增益，防止下一个点火脉冲突然被满增益放大。
    var nG = 1 / Math.max(Math.sqrt(this.msEnv) * MAP_CREST, this.pkEnv * MAP_PK_SHARE, PK_FLOOR);
    if (nG < this.normG) this.normG = nG;
    else if (this.pkEnv > PK_SILENT) this.normG += (nG - this.normG) * this.kNormUp;
    if (this.offTime >= 0) this.offTime += CR / sr;
    var rpmT = this._virtualRpm(this._rpmNow()), loadT = this.target.load;
    if (this.startT >= 0) {
      var st = this.startT, idle = p.idleRpm;
      if (st < START_CRANK) { rpmT = 230 + 50 * Math.sin(st * 40); loadT = 0.12; }            // 起动机带转。
      else { var d = (st - START_CRANK) / (START_END - START_CRANK), fl = Math.exp(-3.5 * d);       // 发动机点火。
        rpmT = Math.max(rpmT, idle * (1 + 0.45 * fl)); loadT = Math.max(loadT, 0.55 * fl); }
      this.startT += CR / sr;
      if (this.startT >= START_END || this.target.rpm < 100) this.startT = -1;
    }
    this.rpm += (rpmT - this.rpm) * this.kR;
    this.load += (loadT - this.load) * this.kL;
    this.speed += (this.target.speed - this.speed) * this.kS;
    this.gain += (tgtGain - this.gain) * (tgtGain < this.gain ? this.kGd : this.kG); // 淡出快于淡入。
    this.vol += (tgtVol - this.vol) * this.kV;
    var xr = clamp(this.rpm / p.maxRpm, 0, 1);
    var spd = clamp((this.speed - SPD_FROM) / (SPD_FULL - SPD_FROM), 0, 1);
    // 从静止恢复转速时淡入约 80 毫秒，压住首个点火脉冲。
    this.runG += ((this.rpm > 30 ? 1 : 0) - this.runG) * this.kRun;
    // 怠速、滑行和部分负载音量较低，满负载最高。收油声比带负载时轻，随转速上升。另按车速补偿风噪和胎噪。
    var ld = smooth(this.target.overrun ? 0 : clamp(this.load * 1.25, 0, 1)), x13 = Math.pow(xr, 1.3);
    var mapDb = this.target.overrun ? MAP_BASE_DB + MAP_OVR_DB + 0.7 * MAP_RPM_DB * x13 : MAP_BASE_DB + MAP_LOAD_DB * ld + MAP_RPM_DB * x13;
    mapDb = Math.min(MAP_TOP_DB, mapDb) + val(p.levelDb, 0) + c.speedVol * smooth(spd);
    // 增大电平按 MAP_UP_S 渐入，降低立即生效。负载跳变本身已抬高合成峰值，避免同时抬高目标电平造成削波。
    var mapT = Math.pow(10, mapDb / 20);
    this.mapG = mapT < this.mapG ? mapT : this.mapG + (mapT - this.mapG) * this.kMapUp;
    var newAmp = this.gain * this.vol * this.runG * this.mapG * this.normG;
    // 限幅器整体降低过响的片段，避免裁平波形。峰值超过 LIM_FROM 后按 LIM_SLOPE 增长，保留负载和驾驶模式的响度差异。
    var pk = newAmp * this.pkEnv;
    if (pk > LIM_FROM) newAmp = (LIM_FROM + (pk - LIM_FROM) * LIM_SLOPE) / this.pkEnv;
    if (newAmp < 1e-5 && tgtGain === 0) newAmp = 0;
    this.ampStep = (newAmp - this.amp) / CR;
    this._controlComb();
  };

  Synth.prototype._controlComb = function () {
    var p = this.profile, P = this.prep, c = this.cfg, sr = this.sr;
    // 运动模式主要在带负载时作用，避免怠速和滑行时过尖。节能模式全程生效。
    var rpm = this.rpm, load = this.load;
    var agg = this.agg > 0 ? this.agg * clamp(0.2 + 0.8 * (this.target.overrun ? 0 : load), 0, 1) : this.agg;
    var inten = clamp(c.intensity * (1 + 0.35 * agg), 0.1, 1.3);
    // 驾驶模式与 barkPct 决定消声器和车厢滤波器的开放程度，以及排气声的占比。节能较闷，运动较通透，变化足够大才重算。
    var bk = c.barkPct, open = Math.pow(bk, 0.8);
    // 音色设置也会改变带负载时排气声的明亮程度。
    var tone = (c.intensity - 0.7) * (0.35 + 0.65 * load);
    var cabF = (p.cabinHz || 2600) * (1 + 0.2 * agg) * Math.pow(bk, 0.6) * Math.exp(4.4 * tone);
    this.barkMul = clamp(1 + 0.5 * agg, 0.5, 1.7) * c.barkPct * Math.exp(1.6 * tone);
    if (Math.abs(cabF - this.aggCab) > 15) { this.aggCab = cabF; this.fCabin.set('lp', cabF, 0.6, sr); }
    this.exMixEff = this.exMix * (0.55 + 0.45 * bk) * (1 + 0.45 * tone);
    var x = clamp(rpm / p.maxRpm, 0, 1.1);
    // 高转速增强，带负载时多于滑行。分小步调整，0 dB 为单位增益。
    var td = val(p.topDb, TOP_DB) * smooth((x - TOP_FROM) / (TOP_FULL - TOP_FROM)) * (this.target.overrun ? 0.3 : 0.5 + 0.5 * Math.min(1, load * 1.5));
    if (Math.abs(td - this.topDb) > 0.1) { this.topDb += clamp(td - this.topDb, -0.15, 0.15); this.fTop.set('peak', TOP_HZ, TOP_Q, sr, this.topDb); }
    // 每个采样推进曲轴角度，用 720° 周期的比例表示，并体现怠速波动。
    this.dph = rpm > 30 ? rpm / 120 / sr : 0;
    this.rip = 0.05 * clamp(Math.pow(p.idleRpm / Math.max(rpm, 1), 2), 0, 1) * (p.idleRip || 1);
    // 将排气门提前开启的角度区间换算为脉冲时间常数。
    var trev = 60 / Math.max(rpm, 200);
    var tb = (p.blowdown || 62) / 360 * trev;
    var d1 = clamp(tb / 2.2, 0.00035, 0.009);
    var d2 = clamp(150 / 360 * trev * 0.5, 0.0012, 0.03);
    var d1Red = clamp((p.blowdown || 62) / 360 * (60 / p.maxRpm) / 2.2, 0.00035, 0.009);
    var effLoad = this.target.overrun ? 0 : load;
    // 高负载升沿更快、声音更亮。收油和部分负载时较柔和低沉。
    var soft = 1 + 8 * Math.pow(1 - Math.min(1, effLoad * (0.4 + 0.6 * inten)), 2);
    // 车内脉冲升沿至少 0.7 毫秒，低转速时更长，避免听到尖锐的单次敲击。
    var rise = Math.max((0.00012 + 0.00022 * Math.sqrt(P.cylVol / 0.5)) * soft, 0.0008 + 0.0016 * clamp(1 - x * 1.6, 0, 1));
    this.kr = Math.exp(-1 / (sr * rise)); this.k1 = Math.exp(-1 / (sr * d1)); this.k2 = Math.exp(-1 / (sr * d2));
    // 同等气量压缩到更短脉冲时峰值流量升高，对增幅加以限制。
    var flow = Math.pow(d1Red / d1, p.flowExp || 0.55);
    // 收油时只有泵气和流动脉冲，较轻且低沉。无负载基准随转速上升，保留高转速滑行时的气流和机械声。
    var base = 0.18 + 0.32 * Math.pow(clamp((x - 0.2) / 0.6, 0, 1), 1.2);
    var comb = this.target.overrun ? Math.max(val(p.pump, 0.45) * (0.75 + 0.5 * Math.min(x, 1)), base * 0.9) : base + (1 - base) * Math.pow(load, 0.85 * (1 - 0.3 * agg));
    // 平滑换挡、松油等负载跳变以避免杂音。加油响应快于收油。
    this.combS += (comb - this.combS) * (1 - Math.exp(-CR / (sr * (comb > this.combS ? 0.05 : 0.08))));
    comb = this.combS;
    var cylF = Math.pow(P.cylVol / 0.5, 0.35) / Math.sqrt(Math.max(1, P.n) / 4) * clamp(rpm / 250, 0, 1);
    // 无负载脉冲较软，补偿高转速区的电平损失。
    var noLoadLift = 1 + 1.8 * clamp(1 - effLoad * 6, 0, 1) * clamp((x - 0.25) / 0.6, 0, 1);
    // 高转速短脉冲的可听能量下降。实测最高转速 90% 处约为 30% 处的三分之一，在压缩前补偿。
    var rpmComp = 1 + 2.4 * Math.pow(clamp((x - 0.3) / 0.6, 0, 1), 1.2);
    this.pulseAmp = comb * flow * cylF * noLoadLift * rpmComp;
    this.noiseAmt = val(p.rasp, 0.05) * (0.01 + 0.99 * effLoad * effLoad) * (0.3 + 0.7 * Math.min(x, 1));
    // 负载下的缸间差异产生半阶和低频轰鸣。
    this.unevW = (p.unev || 0) * Math.min(load, 1) * (0.3 + 0.7 * Math.pow(Math.min(x, 1), 2)) * (0.5 + inten);
    this.idleW = clamp(Math.pow(1 - (x - 0.06) / 0.35, 2), 0, 1) * (x < 0.41 ? 1 : 0);
    // 消声器阀门随负载略微打开。
    this.pipeFb = val(p.pipeFb, 0.3); this.hdrFb = val(p.hdrFb, 0.25); this.chamFb = val(p.chamberFb, 0.3);
    this.fMuff.set('lp', (p.mufflerHz || 1200) * (1 + 0.3 * agg) * open * (0.75 + 0.5 * effLoad * inten + 0.15 * Math.min(x, 1) * (1 - effLoad)) * (0.85 + 0.3 * Math.min(x, 1)), p.mufflerQ || 0.7, sr);
  };

  // ---------------------------------------------------------------------------
  // 点火时将一个脉冲加入对象池。
  // ---------------------------------------------------------------------------
  Synth.prototype._fire = function (k) {
    var P = this.prep, p = this.profile, i, slot = -1;
    for (i = 0; i < MAXP; i++) if (!this.pOn[i]) { slot = i; break; }
    // 逐周期差异包含慢漂移和快速抖动，怠速时更明显。
    var vScale = (p.variance || 1) * (0.25 + 0.75 * this.idleW);
    this.cycVar = 0.9 * this.cycVar + 0.436 * this.gauss() * 0.16 * vScale;
    var v = 1 + this.cycVar + 0.05 * vScale * this.gauss();
    var a = this.pulseAmp * P.trim[k] * (1 + 0.7 * this.unevW * P.uAmp[k]) * clamp(v, 0.7, 1.3);
    // 怠速时每次燃烧造成曲轴转速轻微波动。
    this.bump = clamp(this.bump + (v - 1) * 0.035 * (0.3 + this.idleW), -0.12, 0.12);
    if (slot >= 0) {
      this.pOn[slot] = 1; this.pR[slot] = 1; this.pE1[slot] = 1; this.pE2[slot] = 1;
      this.pKr[slot] = this.kr; this.pK1[slot] = this.k1; this.pK2[slot] = this.k2;
      this.pAmp[slot] = a; this.pTail[slot] = 0.25; this.pNz[slot] = this.noiseAmt;
      this.pWait[slot] = this.hdrWait[k]; this.pBank[slot] = P.bank[k];
      if (slot >= this.pHigh) this.pHigh = slot + 1;
    }
  };

  // ---------------------------------------------------------------------------
  // 燃油发动机音频循环。
  // ---------------------------------------------------------------------------
  Synth.prototype._blockComb = function (out, off, n) {
    var P = this.prep, N = P.n, ang = P.ang;
    var pOn = this.pOn, pR = this.pR, pE1 = this.pE1, pE2 = this.pE2, pKr = this.pKr, pK1 = this.pK1, pK2 = this.pK2;
    var pAmp = this.pAmp, pTail = this.pTail, pNz = this.pNz, pWait = this.pWait, pBank = this.pBank;
    var hdr0 = this.hdr0, hdr1 = this.hdr1, pipe = this.pipe, cham = this.cham;
    var dH0 = this.dH0, dH1 = this.dH1, dPipe = this.dPipe, dCham = this.dCham;
    var kH = this.kHdrLp, kP = this.kPipeLp, kC = this.kChamLp, kRad = this.kRadLp, kNz = this.kNz;
    var hdrFb = this.hdrFb, pipeFb = this.pipeFb, chamFb = this.chamFb;
    var fMuff = this.fMuff, fBoom = this.fBoom, fCab = this.fCabin, fCab2 = this.fCabin2, fG = this.fGuard, fDc = this.fDc;
    var useMid = !!this.profile.midDb, useBass = this.useBass, fBass = this.fBass, useTop = this.topDb > 0.05, fTop = this.fTop;
    var dph = this.dph, rip = this.rip, phase = this.phase, dist = this.dist, next = this.next;
    var unevT = this.unevW * 0.22 / Math.max(N, 1), uTime = P.uTime;
    var amp = this.amp, ampStep = this.ampStep, drive = this.drive, dn = this.driveNorm;
    var seed = this.seed | 0, peak = 0, pre = 0, preSq = 0, bad = false, dly = this.dly, dlyI = this.dlyI;
    var k, j, r, white, nz1 = this.nz1, nz2 = this.nz2, in0, in1, y, s, a, o = off * 2, e, d, step, hi;
    var bump = this.bump, bumpK = 1 - 1 / (this.sr * 0.08);
    var vib1 = this.vib1, vib2 = this.vib2, kVib = this.kVib, bark = this.bark * this.barkMul, exMix = this.exMixEff || this.exMix, vibMix = this.vibMix;
    var hLp0 = this.hLp0, hLp1 = this.hLp1, pLp = this.pLp, pLp2 = this.pLp2, cLp = this.cLp, radLp = this.radLp, yPrev = this.yPrev;

    for (k = 0; k < n; k++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      white = (seed >>> 0) * INV32 * 2 - 1;
      nz1 += (white - nz1) * kNz; nz2 += (nz1 - nz2) * kNz;   // 噪声频率上限约 2 kHz。
      r = nz2 * 3.2;

      // 曲轴推进和点火。
      if (dph > 0) {
        step = dph * (1 + rip * Math.sin(TWO_PI * phase * N) + bump);
        phase += step; if (phase >= 1) phase -= 1;
        dist -= step;
        while (dist <= 0) {
          this.nz1 = nz1; this.seed = seed; this.bump = bump;
          this._fire(next);
          if (this.lift) this._scheduleLift(next);
          seed = this.seed | 0; bump = this.bump;
          var nx = next + 1 < N ? next + 1 : 0;
          var gap = ang[nx] - ang[next]; if (gap <= 0) gap += 1;
          gap += unevT * (uTime[nx] - uTime[next]);
          dist += gap > 0.001 ? gap : 0.001;
          next = nx;
        }
        bump *= bumpK;
      }

      // 按缸组叠加脉冲。
      in0 = 0; in1 = 0; hi = this.pHigh;
      for (j = 0; j < hi; j++) {
        if (!pOn[j]) continue;
        if (pWait[j] > 0) { pWait[j]--; continue; }
        pR[j] *= pKr[j]; pE1[j] *= pK1[j]; pE2[j] *= pK2[j];
        e = 1 - pR[j];
        d = pAmp[j] * e * e * (pE1[j] * (1 + pNz[j] * r) + pTail[j] * pE2[j]);
        if (pBank[j]) in1 += d; else in0 += d;
        if (pE1[j] < 1e-4 && pE2[j] < 1e-4) { pOn[j] = 0; if (j === hi - 1) this.pHigh = hi = j; }
      }

      // 点火脉冲经较强的低通，模拟通过机脚和车身传播的振动。
      vib1 += (in0 + in1 - vib1) * kVib; vib2 += (vib1 - vib2) * kVib;
      if (this.liftVoiceCount) {
        // 收油回火与燃烧脉冲共用歧管延迟、消声和限幅。所选强度调整其激励幅度。
        var liftGain = this.cfg.overrunLevel * 0.5;
        in0 += liftGain * this._liftPressure(0);
        in1 += liftGain * this._liftPressure(1);
      }
      // 每组歧管一个波导，反馈环含反相反射和低通。
      y = hdr0.read(dH0); hLp0 += (y - hLp0) * kH; hdr0.write(in0 - hdrFb * hLp0); in0 = y;
      y = hdr1.read(dH1); hLp1 += (y - hLp1) * kH; hdr1.write(in1 - hdrFb * hLp1); in1 = y;
      // 排气主管。
      y = pipe.read(dPipe); pLp += (y - pLp) * kP; pLp2 += (pLp - pLp2) * kP;
      pipe.write((in0 + in1) * 0.8 - pipeFb * pLp2);
      // 消声器腔体。
      a = cham.read(dCham); cLp += (a - cLp) * kC; cham.write(y + chamFb * cLp);
      y = fMuff.run(y + chamFb * cLp);
      // 尾管辐射由气流和其变化率叠加，约 2 kHz 以上衰减。
      radLp += ((y - yPrev) - radLp) * kRad; yPrev = y;
      // 车内减少变化率成分的排气尖声，叠加车身传导声。
      s = (0.55 * y + bark * radLp) * exMix + vib2 * vibMix;


      // 车厢链路依次去直流、增强低频共鸣、衰减高频、软饱和和保护低通。
      s = fDc.run(s);
      s = fBoom.run(s);
      s = fCab.run(s); if (useMid) s = fCab2.run(s);
      if (useTop) s = fTop.run(s);
      y = s * drive;
      s = y / (1 + (y < 0 ? -y : y)) * dn;
      s = fG.run(s);
      if (useBass) s = fBass.run(s);
      a = s < 0 ? -s : s; if (a > pre) pre = a; preSq += s * s;
      // 将音频延迟两个控制周期（2 × CR 个采样），让电平计算和增益作用于同一批采样，以控制点火或负载跳变的瞬时响度。
      dly[dlyI & 127] = s; s = dly[(dlyI - 2 * CR) & 127]; dlyI++;
      amp += ampStep;
      s *= amp;
      if (this.burst) {
        var burst = this.burst, age = burst.frame / this.sr;
        var attack = smooth(age / 0.003) * (1 - smooth((age - 0.016) / 0.068));
        s = s * (1 - 0.10 * this.cfg[burst.key] * attack) + this._burstSample();
      }
      if (s !== s) { s = 0; bad = true; } else if (s > 0.8 || s < -0.8) s = softLimit(s);
      out[o++] = s; out[o++] = s;
      a = s < 0 ? -s : s;
      if (a > peak) peak = a;
    }
    this.phase = phase; this.dist = dist; this.next = next; this.bump = bump;
    this.nz1 = nz1; this.nz2 = nz2;
    this.vib1 = vib1; this.vib2 = vib2;
    this.hLp0 = hLp0; this.hLp1 = hLp1; this.pLp = pLp; this.pLp2 = pLp2; this.cLp = cLp; this.radLp = radLp; this.yPrev = yPrev;
    this.amp = amp; this.seed = seed;
    if (pre > this.prePk) this.prePk = pre;
    this.preSq += preSq; this.preN += n; this.dlyI = dlyI & 0x3fffffff;
    if (bad || pLp !== pLp || cLp !== cLp) this._reset();
    return peak;
  };

  // ---------------------------------------------------------------------------
  // 电机音频循环使用 PolyBLEP 锯齿波和低频正弦波，之后共用车厢处理链。
  // ---------------------------------------------------------------------------
  /** 向交错双声道 Float32Array out 写入 [-1, 1] 的采样，并返回峰值。 */
  Synth.prototype.render = function (out, frames) {
    var peak = 0, i = 0, n, pk;
    while (i < frames) {
      if (this.cnt <= 0) { this._control(); this.cnt = CR; }
      n = frames - i < this.cnt ? frames - i : this.cnt;
      if (this.amp === 0 && this.ampStep === 0) {
        for (var z = i * 2, end = (i + n) * 2; z < end; z++) out[z] = 0;
      } else {
        pk = this._blockComb(out, i, n);
        if (pk > peak) peak = pk;
      }
      i += n; this.cnt -= n;
    }
    return peak;
  };

  Synth.Biquad = Biquad;
  return Synth;
});
