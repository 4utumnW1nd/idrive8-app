'use strict';
/*
 * 模拟声浪的音频核心，兼容 Node 8。synth.js 合成声浪，alsa_play.py 写入 SmartX 或混入音乐流，定时器控制节拍。
 * 用 Engine 的 configure、params、test、start、stop 完成设置、传入车况、试听和启停。
 * 支持 ICONIX_RATE、ICONIX_LEAD_MS、ICONIX_FB_LEAD_MS、ICONIX_SMARTX_BUFFER_US、ICONIX_IDLE_STOP_MS、ICONIX_PYTHON、ICONIX_SHM_DIR。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const Synth = require('./synth');

// 用单调时钟计算间隔和期限，避免车机校时时误判车况过期。0 表示从未发生。
const clock = { now: function () { const t = process.hrtime(); return 1e9 + t[0] * 1000 + Math.floor(t[1] / 1e6); } };

// 合成采样率为 48 kHz。24 kHz 通道每两个合成帧取平均。
const RATE = Number(process.env.ICONIX_RATE) || 48000;
const LIFT_DB = 2.5;
const TICK_MS = 10;          // 播放时每秒唤醒 100 次，小块写入可减少预写音频。
const IDLE_TICK_MS = 200;    // 静音时每秒唤醒 5 次。收到车况或试听请求时立即唤醒。最大预写量需覆盖 TICK_MS 和车机调度抖动。160 毫秒可缓解短时垃圾回收和其他进程争用导致的欠载。
const LEAD_MS = Number(process.env.ICONIX_LEAD_MS) || 160;
// 若播放器上报已播放帧数，该值限制 ALSA 和管道中待播的时长，也就是车况到扬声器的延迟。下限 80 毫秒，见 FB_LEAD_START。
const FB_LEAD_MS = Number(process.env.ICONIX_FB_LEAD_MS) || 80;
const FB_LEAD_MAX = 200;
// 启动时保留较大缓冲。之后每稳定 4 秒减少 10 毫秒，欠载时立即增加 30 毫秒。
// 按欠载时的缓冲再加 20 毫秒设新下限，连续 FB_FLOOR_MS 无欠载才能下调。旧下限 60 毫秒实测 33 分钟欠载 62 次。
// 也检查调度间隔。实车启动后曾有 87 毫秒间隔，使用 100 毫秒初始缓冲时，控制生效前欠载 3 次。
const FB_LEAD_START = 160;
const FB_GAP_MS = 45;        // 调度最长实测间隔的额外余量。
const FB_FLOOR_MS = 600000;
const STALE_MS = 1500;       // 没有数据时淡出。
const IDLE_STOP_MS = Number(process.env.ICONIX_IDLE_STOP_MS) || 30000;  // 静音超时后退出播放器以释放设备。超时太短会在每次停车时重启播放器。
const MAX_CHUNK = 4096;
// SmartX 通道缓冲计入预写量。设备不支持请求值时由 alsa_play.py 选择较小缓冲。
const SMARTX_BUFFER_US = Number(process.env.ICONIX_SMARTX_BUFFER_US) || 60000;
// 混入音乐流时以 24 kHz 双声道合成以减少计算，由 alsa_play.py 转成 48 kHz。
const MIX_RATE = 24000;
const MIX_POLL_MS = 40, MIX_FIND_MS = 1000, MIX_ALIVE_MS = 400;   // 监测音乐流的轮询周期、查找间隔和播放状态有效期。
const SMARTX_RETRY_MS = 3000; // SmartX 打开失败时的重试间隔。

// ---------------------------------------------------------------------------
// alsa_play.py 通过 Python 和 ctypes 调用 libasound。车机已带 libasound 和 mgu-python。
// ---------------------------------------------------------------------------
function findBin(bin) {
  const dirs = (process.env.PATH || '').split(path.delimiter)
    .concat(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/bin']);
  for (let i = 0; i < dirs.length; i++) {
    if (!dirs[i]) continue;
    const p = path.join(dirs[i], bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch (e) { /* 继续查找。 */ }
  }
  return null;
}

// 从 PATH 和 /var/opt 下的商店工具查找 Python。mgu-python 提供 Python 3.12。
let pythonCache;
function findPython() {
  // 只缓存查找成功的结果，允许车机启动后重新查找。
  if (pythonCache) return pythonCache;
  if (process.env.ICONIX_PYTHON) { pythonCache = process.env.ICONIX_PYTHON; return pythonCache; }
  const names = ['python3', 'python3.12', 'python'];
  for (let i = 0; i < names.length; i++) { const p = findBin(names[i]); if (p) { pythonCache = p; return p; } }
  const rels = ['current/bin/python3', 'current/bin/python3.12', 'current/python3', 'current/python/bin/python3',
    'current/usr/bin/python3', 'bin/python3'];
  let dirs = [];
  try { dirs = fs.readdirSync('/var/opt'); } catch (e) { dirs = []; }
  dirs.sort(function (a, b) { return (/python/.test(b) ? 1 : 0) - (/python/.test(a) ? 1 : 0); });
  for (let i = 0; i < dirs.length; i++) {
    for (let j = 0; j < rels.length; j++) {
      const p = path.join('/var/opt', dirs[i], rels[j]);
      try { fs.accessSync(p, fs.constants.X_OK); pythonCache = p; return p; } catch (e) { /* 继续查找。 */ }
    }
  }
  return null;
}

const ALSA_SCRIPT = path.join(__dirname, 'alsa_play.py');

// ---------------------------------------------------------------------------
// Intel IAS SmartXbar 通道在 /dev/shm 中有 smartx_<通道>_p_connection。通过 ALSA 设备 plug:smartx:<通道> 写入，CarRoute 负责接入扬声器。_CF_24_ 表示 24 kHz，MONO 表示单声道。
// ---------------------------------------------------------------------------
function smartxEndpoints() {
  let names = [];
  try { names = fs.readdirSync('/dev/shm'); } catch (e) { names = []; }
  const out = [];
  names.forEach(function (n) {
    const m = /^smartx_(.+)_p_connection$/.exec(n);
    if (m && out.indexOf(m[1]) < 0) out.push(m[1]);
  });
  return out.sort();
}
/** mix:<通道> 由 alsa_play.py 将声浪混入指定的 SmartX 音乐流。 */
function isMix(d) { return /^mix:/.test(d || ''); }
function isSmartx(d) { return /(^|:)smartx:/.test(d || '') || isMix(d); }
/** 将 smartx:<名称> 解析到 plug:smartx:<通道>，先找全名，再找以该名称和下划线开头的通道。 */
function resolveSmartx(d, list) {
  if (!/^smartx:/.test(d || '')) return d;
  const want = d.slice(7);
  list = list || smartxEndpoints();
  let hit = list.indexOf(want) >= 0 ? want : null;
  if (!hit) {
    const base = want.replace(/_CF_\d+.*$/, '');
    hit = list.filter(function (n) { return n.indexOf(base + '_') === 0 || n === base; })[0] || null;
  }
  if (!hit) hit = /_CF_\d+/.test(want) ? want : want + '_CF_48_STEREO'; // 未找到匹配时尝试原名。
  return 'plug:smartx:' + hit;
}
/** SmartX 根据设备名决定输出格式，其他设备使用合成采样率的双声道。 */
function formatOf(dev) {
  if (isMix(dev)) return { rate: MIX_RATE, ch: 2 };
  const m = /smartx:.*_CF_(\d+)/.exec(dev || '');
  const k = m ? Number(m[1]) : 0;
  const rate = k === 24 ? 24000 : (k === 16 ? 16000 : RATE);
  return { rate: rate, ch: /smartx:.*MONO/i.test(dev || '') ? 1 : 2 };
}

/**
 * 读取 /dev/shm/smartx_<通道>_p_ringbuffer 的写入位置来判断音乐是否播放，布局和校验见 alsa_play.py 的 Ring。
 */
function MixProbe(channel) {
  this.channel = channel;
  this.path = path.join(process.env.ICONIX_SHM_DIR || '/dev/shm', 'smartx_' + channel + '_p_ringbuffer');
  this.fd = null; this.off = 0; this.ino = 0; this.findAt = 0; this.err = null; this.info = null;
  this.pos = null; this.movedAt = 0; this.buf = Buffer.alloc(48);
}
/** 读取偏移 o 处的环形缓冲区头，布局不匹配返回 null。 */
MixProbe.head = function (b, o, size) {
  const u = function (i) { return b.readUInt32LE(o + i * 4); };
  const per = u(0), num = u(1), ch = u(2), r = u(4), w = u(5), fmt = u(6), ss = u(7), lvl = u(8);
  if (!(per >= 16 && per <= 16384 && num >= 2 && num <= 256 && ch >= 1 && ch <= 32 && u(3) <= 64 && fmt >= 1 && fmt <= 3)) return null;
  if (ss !== (fmt === 2 ? 2 : 4) || b[o + 36] !== 1 || b[o + 37] !== 1 || b[o + 38] > 1 || b[o + 39] > 1) return null;
  const n = per * num;
  if (r >= n || w >= n || lvl > n) return null;
  const hi = b.readInt32LE(o + 44), base = o + 40 + hi * 4294967296 + b.readUInt32LE(o + 40);
  if (!(base > 0 && base % 4 === 0 && base + n * ch * ss <= size)) return null;
  return { per: per, num: num, ch: ch, fmt: ['', 'f32', 's16', 's32'][fmt], w: w, lvl: lvl };
};
MixProbe.prototype._close = function () { if (this.fd !== null) { try { fs.closeSync(this.fd); } catch (e) { /* 忽略异常。 */ } } this.fd = null; this.pos = null; this.info = null; };
MixProbe.prototype._find = function () {
  let fd = null;
  try {
    const st = fs.statSync(this.path);
    if (this.fd !== null) { if (st.ino === this.ino) return; this._close(); }
    if (st.size < 1024 || st.size > 1 << 24) { this.err = 'Größe ' + st.size; return; }
    fd = fs.openSync(this.path, 'r');
    const all = Buffer.alloc(st.size), n = fs.readSync(fd, all, 0, st.size, 0);
    if (all.indexOf('_ringBufferReal') < 0) { this.err = 'Aufbau unbekannt (Name fehlt)'; fs.closeSync(fd); return; }
    let hits = 0;
    for (let o = 0; o + 48 <= n; o += 8) {
      if (all[o + 36] !== 1 || all[o + 37] !== 1) continue;
      const h = MixProbe.head(all, o, st.size);
      if (h) { hits++; this.off = o; this.info = h; }
    }
    if (hits !== 1) { this.err = 'Aufbau unbekannt (' + hits + ' Treffer)'; this.info = null; fs.closeSync(fd); return; }
    this.fd = fd; this.ino = st.ino; this.size = st.size; this.err = null; this.pos = null;
  } catch (e) {
    this.err = e.code || e.message;
    if (fd !== null && this.fd !== fd) { try { fs.closeSync(fd); } catch (x) { /* 忽略异常。 */ } }
    this._close();
  }
};
MixProbe.prototype.poll = function (now) {
  if (now - this.findAt >= MIX_FIND_MS) { this.findAt = now; this._find(); }
  if (this.fd === null) return;
  try {
    if (fs.readSync(this.fd, this.buf, 0, 48, this.off) !== 48) return;
    const w = this.buf.readUInt32LE(20);
    if (this.pos !== null && w !== this.pos) this.movedAt = now;
    this.pos = w;
  } catch (e) { this.err = e.code || e.message; this._close(); }
};
MixProbe.prototype.state = function (now) {
  const i = this.info;
  return { alive: this.fd !== null && this.movedAt > 0 && now - this.movedAt < MIX_ALIVE_MS, err: this.err,
    ring: i ? i.num + 'x' + i.per + ' ' + i.ch + 'ch ' + i.fmt : null };
};

/** 生成 SmartX 或 mix:<通道> 的播放器命令。Python 或设备不可用时返回 null。 */
function playerFor(device) {
  const py = findPython();
  if (!isSmartx(device) || !py || !fs.existsSync(ALSA_SCRIPT)) return null;
  const f = formatOf(device);
  return { name: isMix(device) ? device : 'alsa:' + device, path: py, fmt: f,
    argv: isMix(device) ? [ALSA_SCRIPT, 'mix', device.slice(4), String(MIX_RATE)] : [ALSA_SCRIPT, 'play', device, String(f.rate), String(SMARTX_BUFFER_US), String(f.ch)] };
}

// ---------------------------------------------------------------------------
// 将 PCM 数据写入播放器子进程。
// ---------------------------------------------------------------------------
function Output(onState, log, opts) {
  this.onState = onState || function () {};
  this.log = log || function () {};
  this.opts = opts || {};
  this.child = null;
  this.backend = null;
  this.blocked = false;
  this.underruns = 0; this.xruns = 0; this.perMs = null;
  this.error = null;
  this.lastErr = '';
  this.fmt = { rate: RATE, ch: 2 };
  this.played = null;
  this.sent = 0; this.opened = false; this.openMs = null;
}

Output.prototype.start = function () {
  if (this.child) return true;
  const self = this, log = this.log;
  const b = playerFor(this.opts.device);
  if (!b) {
    this.error = 'Python (mgu-python) oder alsa_play.py fehlt';
    this.onState();
    return false;
  }
  log('starte ' + b.name + ' ' + b.path + ' ' + b.argv.join(' '));
  let child;
  try {
    // 文件描述符 3 用于传递输出电平。
    child = cp.spawn(b.path, b.argv, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { ICONIX_CTL: '1' }) });
  } catch (e) {
    this.error = 'Player startet nicht: ' + e.message; this.onState();
    return false;
  }
  const startedAt = clock.now();
  this.child = child;
  this.backend = b.name;
  this.fmt = b.fmt;
  this.blocked = false;
  this.error = null;
  this.lastErr = '';
  // 播放器回报的已播放帧，按输出采样率计。null 表示未回报，改以时钟控制。
  this.played = 0;
  this.startedAt = startedAt; this.gotPos = false;
  // 车机启动后首次打开 SmartX 可能较慢，有测试记录达到 52 秒。
  this.opened = false; this.openMs = null; this.sent = 0;
  let rest = '';
  child.stdout.setEncoding('ascii');
  child.stdout.on('data', function (d) {
    if (self.child !== child) return;
    const lines = (rest + d).split('\n'); rest = lines.pop();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].charAt(0) === 'P') { const v = Number(lines[i].slice(2)); if (isFinite(v)) { self.played = v; self.gotPos = true; self._open(); break; } }
    }
  });
  child.stderr.setEncoding('utf8');
  let stderrRest = '';
  child.stderr.on('data', function (d) {
    if (self.child !== child) return;
    const lines = (stderrRest + d).split('\n');
    stderrRest = lines.pop().slice(0, 1024);
    lines.forEach(noteStderr);
  });
  function noteStderr(raw) {
    const line = raw.trim();
    if (!line || self.child !== child) return;
    // 记录欠载次数并继续播放。
    if (/underrun|xrun/i.test(line)) {
      self.underruns++;
      if (!/Stille nachgelegt/.test(line)) self.xruns++;   // 统计声卡缓冲用尽或写入跟不上。
      if (self.underruns <= 5 || self.underruns % 50 === 0) log(b.name + ': ' + line + ' (#' + self.underruns + ')');
      return;
    }
    const mb = /Puffer (\d+) ms/.exec(line);
    if (mb) { if (self.child === child) self._open(); const mp = /Periode (\d+) ms/.exec(line); self.perMs = mp ? Number(mp[1]) : null; self.bufMs = Number(mb[1]); const mr = /Echtzeit (.*)$/.exec(line); self.rt = mr ? mr[1] : null; log(b.name + ': ' + line); return; }
    self.lastErr = line.slice(0, 120); log(b.name + ': ' + line);
  }
  this.ctl = child.stdio[3]; this.ctlDb = 0;
  this.ctl.on('error', function () { /* 忽略异常。 */ });
  child.stdin.on('error', function () { /* EPIPE 后会触发 exit。 */ });
  child.stdin.on('drain', function () { self.blocked = false; });
  // 进程无法启动时只有 error 事件，需清除运行状态。
  child.on('error', function (e) { self.lastErr = e.message; if (!child.pid) gone('-', e.code || e.message); });
  // 进程可能先退出，最后一条 ALSA 错误随后才从 stderr 到达。
  child.on('close', function (code, sig) {
    noteStderr(stderrRest);
    gone(code, sig);
  });
  function gone(code, sig) {
    log(b.name + ' beendet, code ' + code + ' signal ' + sig);
    if (self.child === child) {
      self.child = null;
      self.backend = null;
      if (!self.stopping && (!self.opened || clock.now() - startedAt < 3000)) {
        self.error = b.name + ' fehlgeschlagen' + (self.lastErr ? ': ' + self.lastErr : '');
        self.lastFailure = self.error;
      }
      self.stopping = false;
      self.onState();
    }
  }
  this.onState();
  return true;
};

/** 通道打开时记录耗时。 */
Output.prototype._open = function () {
  if (this.opened) return;
  this.lastFailure = null;
  this.opened = true; this.openedAt = clock.now(); this.openMs = this.openedAt - this.startedAt;
  if (this.openMs > 3000) this.log(this.backend + ': Kanal öffnete erst nach ' + this.openMs + ' ms');
  this.onState();
};

/** 退出播放器。next 表示切换路由后马上启动另一个播放器，此时保留服务的实时优先级。 */
Output.prototype.stop = function (next) {
  if (!this.child || this.stopping) return;
  this.stopping = true;
  if (next) { try { this.ctl.write('K\n'); } catch (e) { /* 忽略异常。 */ } }
  try { this.child.stdin.end(); } catch (e) { /* 忽略异常。 */ }
  const c = this.child;
  setTimeout(function () { try { c.kill('SIGTERM'); } catch (e) { /* 忽略异常。 */ } }, 300);
};

/** 向播放器传递 cfg.outDb，补偿车机旋钮引起的 dB 变化。 */
Output.prototype.level = function (db) {
  if (!this.child || !this.ctl || db === this.ctlDb) return;
  this.ctlDb = db;
  try { this.ctl.write('G ' + Math.pow(10, db / 20).toFixed(5) + '\n'); } catch (e) { /* 忽略异常。 */ }
};

/** 每个输出帧所用的合成帧数，24 kHz 通道为 2。 */
Output.prototype.step = function () { return Math.max(1, Math.round(RATE / (this.fmt.rate || RATE))); };

Output.prototype.write = function (buf) {
  if (!this.child || this.blocked) return false;
  this.sent += buf.length / (2 * (this.fmt.ch === 1 ? 1 : 2));   // 自当前播放器启动以来已提交的帧数，按输出采样率计。
  const ok = this.child.stdin.write(buf);
  if (!ok) this.blocked = true;
  return true;
};

// 音乐流的峰值已接近满幅，混入声浪时使用较低增益。
const MIX_BASE = 0.7;
/**
 * 将 Float32 双声道转成 S16LE，单声道取两边平均，gain 为固定增益。车机使用小端序且 Buffer.alloc 的 byteOffset 为 0，可用 Int16Array 视图直接写入。
 */
function toPcm(f32, frames, ch, gain) {
  const g = gain || 1, n = ch === 1 ? frames : frames * 2, buf = Buffer.alloc(n * 2);
  const out = new Int16Array(buf.buffer, buf.byteOffset, n);
  for (let i = 0; i < n; i++) {
    const v = (ch === 1 ? (f32[2 * i] + f32[2 * i + 1]) * 0.5 : f32[i]) * g;
    out[i] = v >= 1 ? 32767 : (v <= -1 ? -32767 : (v * 32767) | 0);
  }
  return buf;
}

// 试听将预设的转速和转速落差交给实车共用的增益规则。3 秒、4 秒为高负载的一组，6.4 秒、7.5 秒为低转速的一组。
function sweepAt(t, cfg, previous) {
  const idle = cfg.carIdle || 800, red = cfg.carRedline || 4800;
  const highDrop = (red - idle) * 0.25;
  const lowRpm = Math.max(idle + 1000, Math.min(2800, red * 0.6));
  const lowDrop = 250;
  if (t < 0.8) return { rpm: idle, load: 0.05, speed: 0, overrun: false };
  if (t < 3.0) { const x = (t - 0.8) / 2.2; return { rpm: idle + (red - idle) * x, load: 1, speed: 90 * x, overrun: false }; }
  if (t < 4.0) return { rpm: red - highDrop * (4 - t), load: 0.8, speed: 90 + 30 * (t - 3),
    overrun: false, effect: previous < 3 ? 'shift' : undefined, shiftRpm:red, shiftDrop:highDrop };
  if (t < 5.5) { const x = (t - 4.0) / 1.5; return { rpm: red - (red - 1500) * x, load: 0, speed: 120 - 20 * x, overrun: true, effect: previous < 4 ? 'overrun' : undefined, liftLoad: previous < 4 ? 0.8 : undefined }; }
  if (t < 6.4) { const x = (t - 5.5) / 0.9; return { rpm: 1500 + (lowRpm - 1500) * x, load: 0.5, speed: 100 + 5 * x, overrun: false }; }
  if (t < 7.5) { const x = (t - 6.4) / 1.1; return { rpm: lowRpm - lowDrop * (1 - x), load: 0.5,
    speed: 105 + 5 * x, overrun: false, effect: previous < 6.4 ? 'shift' : undefined, shiftRpm:lowRpm, shiftDrop:lowDrop }; }
  const x = Math.min(1, (t - 7.5) / 1.5);
  return { rpm: lowRpm - (lowRpm - idle) * x, load: 0, speed: 110 * (1 - x), overrun: x < 0.9,
    effect: previous < 7.5 ? 'overrun' : undefined, liftLoad: previous < 7.5 ? 0.5 : undefined };
}

// ---------------------------------------------------------------------------
// 将合成器、输出和节拍控制组合为 Engine。
// ---------------------------------------------------------------------------
function Engine(opts) {
  opts = opts || {};
  const self = this;
  this.log = opts.log || function () {};
  this.onStatus = opts.onStatus || function () {};
  this.synth = new Synth(RATE);
  this.device = null;     // 应用设置传入的路由，采用 smartx:<名称> 或 mix:<通道>。
  this.out = new Output(function () { self._changed(); }, this.log, {});
  this.wantSound = false; this.lastRetry = 0;
  this.lastParams = 0;
  this.testUntil = 0; this.testStart = 0;
  this.silentSince = 0;
  this.t0 = 0; this.written = 0;
  this.lastTick = clock.now(); this.late = 0; this.gapMs = 0;   // 记录延迟唤醒次数和最长唤醒间隔。
  this.fbFloor = FB_LEAD_MS; this.fbFloorAt = 0;
  this.f32 = new Float32Array(MAX_CHUNK * 2);
  this.timer = null;
  this.outDb = 0;
  this.warm = null; this.warmLeft = 60;        // 首次输出前预热合成器。
  this.probes = []; this.probeTimer = null; this.probeKey = '';
}

/** 监控指定通道的音乐流，空列表表示不监控。 */
Engine.prototype.setProbes = function (names) {
  const self = this, list = Array.isArray(names) ? names.filter(function (n) { return /^[A-Za-z0-9_]{1,80}$/.test(n); }).slice(0, 4) : [];
  if (list.join() === this.probes.map(function (p) { return p.channel; }).join()) return;
  this.probes.forEach(function (p) { p._close(); });
  if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null; }
  this.probes = list.map(function (n) { return new MixProbe(n); });
  if (!list.length) return;
  let next = 0;
  this.probeTimer = setInterval(function () {
    const now = clock.now();
    if (now < next) return;
    self.probes.forEach(function (p) { p.poll(now); });
    // 通道不存在时每秒查一次。
    next = self.probes.some(function (p) { return p.fd !== null; }) ? 0 : now + MIX_FIND_MS;
    const key = JSON.stringify(self.mixState(now));
    if (key !== self.probeKey) { self.probeKey = key; self._changed(); }
  }, MIX_POLL_MS);
  if (this.probeTimer.unref) this.probeTimer.unref();
};
Engine.prototype.mixState = function (now) {
  if (!this.probes.length) return null;
  const out = {};
  this.probes.forEach(function (p) { out[p.channel] = p.state(now); });
  return out;
};

Engine.prototype.configure = function (cfg) {
  this.synth.configure(cfg);
  // 试听临时解除静音期间，若用户主动恢复声音，试听结束后保留这个设置。
  if (this._testUnmuted && this.synth.cfg.enabled) this._testUnmuted = false;
  if (cfg && 'outDb' in cfg) { this.outDb = isFinite(+cfg.outDb) ? Math.max(-40, Math.min(15, +cfg.outDb)) : 0; this.out.level(this.outDb + this._lift()); }
  if (cfg && 'steady' in cfg) this.steady = !!cfg.steady;
  if (cfg && 'mixProbe' in cfg) this.setProbes(cfg.mixProbe);
  if (cfg && cfg.device && cfg.device !== this.device) this.setDevice(cfg.device);
  this._changed();
};

Engine.prototype.setDevice = function (d) {
  const self = this, old = this.out;
  this.device = d;
  this.out = new Output(function () { self._changed(); }, this.log, { device: resolveSmartx(d) });
  this.out.underruns = old.underruns; this.out.xruns = old.xruns;
  old.stop(true);
  this.log('Ausgabe: ' + d + ' -> ' + this.out.opts.device);
  this._changed();
};

Engine.prototype.params = function (p) {
  this.lastParams = clock.now();
  if (this.lastParams >= this.testUntil && !this.steady) {
    const s = this.synth, oldLift = s.lift, oldBurst = s.burst;
    s.setParams(p);
    if (p.effect === 'overrun' || p.effect === 'shift' || p.effect === 'downshift') {
      // 分开记录识别的事件与实际合成的脉冲。收油事件通过检测后，若负载衰减过快仍可能没有脉冲。
      const accepted = p.effect === 'overrun' ? !!s.lift && s.lift !== oldLift : !!s.burst && s.burst !== oldBurst;
      this.lastDriveEffect = { type:p.effect, source:p.effectSource, gear:p.gear, rpm:s.effectRpm,
        load:p.effect === 'overrun' && Number.isFinite(p.liftLoad) ? Math.min(1, Math.max(0, p.liftLoad)) : s.target.load,
        accepted, pulses:0, level:p.effect === 'shift' ? s.cfg.shiftLevel : s.cfg.overrunLevel,
        tone:s.cfg.overrunTone, pattern:s.cfg.overrunPattern };
      if (p.effect === 'shift') {
        this.lastDriveEffect.shiftRpm = p.shiftRpm;
        this.lastDriveEffect.shiftDrop = p.shiftDrop;
      }
      if (!this.driveEffects) this.driveEffects = [];
      this.driveEffects.unshift(this.lastDriveEffect);
      if (this.driveEffects.length > 4) this.driveEffects.pop();
      this.lastDriveBurst = accepted && p.effect !== 'overrun' ? s.burst : null;
    }
  }
  this.wake();
};
Engine.prototype.test = function () {
  this.synth.burst = null;
  this.synth.cancelLift();
  this.testElapsed = 0;
  this.testStart = clock.now(); this.testUntil = this.testStart + 9000;
  this.out.error = null;      // 出错后立即允许重试。
  this._changed();
  this.wake();
};

Engine.prototype.status = function () {
  const out = this.out, now = clock.now();
  const audible = !!out.child && out.opened !== false && !out.error;
  const recent = audible && this.meterOut === out && now - this.meterAt < 500;

  const effectAge = recent && this.meterEffect ? now - this.meterEffectAt : Infinity;
  return {
    ok: !out.error,
    lastFailure: out.lastFailure || null,
    driveEffects: this.driveEffects || [],
    outputPeakDb: recent && this.meterPeak > 0 ?
      Math.max(-60, Math.round(20 * Math.log10(this.meterPeak))) : null,
    outputEffect: effectAge < 1000 ? {
      type: this.meterEffect, id: this.meterEffectAt, age: effectAge, active: effectAge < 550
    } : null,
    playing: !!out.child && out.opened !== false, opening: !!out.child && out.opened === false, openMs: out.openMs, error: out.error, profile: this.synth.pending || this.synth.cfg.profile,
    underruns: out.underruns || 0, xruns: out.xruns || 0, perMs: out.child ? out.perMs : null, late: this.late, gapMs: this.gapMs, bufMs: out.child ? out.bufMs || null : null, rt: out.child ? out.rt || null : null, ducked: !!this.synth.cfg.duck, leadMs: out.played != null && out.child ? (this.fbLead || FB_LEAD_MS) : LEAD_MS,
    device: this.device,
    mix: this.mixState(clock.now()),
    wants: !!this.wantSound, outRate: out.fmt.rate
  };
};

Engine.prototype._changed = function () { try { this.onStatus(this.status()); } catch (e) { /* 忽略异常。 */ } };

Engine.prototype.start = function () {
  if (this.timer || this.running) return;
  this.running = true;
  this.lastTick = clock.now();
  this._loop();
};

// 有播放请求时定时周期为 10 毫秒，无播放时为 200 毫秒，减少怠速消耗。
Engine.prototype._busy = function () {
  return !!(this.out.child || this.wantSound || this.steady || clock.now() < this.testUntil);
};
Engine.prototype._loop = function () {
  const self = this;
  this.timer = null;
  if (!this.running) return;
  this._tick();
  if (this.warmLeft > 0 && !this.out.child) this._warm();
  this.timer = setTimeout(function () { self._loop(); }, this._busy() ? TICK_MS : IDLE_TICK_MS);
};
/**
 * Node 最初几个音频块还未完成优化，在车机上会明显较慢，曾造成第一秒断续。预先以车机常用的 24 kHz 分小块合成并丢弃采样。
 */
Engine.prototype._warm = function () {
  if (!this.warm) this.warm = new Synth(RATE % MIX_RATE === 0 ? MIX_RATE : RATE);
  for (let i = 0; i < 3 && this.warmLeft > 0; i++, this.warmLeft--) {
    const t = (60 - this.warmLeft) * 0.15;
    this.warm.configure(Object.assign({}, this.synth.cfg, { enabled: true, duck: false, hold: false }));
    this.warm.setParams(sweepAt(t, this.synth.cfg)); this.warm.stale = false;
    this.warm.render(this.f32, 240);
  }
  if (!this.warmLeft) this.warm = null;
};
/** 定时器在慢速轮询时，立即执行一次。 */
Engine.prototype.wake = function () {
  if (!this.running || this._busy()) return;
  if (this.timer) clearTimeout(this.timer);
  this._loop();
};

Engine.prototype.stop = function () {
  this.running = false;
  this.setProbes([]);
  if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  this.out.stop();
};

/** 在高转速区于输出端以每步 0.25 dB 补偿，最高 LIFT_DB。此时合成峰值已接近上限。 */
Engine.prototype._lift = function () {
  if (this.steady) return 0;
  const s = this.synth, x = Math.max(0, Math.min(1, (s.rpm / s.profile.maxRpm - 0.45) / 0.4));
  return Math.round(LIFT_DB * x * x * (3 - 2 * x) * 4) / 4;
};

Engine.prototype._tick = function () {
  const now = clock.now(), synth = this.synth, out = this.out;
  // 统计唤醒太迟而耗尽预写缓冲的次数。
  const gap = out.child && this.ticking ? now - this.lastTick : 0;
  this.gapMs = Math.max(this.gapMs, gap);
  this.ticking = !!out.child;
  if (out.child && now - this.lastTick > (out.played != null ? (this.fbLead || FB_LEAD_START) : LEAD_MS)) this.late++;
  this.lastTick = now;
  const testing = now < this.testUntil || this.steady;
  if (testing) {
    const elapsed = (now - this.testStart) / 1000;
    synth.stale = false;
    if (this.steady) { synth.burst = null; synth.cancelLift(); }
    synth.setParams(this.steady ? { rpm: 2200, load: 0.5, speed: 0, overrun: false } :
      sweepAt(elapsed, synth.cfg, this.testElapsed));
    this.testElapsed = elapsed;
  } else {
    synth.stale = now - this.lastParams > STALE_MS;
  }
  // 静音时也允许试听。
  const wantSound = (synth.cfg.enabled || testing) && (!synth.stale || testing);
  if (testing && !synth.cfg.enabled) { synth.cfg.enabled = true; this._testUnmuted = true; }
  if (!testing && this._testUnmuted) { synth.cfg.enabled = false; this._testUnmuted = false; }

  this.wantSound = wantSound;
  if (wantSound) this.silentSince = 0;
  else if (!this.silentSince) this.silentSince = now;

  // 通道打开失败时重新解析并定时重试，例如通道尚未出现。
  if (wantSound && !out.child && out.error && now - this.lastRetry > SMARTX_RETRY_MS) {
    this.lastRetry = now;
    if (resolveSmartx(this.device) !== out.opts.device) { this.setDevice(this.device); return; }
    out.error = null;
  }
  if (wantSound && !out.child && !out.error && out.opts.device) {
    if (out.start()) { this.t0 = now; this.written = 0; }
  }
  if (out.child && !out.stopping && this.silentSince && now - this.silentSince > IDLE_STOP_MS && synth.gain < 0.001) {
    this.log('still – gebe Audiogerät frei');
    out.stop();
  }
  if (!out.child || out.stopping) return;

  const step = out.step();
  let due;
  // 打开 1.5 秒后若播放器仍无回报，回退到按时钟供数。通道尚未打开前继续等待，防止积压超过 1 秒的管道数据。
  if (out.played === 0 && !out.gotPos && out.opened !== false && out.startedAt && now - (out.openedAt || out.startedAt) > 1500) {
    out.played = null; this.t0 = now; this.written = 0;
    this.log(out.backend + ': keine Rückmeldung vom Player – Takt nach Uhr');
  }
  if (out.played != null) {
    // 只补齐到目标预写量，待播帧数为已写减已播。欠载时增加余量，稳定后再逐步缩小。
    if (this.fbLead == null) { this.fbLead = Math.max(FB_LEAD_MS, FB_LEAD_START); this.fbUnder = out.underruns || 0; this.fbCalm = now; }
    // 在过长的调度间隔再次引发欠载之前增加余量。超过最大预写量的间隔无法通过缓冲弥补。
    if (gap <= FB_LEAD_MAX && gap + FB_GAP_MS > this.fbFloor && this.fbFloor < FB_LEAD_MAX) {
      this.fbFloor = Math.min(FB_LEAD_MAX, gap + FB_GAP_MS); this.fbFloorAt = now;
      if (this.fbLead < this.fbFloor) this.fbLead = this.fbFloor;
    }
    // 混入音乐流时由音乐提供时钟，增大预写量无法弥补播放器延迟。
    const under = (out.underruns || 0) - (isMix(out.opts.device) ? out.xruns || 0 : 0);
    if (under < this.fbUnder) this.fbUnder = under;
    if (under > this.fbUnder) {
      this.fbUnder = under; this.fbCalm = now;
      this.fbFloor = Math.min(FB_LEAD_MAX, Math.max(this.fbFloor, this.fbLead + 20)); this.fbFloorAt = now;
      if (this.fbLead < FB_LEAD_MAX) { this.fbLead = Math.min(FB_LEAD_MAX, this.fbLead + 30); this.log('Aussetzer – Vorlauf jetzt ' + this.fbLead + ' ms'); }
    } else {
      if (this.fbFloor > FB_LEAD_MS && now - this.fbFloorAt > FB_FLOOR_MS) { this.fbFloor = Math.max(FB_LEAD_MS, this.fbFloor - 10); this.fbFloorAt = now; }
      if (now - this.fbCalm > 4000 && this.fbLead > this.fbFloor) { this.fbLead = Math.max(this.fbFloor, this.fbLead - 10); this.fbCalm = now; }
    }
    // 待播量为当前播放器累计接收量 out.sent 减去已播放量，至少为零，避免舍入后多写造成延迟。
    const queued = Math.max(0, (out.sent != null ? out.sent : this.written / step) - out.played);
    due = Math.floor((this.fbLead / 1000 * RATE / step - queued)) * step;
  } else {
    due = Math.floor((now - this.t0 + LEAD_MS) / 1000 * RATE) - this.written;
    if (due > RATE / 2) { this.t0 = now; this.written = 0; due = Math.floor(LEAD_MS / 1000 * RATE); } // 卡顿后重新同步时钟。
  }
  // 直接按通道采样率合成。24 kHz 时无需转换，可减少计算。
  if (synth.sr !== RATE / step) this._rebuildSynth(RATE / step);
  out.level(this.outDb + this._lift());
  const gain = isMix(out.opts.device) ? MIX_BASE : 1;
  while (due >= step && !out.blocked && out.child) {
    let n = Math.min(due, MAX_CHUNK);
    n -= n % step;
    const burst = this.synth.burst, liftSerial = this.synth.liftSerial;
    const peak = this.synth.render(this.f32, n / step) * gain;
    const driveEffect = !testing && this.lastDriveEffect;
    if (driveEffect && driveEffect.accepted && out.opened !== false) {
      // 仪表记录已进入播放器 PCM 路径的音效脉冲。这个读数无法反映扬声器的实际声压。
      if (driveEffect.type === 'overrun') driveEffect.pulses += this.synth.liftSerial - liftSerial;
      else if (burst && burst === this.lastDriveBurst && burst.frame > 0) driveEffect.pulses = 1;
    }
    if (out.opened !== false) {
      const sameOutput = this.meterOut === out && now - this.meterAt < 500;
      this.meterPeak = sameOutput ? Math.max(peak, this.meterPeak * Math.exp((this.meterAt - now) / 240)) : peak;
      this.meterAt = now;
      this.meterOut = out;
      if (!sameOutput) this.meterEffect = null;
      if (this.synth.liftSerial !== liftSerial) {
        this.meterEffectAt = now;
        this.meterEffect = 'overrun';
      } else if (burst && burst.frame > 0 && burst !== this.meterBurst) {
        this.meterBurst = burst;
        this.meterEffectAt = now;
        this.meterEffect = burst.shift ? 'shift' : 'overrun';
      }
    }
    out.write(toPcm(this.f32, n / step, out.fmt.ch, gain));
    this.written += n; due -= n;
  }
};

/** 更改采样率时重建合成器，保留设置和车况。 */
Engine.prototype._rebuildSynth = function (rate) {
  const old = this.synth, s = new Synth(rate);
  s.configure(Object.assign({}, old.cfg));
  // 重建时采用待切换的音色，避免重启输出后仍播放旧音色。
  s._setProfile(old.pending || old.cfg.profile); s._reset();
  s.target = Object.assign({}, old.target); s.stale = old.stale;
  s.effectRpm = old.effectRpm;
  // 若播放器启动期间识别到了点火，保留待播放的启动声。
  s.offTime = old.offTime; s.startT = old.startT;
  this.synth = s;
  this.log('Synthese mit ' + rate + ' Hz');
};

// ---------------------------------------------------------------------------
// 技术诊断在独立进程执行，见 iconix-audiod.js --diag-json。
// ---------------------------------------------------------------------------
/** 用 alsa_play.py rings 只读检查 SmartX 和 AVB 环形缓冲，约需 1 秒，仅在诊断进程调用。 */
function rings() {
  const py = findPython();
  if (!py || !fs.existsSync(ALSA_SCRIPT)) return { rings: [], error: 'kein Python' };
  const p = cp.spawnSync(py, [ALSA_SCRIPT, 'rings'], { timeout: 8000, maxBuffer: 1 << 20, encoding: 'utf8' });
  try { return JSON.parse(String(p.stdout).trim().split('\n').pop()); } catch (e) { return { rings: [], error: String(p.stderr || (p.error && p.error.message) || 'keine Antwort').trim().slice(-120) }; }
}
function ringLine(r) {
  const l = (r && r.rings) || [];
  return 'Ringpuffer ' + (l.map(function (x) {
    return (x.bar === 'avb' ? 'avb:' : '') + x.name + ' ' + (x.error ? x.error.replace(/, /g, ' ') : x.periods + 'x' + x.period + ' ' + x.ch + 'ch ' + x.fmt + (x.alive ? ' LÄUFT ' + x.min + '-' + x.max : ''));
  }).join(', ') || 'keine' + (r && r.error ? ' (' + r.error + ')' : ''));
}

module.exports = {
  clock: clock,
  Engine: Engine, Output: Output, playerFor: playerFor, toPcm: toPcm, sweepAt: sweepAt, MIX_BASE: MIX_BASE, MixProbe: MixProbe, isMix: isMix, rings: rings, ringLine: ringLine,
  smartxEndpoints: smartxEndpoints, resolveSmartx: resolveSmartx, formatOf: formatOf, isSmartx: isSmartx,
  FB_LEAD_MS: FB_LEAD_MS, FB_LEAD_START: FB_LEAD_START
};
