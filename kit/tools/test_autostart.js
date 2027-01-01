'use strict';
/**
 * 模拟车机只调用 impl.background、用户未打开页面的自动启动。车辆服务、音频管理器和音频服务延迟就绪。
 * 验证设置和转速最终发送到模拟服务，路由建立后解除 hold，退出时释放路由。运行 node kit/tools/test_autostart.js。
 */
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..', '..');
const SOCK = process.platform === 'win32' ? '\\\\.\\pipe\\iconix-autostart-' + process.pid : path.join(os.tmpdir(), 'iconix-autostart-' + process.pid + '.sock');
process.env.ICONIX_AUDIOD_SOCKET = SOCK;
process.env.ICONIX_STATUS_FILE = path.join(os.tmpdir(), 'iconix-autostart-none.json');
process.env.ICONIX_FALLBACK_MS = '600000';   // 应用不直接播放音频。

let impl = null;
const load = Module._load;
Module._load = function (r) { return r === './kit/mgu' ? { run(x) { impl = x; } } : load.apply(this, arguments); };
require(path.join(ROOT, 'apps/iconix_sounds/main.js'));

const lines = [], log = {};
['info', 'warn', 'error', 'debug'].forEach((k) => { log[k] = (m) => lines.push(String(m)); });
const app = new EventEmitter(); app.startReason = 'AUTOSTART';
const handlers = {}, tries = {};
const am = { conns: [], id: 2, down: true };
const signals = {
  watch: async (iface, inst, h) => {
    tries[iface] = (tries[iface] || 0) + 1;
    if (/vehicle\.CDS$/.test(iface) && tries[iface] === 1) return { error: 'Error: init timeout', shutdown() {} };
    handlers[iface] = h;
    return { shutdown() {} };
  },
  proxy: async (iface) => { if (am.down) throw new Error('not available yet'); return { iface }; },
  call: async (p, m, x) => {
    if (m === 'getListMainConnections') return { listConnections: am.conns.map((c) => Object.assign({}, c)) };
    if (m === 'getListMainSinks') return { listMainSinks: [{ sinkID: 1, volume: 20 }] };
    if (m === 'getListMainSources') return { listMainSources: [] };
    if (m === 'connect') { am.conns.push({ mainConnectionID: am.id, sourceID: x.sourceID, sinkID: x.sinkID, connectionState: 2 }); return { amError: 'E_OK', mainConnectionID: am.id++ }; }
    if (m === 'disconnect') { am.conns = am.conns.filter((c) => c.mainConnectionID !== x.mainConnectionID); return { amError: 'E_OK' }; }
    return {};
  }
};
const got = { config: [], params: [] };
const clients = [];
const server = net.createServer((s) => {
  clients.push(s);
  let rx = ''; s.setEncoding('utf8'); s.on('error', () => {});
  s.on('data', (d) => { rx += d; const l = rx.split('\n'); rx = l.pop(); l.filter(Boolean).forEach((x) => { const m = JSON.parse(x); if (got[m.op]) got[m.op].push(m); }); });
  s.write(JSON.stringify({ op: 'status', version: '99.0.0', backend: 'x', playing: true, wants: true }) + '\n');
});
async function until(what, fn, ms) {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('nicht erreicht: ' + what + '\n' + lines.join('\n')); await new Promise((ok) => setTimeout(ok, 25)); }
  console.log('ok   ' + what);
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iconix-autostart-'));
  // 模拟 Kit 传入 app.json 的设置。
  const spec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/iconix_sounds/app.json'), 'utf8')), values = {};
  spec.settings.forEach((x) => { values[x.key] = x.default; });
  const settings = { get: (k) => values[k], set(k, v) { values[k] = v; }, onChange() {} };
  await impl.background({ app, log, settings, signals, spec, dataDir: dir });
  // 模拟车机还未就绪，服务、音频管理器和转速订阅都不可用。
  await new Promise((ok) => setTimeout(ok, 700));
  assert.ok(!handlers['de.bmw.infotainment.vehicle.CDS'] && !am.conns.length);
  server.listen(SOCK);
  await until('Drehzahl-Abo wird nachgeholt', () => handlers['de.bmw.infotainment.vehicle.CDS'], 8000);
  const rpm = setInterval(() => handlers['de.bmw.infotainment.vehicle.CDS'].statusEngineSpeed2({ actualValueRPMEngineCrankshaft: 3200 + Math.round(Math.random() * 40) }), 60);
  await until('Audio-Dienst verbunden, Einstellungen da', () => got.config.length, 8000);
  await until('Drehzahl kommt beim Dienst an', () => got.params.some((m) => m.rpm > 700), 5000);
  am.down = false;
  const say = (o) => clients.forEach((s) => s.write(JSON.stringify(Object.assign({ op: 'status', version: '99.0.0', backend: 'x', playing: true, wants: true }, o)) + '\n'));
  await until('Tonweg verbunden', () => am.conns.length === 1, 6000);
  await until('Ton freigegeben', () => got.config.length && got.config[got.config.length - 1].cfg.hold === false, 6000);
  // 服务报告 CarPlay 音乐流已开始播放后，切换为直混并释放自身连接。
  const lastCfg = () => got.config[got.config.length - 1].cfg;
  assert.ok(lastCfg().mixProbe.indexOf('CarPlayMain_CF_48_STEREO') >= 0, 'Dienst soll den Musikstrom beobachten');
  am.conns.push({ mainConnectionID: 900, sourceID: 266, sinkID: 1024, connectionState: 2 });
  let alive = true;
  const beat = setInterval(() => say({ device: lastCfg().device, mix: { CarPlayMain_CF_48_STEREO: { alive, err: null, ring: '4x256 2ch s16' } } }), 100);
  await until('Musik läuft: mischt in die Musik', () => lastCfg().device === 'mix:CarPlayMain_CF_48_STEREO' && lastCfg().hold === false, 8000);
  await until('dabei keine eigene Verbindung', () => am.conns.length === 1 && am.conns[0].sourceID === 266, 4000);
  alive = false;
  await until('Musik pausiert: wieder Overlay', () => /^smartx:Media_Overlay/.test(lastCfg().device) && lastCfg().hold === false && am.conns.length === 2, 10000);
  clearInterval(beat);
  am.conns = am.conns.filter((c) => c.sourceID !== 266);
  assert.ok(got.config[got.config.length - 1].cfg.enabled, 'Sound an');
  await until('Zeiten stehen im Log', () => ['App (AUTOSTART)', 'erste Drehzahl', 'Audio-Dienst verbunden', 'Tonweg hörbar', 'Ton läuft'].every((t) => lines.some((l) => l.indexOf('iconix: Start: ' + t) === 0)), 3000);
  clearInterval(rpm);
  app.emit('shutdown');
  await until('Beenden gibt den Tonweg frei', () => am.conns.length === 0, 200);
  console.log('Autostart-Test bestanden');
  process.exit(0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
