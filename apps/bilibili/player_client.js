'use strict';
/**
 * 与 bilibili-player 服务通信的客户端（Node 8 兼容）。
 *
 * 服务由 MGU Store 的 bilibili-player 工具安装，以 root 运行，负责 ffmpeg 解码、视频帧文件
 * （/dev/shm/mgu-video-bili）与 ALSA 音频输出。控制接口为 Unix Socket 上的“一行一个 JSON”：
 *   -> {"op":"play", ...} / {"op":"pause"} / {"op":"resume"} / {"op":"seek","to":12.5} / {"op":"stop"} / {"op":"status"} / {"op":"ping"}
 *   <- 每行一个 JSON 响应，{"ok":true,...} 或 {"ok":false,"error":"..."}
 *
 * 为了能在 Windows 上做集成测试，opts.tcp = '127.0.0.1:端口'（或环境变量 BILIPLAY_TCP）时改用 TCP。
 */
const net = require('net');
const EventEmitter = require('events');

const DEFAULT_SOCKET = process.env.BILIPLAY_SOCKET || '/run/bilibili-player/ctl.sock';
const ANSWER_MS = 15000;
const CONNECT_MS = 1500;
const UNREACHABLE = '播放器组件未运行（请在 MGU Store 安装 Bilibili Player）';

class PlayerClient extends EventEmitter {
  constructor(opts) {
    super();
    opts = opts || {};
    this.log = opts.log || console;
    this.socketPath = opts.socket || DEFAULT_SOCKET;
    this.tcp = opts.tcp || process.env.BILIPLAY_TCP || null;
    this.reconnectMs = opts.reconnectMs || 1500;
    this.sock = null;
    this.connecting = null;
    this.connectingSock = null;
    this.buf = '';
    this.waiting = [];
    this.closed = false;
  }

  _target() {
    if (this.tcp) {
      const i = this.tcp.lastIndexOf(':');
      return { host: this.tcp.slice(0, i), port: Number(this.tcp.slice(i + 1)) };
    }
    return { path: this.socketPath };
  }

  _connect() {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (this.closed) return Promise.reject(new Error('closed'));
    this.connecting = new Promise((resolve, reject) => {
      let settled = false;
      const s = net.connect(this._target());
      this.connectingSock = s;
      const timer = setTimeout(() => fail('连接超时'), CONNECT_MS);
      function fail(why) {
        if (settled) return;
        settled = true; clearTimeout(timer);
        try { s.destroy(); } catch (e) { /* ignore */ }
        reject(new Error(why));
      }
      s.setEncoding('utf8');
      s.on('connect', () => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        this.connecting = null; this.connectingSock = null;
        this.sock = s; this.buf = '';
        s.on('data', (d) => this._data(d));
        s.on('error', (e) => { if (this.log && this.log.warn) this.log.warn('biliplay: ' + (e && e.message)); });
        s.on('close', () => this._closed(s));
        resolve();
      });
      s.on('error', (e) => fail((e && e.message) || 'socket error'));
      s.on('close', () => fail('连接已关闭'));
    });
    // 下一次调用失败后允许重新连接。
    const clear = () => { if (this.connecting) { this.connecting = null; this.connectingSock = null; } };
    this.connecting.then(clear, clear);
    return this.connecting;
  }

  _closed(s) {
    if (this.sock === s) this.sock = null;
    const ws = this.waiting; this.waiting = [];
    ws.forEach((w) => { clearTimeout(w.timer); w.resolve({ ok: false, unreachable: true, error: '播放器服务已断开' }); });
    this.emit('closed');
  }

  _data(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      const w = this.waiting.shift();
      if (!w) continue;
      let a;
      try { a = JSON.parse(line); } catch (e) { a = { ok: false, error: '播放器返回了无法识别的数据' }; }
      clearTimeout(w.timer);
      w.resolve(a);
    }
  }

  /** 发送一条命令并等待响应。服务未运行时返回 {ok:false, unreachable:true, error}。 */
  send(req) {
    return this._connect().then(() => new Promise((resolve) => {
      if (!this.sock) { resolve({ ok: false, unreachable: true, error: UNREACHABLE }); return; }
      const w = { resolve: resolve, timer: null };
      w.timer = setTimeout(() => {
        const i = this.waiting.indexOf(w);
        if (i >= 0) this.waiting.splice(i, 1);
        try { if (this.sock) this.sock.destroy(); } catch (e) { /* ignore */ }
        resolve({ ok: false, unreachable: true, error: '播放器服务响应超时' });
      }, ANSWER_MS);
      this.waiting.push(w);
      try { this.sock.write(JSON.stringify(req) + '\n'); }
      catch (e) {
        clearTimeout(w.timer);
        const j = this.waiting.indexOf(w); if (j >= 0) this.waiting.splice(j, 1);
        resolve({ ok: false, unreachable: true, error: UNREACHABLE });
      }
    }), () => ({ ok: false, unreachable: true, error: UNREACHABLE }));
  }

  close() {
    this.closed = true;
    if (this.connectingSock) { try { this.connectingSock.destroy(); } catch (e) { /* ignore */ } }
    if (this.sock) { try { this.sock.destroy(); } catch (e) { /* ignore */ } }
    this.sock = null;
    const ws = this.waiting; this.waiting = [];
    ws.forEach((w) => { clearTimeout(w.timer); w.resolve({ ok: false, unreachable: true, error: '播放器客户端已关闭' }); });
  }
}

module.exports = { PlayerClient: PlayerClient, UNREACHABLE: UNREACHABLE, DEFAULT_SOCKET: DEFAULT_SOCKET };
