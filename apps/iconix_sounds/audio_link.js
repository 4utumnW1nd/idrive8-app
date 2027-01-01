'use strict';
/*
 * 应用通过 Unix 套接字连接以 root 运行的音频服务。
 * 依次尝试 /run/iconix-audiod/audiod.sock 和 /tmp/iconix-audiod.sock。
 * 每行一条 JSON，应用发送 hello、config、params、test、diag，服务返回 status 和 diag。
 * 音频设备由服务打开，服务还写入 /tmp/iconix-audiod.json，供应用检查运行状态。
 */
const fs = require('fs');
const net = require('net');
const EventEmitter = require('events');
const Clock = require('./clock');

const SOCKETS = process.env.ICONIX_AUDIOD_SOCKET
  ? [process.env.ICONIX_AUDIOD_SOCKET]
  : ['/run/iconix-audiod/audiod.sock', '/tmp/iconix-audiod.sock'];
const STATUS_FILE = process.env.ICONIX_STATUS_FILE || '/tmp/iconix-audiod.json';
const RECONNECT_MS = 2000;
const SEND_MS = 50;       // 参数定时检查频率为 20 Hz。
const STALE_MS = 1500;    // 过期数据不发，让声浪淡出。熄火可能只报一次 0 rpm，短期继续发送保活，使播放器在重新启动时已就绪。
const OFF_KEEP_MS = 120000;
const WAIT_MS = 5000;     // 启动宽限期内显示正在连接。

class AudioLink extends EventEmitter {
  constructor(log, appVersion) {
    super();
    this.log = log;
    this.version = appVersion || '0';
    this.sock = null;
    this.connected = false;
    this.rx = '';
    this.cfg = null;
    this.latest = null;
    this.timer = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.pathIndex = 0;
    this.errors = {};        // 按套接字路径保留最近的错误码，例如 ENOENT、EACCES、ECONNREFUSED。
    this.startedAt = Clock.now();
    this.daemonStatus = null;
    this.daemonDiag = null;  // 保存 diagnose() 返回的服务详情。
  }

  connect() {
    if (this.closed || this.sock) return;
    if (!this.timer) this.timer = setInterval(() => this._tick(), SEND_MS);
    const p = SOCKETS[this.pathIndex % SOCKETS.length];
    const s = net.createConnection(p);
    this.sock = s;
    s.setEncoding('utf8');
    s.on('connect', () => {
      this.connected = true;
      this.errors = {};
      this.log.info('iconix: Audio-Dienst verbunden über ' + p);
      this.send({ op: 'hello', id: 'iconix_sounds', version: this.version });
      if (this.cfg) this.send({ op: 'config', cfg: this.cfg });
    });
    s.on('data', chunk => {
      this.rx += chunk;
      let i;
      while ((i = this.rx.indexOf('\n')) >= 0) {
        const line = this.rx.slice(0, i);
        this.rx = this.rx.slice(i + 1);
        if (line) this._onMessage(line);
      }
      if (this.rx.length > 65536) this.rx = '';
    });
    s.on('error', e => { this.errors[p] = (e && e.code) || String(e); });
    s.on('close', () => {
      const was = this.connected;
      this.sock = null;
      this.connected = false;
      this.rx = '';            // 丢弃上一连接的半条消息。
      if (was) { this.daemonStatus = null; this.log.warn('iconix: Verbindung zum Audio-Dienst verloren'); }
      else this.pathIndex++; // 尝试下一个套接字。
      if (!this.closed && !this.reconnectTimer) {
        // 遍历所有地址后稍等再试。
        const delay = (!was && this.pathIndex % SOCKETS.length !== 0) ? 50 : RECONNECT_MS;
        this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
      }
    });
  }

  close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sock) this.sock.destroy();
  }

  send(obj) {
    if (!this.sock || !this.connected) return false;
    try { this.sock.write(JSON.stringify(obj) + '\n'); return true; } catch (e) { return false; }
  }

  configure(cfg) { this.cfg = cfg; this.send({ op: 'config', cfg: cfg }); }

  // 样本到达即发送，定时器只补保活，平均少等约 25 毫秒。
  params(sample) { this.latest = sample; this._tick(sample.effect); }

  test() { return this.send({ op: 'test' }); }

  /* 请求技术详情，结果通过 diag 事件返回。 */
  diagnose() { return this.send({ op: 'diag' }); }

  _tick(effect) {
    const p = this.latest, now = Clock.now();
    if (!p || (now - p.at > STALE_MS && !(p.rpm < 100 && now - p.at < OFF_KEEP_MS))) return;
    const rpm = Math.round(p.rpm), load = Math.round(p.load * 1000) / 1000, speed = Math.round(p.speed * 10) / 10;
    // 音频转速可以外推，音效响度计算仍使用实测转速。
    const measuredRpm = Number.isFinite(p.measuredRpm) ? Math.round(p.measuredRpm) : rpm;
    // 四舍五入后发送；值未变化时每 500 毫秒保活。
    const key = [rpm, measuredRpm, load, speed, !!p.overrun, !!p.liftResume].join('|');
    if (!effect && key === this.lastKey && now - this.lastSend < 500) return;
    this.lastKey = key; this.lastSend = now;
    // 换挡前转速和掉转量仅用于本次事件，保活时不重复发送。
    this.send({ op: 'params', rpm: rpm, measuredRpm: measuredRpm, load: load, speed: speed, overrun: p.overrun,
      liftResume: p.liftResume, effect: effect, liftLoad: effect === 'overrun' ? p.liftLoad : undefined,
      shiftRpm: effect === 'shift' ? p.shiftRpm : undefined, shiftDrop: effect === 'shift' ? p.shiftDrop : undefined,
      effectSource: effect ? (p.effectFromGear ? 'gear' : p.src) : undefined, gear: effect ? p.gear : undefined });
  }

  /* 应用是否还在启动连接的宽限期内。 */
  waiting() { return !this.connected && Clock.now() - this.startedAt < WAIT_MS; }

  /* 说明服务连接失败的原因。 */
  why() {
    const now = Clock.now();
    if (!this.whyAt || now - this.whyAt > 1000) { this.whyAt = now; this.whyText = this._why(); }   // 每帧都会读取。
    return this.whyText;
  }
  _why() {
    const codes = SOCKETS.map(p => this.errors[p]).filter(Boolean);
    if (codes.indexOf('EACCES') >= 0 || codes.indexOf('EPERM') >= 0) return 'kein Zugriff auf den Dienst';
    let running = false;
    try {
      const st = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
      running = st && Math.abs(Date.now() - (st.at || 0)) < 10000;   // 状态文件由另一进程写入，比较系统时间。
    } catch (e) { running = false; }
    return running ? 'Dienst läuft, antwortet aber nicht (' + (codes[0] || '?') + ')' : 'Dienst läuft nicht';
  }

  _onMessage(line) {
    let m;
    try { m = JSON.parse(line); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.op === 'diag' && Array.isArray(m.lines)) {
      this.daemonDiag = m.lines.map(String);
      // 仅在诊断时记录车机音频通道，每次应用启动最多一次。
      if (!this.loggedChannels) { this.loggedChannels = true; this.daemonDiag.forEach(x => AudioLink.logLong(this.log, x)); }
      this.emit('diag');
      return;
    }
    if (m.op !== 'status') return;
    // 每隔至少 30 秒记录新增卡顿，让二维码日志带有时间。
    const u = m.underruns || 0, now = Clock.now();
    if (u < (this.logDrops || 0)) this.logDrops = u;       // 音频服务已重新启动。
    if (u > (this.logDrops || 0) && now - (this.logDropsAt || 0) > 30000) {
      this.log.info('iconix: Aussetzer ' + u + ' (+' + (u - (this.logDrops || 0)) + '; davon Player zu spät ' + (m.xruns || 0) + '), Vorlauf ' + m.leadMs + ' ms, ALSA-Puffer ' + (m.bufMs || '?') + '/' + (m.perMs || '?') +
        ' ms, Echtzeit ' + (m.rt || '?') + ', verspätet ' + (m.late || 0) + ', längste Pause ' + (m.gapMs || 0) + ' ms');
      this.logDrops = u; this.logDropsAt = now;
    }
    this.daemonStatus = m;
  }

  /* 以逗号分隔将长列表拆成不足 230 字符的日志行，二维码日志超过 300 字符会截断。 */
  static logLong(log, text) {
    let line = '';
    String(text).split(', ').forEach(x => {
      if (line && line.length + x.length > 220) { log.info('iconix: ' + line + ','); line = '…'; }
      line += (line === '' ? '' : line === '…' ? ' ' : ', ') + x;
    });
    if (line) log.info('iconix: ' + line);
  }

}

module.exports = AudioLink;
module.exports.SOCKETS = SOCKETS;
