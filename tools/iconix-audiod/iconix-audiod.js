'use strict';
/*
 * iconix-audiod 是模拟声浪的实验性音频服务。
 * 在车机上通过 MGU Store 的 root 工具以 systemd 服务运行，兼容 Node 8。通过 Unix Socket 接收转速、负载、车速和设置，由 engine.js 合成并调用 alsa_play.py 输出。
 * 普通权限的应用可连 /run/iconix-audiod/audiod.sock 或 /tmp/iconix-audiod.sock。车机的 /tmp 是进程共享的 tmpfs，Kit 也在此存放渲染帧。
 * 定期写入 /tmp/iconix-audiod.json，应用在 Socket 不可用时仍可判断服务是否运行。
 * 直接执行 node iconix-audiod.js 启动服务。带 --diag-json 时在独立进程中以 JSON 输出音频通道和环形缓冲区信息。
 * ICONIX_AUDIOD_SOCKET 可指定 Socket 路径（Windows 测试使用命名管道）。ICONIX_STATUS_FILE 可改写状态文件路径。另外支持 engine.js 中的环境变量。
 */
const fs = require('fs');
const net = require('net');
const cp = require('child_process');
const path = require('path');
const E = require('./engine');

const VERSION = '1.4.7';
const SOCKETS = process.env.ICONIX_AUDIOD_SOCKET
  ? [process.env.ICONIX_AUDIOD_SOCKET]
  : ['/run/iconix-audiod/audiod.sock', '/tmp/iconix-audiod.sock'];
const STATUS_FILE = process.env.ICONIX_STATUS_FILE || '/tmp/iconix-audiod.json';

function log(msg) { console.log(new Date().toISOString() + ' iconix-audiod: ' + msg); }

// ---------------------------------------------------------------------------
// 音频服务。
// ---------------------------------------------------------------------------
function runDaemon() {
  // 允许 alsa_play.py 的 realtime_parent 为本进程设置实时调度优先级。
  process.env.ICONIX_RT_PARENT = '1';
  const clients = new Set();
  const servers = [];
  let lastLine = '', lastSent = 0, diagBusy = false;

  const engine = new E.Engine({ log: log, onStatus: function () { broadcast(false); } });

  function status() {
    const s = engine.status();
    s.op = 'status'; s.version = VERSION; s.via = 'daemon'; s.at = Date.now();
    s.sockets = servers.filter(function (x) { return x.ok; }).map(function (x) { return x.path; });
    return s;
  }
  function broadcast(onlyIfChanged) {
    const line = JSON.stringify(status()) + '\n';
    const now = E.clock.now();
    if (onlyIfChanged && line.replace(/"at":\d+,?/, '') === lastLine.replace(/"at":\d+,?/, '') && now - lastSent < 5000) return;
    lastLine = line; lastSent = now;
    clients.forEach(function (c) { try { c.write(line); } catch (e) { /* 忽略异常。 */ } });
  }
  // 状态变化就写入，否则每 5 秒更新一次心跳。应用将 10 秒以内的状态视为服务运行。
  let lastFile = '', lastFileAt = 0;
  function writeStatusFile() {
    try {
      const st = status();
      delete st.outputPeakDb;
      delete st.outputEffect;
      delete st.driveEffects;
      const cmp = JSON.stringify(Object.assign({}, st, { at: 0 })), now = E.clock.now();
      if (cmp === lastFile && now - lastFileAt < 5000) return;
      lastFile = cmp; lastFileAt = now;
      const tmp = STATUS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(st));
      try { fs.chmodSync(tmp, 420 /* 文件权限为 0644。 */); } catch (e) { /* 忽略异常。 */ }
      fs.renameSync(tmp, STATUS_FILE);
    } catch (e) { /* /tmp 不可写时继续运行。 */ }
  }

  function onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.op === 'params') engine.params(m);
    else if (m.op === 'config') { engine.configure(m.cfg); }
    else if (m.op === 'test') { log('Testsound'); engine.test(); }
    else if (m.op === 'hello') log('App verbunden: ' + m.id + ' ' + m.version);
    else if (m.op === 'diag') {
      if (diagBusy) return;
      diagBusy = true;
      // 诊断耗时约一秒，用独立进程执行，避免阻塞音频服务。
      cp.execFile(process.execPath, [__filename, '--diag-json'], { timeout: 20000, maxBuffer: 1 << 23 }, function (e, stdout) {
        diagBusy = false;
        let lines;
        try {
          const x = JSON.parse(stdout), eps = x.endpoints;
          lines = ['SmartX-Kanäle (Wiedergabe): ' + (eps.length ? eps.join(', ') : 'keine in /dev/shm'), E.ringLine(x.rings)];
        } catch (x) { lines = ['Diagnose fehlgeschlagen: ' + (e && e.message || x.message)]; }
        const msg = JSON.stringify({ op: 'diag', lines: lines }) + '\n';
        clients.forEach(function (c) { try { c.write(msg); } catch (x) { /* 忽略异常。 */ } });
      });
    }
  }

  function listen(p) {
    const entry = { path: p, ok: false };
    servers.push(entry);
    const isPipe = p.indexOf('\\\\.\\pipe\\') === 0;
    if (!isPipe) {
      try { fs.mkdirSync(path.dirname(p), 493 /* 目录权限为 0755。 */); } catch (e) { /* 目录已存在时继续。 */ }
      try { fs.unlinkSync(p); } catch (e) { /* 文件不存在时继续。 */ }
    }
    const server = net.createServer(function (sock) {
      clients.add(sock);
      sock.setEncoding('utf8');
      let rx = '';
      sock.on('data', function (d) {
        rx += d;
        let i;
        while ((i = rx.indexOf('\n')) >= 0) {
          const line = rx.slice(0, i); rx = rx.slice(i + 1);
          if (!line) continue;
          try { onMessage(JSON.parse(line)); } catch (e) { /* 跳过格式错误的行。 */ }
        }
        if (rx.length > 65536) rx = '';
      });
      sock.on('error', function () { /* 后续会触发 close。 */ });
      sock.on('close', function () {
        clients.delete(sock);
        if (!clients.size) engine.configure({ steady: false });   // 应用断开后结束校准，避免持续播放。
      });
      try { sock.write(JSON.stringify(status()) + '\n'); } catch (e) { /* 忽略异常。 */ }
    });
    server.on('error', function (e) { log('Socket ' + p + ': ' + e.message); });
    server.listen(p, function () {
      entry.ok = true;
      if (!isPipe) { try { fs.chmodSync(p, 438 /* Socket 权限为 0666，允许无 root 权限的应用连接。 */); } catch (e) { log('chmod ' + p + ': ' + e.message); } }
      log('lauscht auf ' + p);
    });
    entry.server = server;
  }

  SOCKETS.forEach(listen);
  engine.start();
  log('Version ' + VERSION);

  setInterval(function () { broadcast(true); }, 250);
  writeStatusFile();
  setInterval(writeStatusFile, 2000);

  function shutdown() {
    log('beende');
    engine.stop();
    servers.forEach(function (s) {
      try { s.server.close(); } catch (e) { /* 忽略异常。 */ }
      if (s.path.indexOf('\\\\.\\pipe\\') !== 0) { try { fs.unlinkSync(s.path); } catch (e) { /* 忽略异常。 */ } }
    });
    try { fs.unlinkSync(STATUS_FILE); } catch (e) { /* 忽略异常。 */ }
    setTimeout(function () { process.exit(0); }, 400);
  }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', function (e) { log('Fehler: ' + (e && e.stack || e)); });
}

if (require.main === module) {
  if (process.argv.indexOf('--diag-json') >= 0) process.stdout.write(JSON.stringify({ endpoints: E.smartxEndpoints(), rings: E.rings() }));
  else runDaemon();
}

