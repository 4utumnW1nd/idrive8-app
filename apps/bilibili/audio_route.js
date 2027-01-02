'use strict';
/**
 * 通过 BMW 音频管理器（GENIVI AM）把 1048 OAPGenericOverlay（24 kHz 单声道叠加通道）
 * 接到 1024 MediaSink_Front，让 bilibili-player 写入 plug:smartx:<叠加通道> 的声音从扬声器输出。
 * 做法与 apps/iconix_sounds/car_route.js 的 overlay 路由一致（同一套 SOME/IP 接口与方法）：
 * 连接尚未就绪的 6～8 秒内音频不可听；连接期间车机会压低原音乐音量，断开后恢复。
 * 只保留播放所需的最小部分：connect / verify / disconnect / 清理上次遗留。
 */
const fs = require('fs');
const path = require('path');

const AM = 'org.genivi.am.commandinterface.CommandControl';
const INSTANCE = '1';
const SOURCE = 1048, SINK = 1024;
const CALL_MS = 5000;
const POLL_MS = 400;
const CS = ['CS_UNKNOWN', 'CS_CONNECTING', 'CS_CONNECTED', 'CS_DISCONNECTING', 'CS_DISCONNECTED', 'CS_SUSPENDED'];

function csName(v) { return typeof v === 'number' ? (CS[v] || String(v)) : String(v); }
function okReply(r) {
  const e = r && typeof r === 'object' ? r.amError : r;
  return e === undefined || e === 'E_OK' || e === 'E_ALREADY_EXISTS' || e === 0;
}
function errOf(r) {
  const e = r && typeof r === 'object' ? r.amError : r;
  return e === undefined ? null : String(e);
}
function listOf(r, prefer) {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== 'object') return [];
  for (let i = 0; i < prefer.length; i++) if (Array.isArray(r[prefer[i]])) return r[prefer[i]];
  const k = Object.keys(r).filter((x) => Array.isArray(r[x]))[0];
  return k ? r[k] : [];
}
function bootId() {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch (e) { return null; }
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

class OverlayRoute {
  constructor(signals, log, dataDir) {
    this.signals = signals;
    this.log = log || console;
    this.file = dataDir ? path.join(dataDir, 'bilibili_audio_route.json') : null;
    this.am = null;
    this.conn = null;            // { id }
    this.connState = null;
    this.connecting = null;
    this.cleaned = false;
    this.unavail = 0;
  }

  async _proxies() {
    if (this.am) return;
    if (!this.signals || typeof this.signals.proxy !== 'function') throw new Error('SOME/IP-Schnittstelle nicht verfügbar');
    this.am = await this.signals.proxy(AM, INSTANCE);
    // 与 iconix_sounds 的 car_route 一样：开机初期先完成订阅，音频管理器接口才开始接受调用。
    if (typeof this.signals.on === 'function') {
      ['volumeChanged', 'sinkMuteStateChanged', 'mainSinkSoundPropertyChanged'].forEach((n) => {
        try { Promise.resolve(this.signals.on(this.am, n, () => {}, this.log)).catch(() => {}); } catch (e) { /* 当前环境缺少该广播时忽略。 */ }
      });
    }
    if (typeof this.signals.onAvailable === 'function') {
      try { Promise.resolve(this.signals.onAvailable(this.am, () => {})).catch(() => {}); } catch (e) { /* 忽略。 */ }
    }
    this.log.info('bilibili: 音频管理器代理已获取');
  }

  async _call(method, params) {
    try {
      const r = await this.signals.call(this.am, method, params || {}, CALL_MS);
      this.unavail = 0;
      return r;
    } catch (e) {
      if (/unavailable/i.test(String(e && e.message || e)) && ++this.unavail >= 5) {
        this.unavail = 0;
        const x = this.am;
        try { if (x && x.shutdown) Promise.resolve(x.shutdown()).catch(() => {}); } catch (e2) { /* ignore */ }
        this.am = null;
      }
      throw e;
    }
  }

  async _connections() {
    const r = await this._call('getListMainConnections', {});
    return listOf(r, ['listMainConnections', 'listConnections']).map((c) => ({
      id: c.mainConnectionID, source: c.sourceID, sink: c.sinkID,
      state: c.connectionState !== undefined ? csName(c.connectionState) : null
    }));
  }

  _save() {
    if (!this.file) return;
    try { fs.writeFileSync(this.file, JSON.stringify({ mainConnectionID: this.conn && this.conn.id, source: SOURCE, sink: SINK, bootId: bootId() })); }
    catch (e) { /* ignore */ }
  }

  _unlink() { if (this.file) { try { fs.unlinkSync(this.file); } catch (e) { /* ignore */ } } }

  /** 删除同一次开机中上一次运行（应用重启前）遗留的连接。 */
  async cleanup() {
    if (this.cleaned) return;
    this.cleaned = true;
    if (!this.file) return;
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { saved = null; }
    if (!saved || saved.mainConnectionID == null) return;
    const bid = bootId();
    if (!(saved.bootId && bid && saved.bootId === bid)) return;
    try {
      await this._proxies();
      await this._call('disconnect', { mainConnectionID: saved.mainConnectionID });
      this.log.info('bilibili: 已断开上次遗留的音频通道连接 ' + saved.mainConnectionID);
    } catch (e) { /* 连接已不存在或音频管理器未就绪。 */ }
    this._unlink();
  }

  /** 确保叠加路由可听。成功返回 true；失败或超时返回 false（调用方可以只播放画面）。 */
  connect(timeoutMs) {
    if (this.connecting) return this.connecting;
    this.connecting = this._connect(timeoutMs || 9000).then((r) => { this.connecting = null; return r; },
      (e) => { this.connecting = null; throw e; });
    return this.connecting;
  }

  async _connect(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    await this._proxies();
    await this.cleanup();
    let list = [];
    try { list = await this._connections(); } catch (e) { list = []; }
    let mine = list.filter((c) => c.source === SOURCE && c.sink === SINK)[0] || null;
    if (!mine) {
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (c.source === SOURCE && !(c.sink === SINK)) {
          try { await this._call('disconnect', { mainConnectionID: c.id }); } catch (e) { /* ignore */ }
        }
      }
      const res = await this._call('connect', { sourceID: SOURCE, sinkID: SINK });
      this.log.info('bilibili: AM connect(' + SOURCE + '->' + SINK + ') => ' + JSON.stringify(res).slice(0, 200));
      if (!okReply(res)) throw new Error('音频通道连接被拒绝: ' + errOf(res));
      try {
        list = await this._connections();
        mine = list.filter((c) => c.source === SOURCE && c.sink === SINK)[0] || null;
      } catch (e) { mine = null; }
    }
    this.conn = { id: mine ? mine.id : null };
    this._save();
    this.connState = mine ? mine.state : null;
    this.log.info('bilibili: AM 连接状态 ' + this.connState + '（mainConnectionID ' + (this.conn ? this.conn.id : '?') + '），等待 CS_CONNECTED…');
    // 等待 CS_CONNECTED（实车约 6 秒）。没有状态字段的固件等待 1.5 秒后视为可用。
    let waited = 0;
    while (true) {
      if (mine && (mine.state === 'CS_CONNECTED' || !mine.state)) return true;
      if (Date.now() >= deadline) break;
      await sleep(POLL_MS); waited += POLL_MS;
      try {
        list = await this._connections();
        mine = list.filter((c) => c.source === SOURCE && c.sink === SINK)[0] || null;
        if (!mine) { this.conn = { id: null }; this.connState = null; }
        else {
          this.conn = { id: mine.id };
          if (mine.state !== this.connState) { this.connState = mine.state; this.log.info('bilibili: AM 连接状态 ' + mine.state + '（已等待 ' + waited + ' ms）'); }
          if (!mine.state && waited >= 1500) return true;
          if (mine.state === 'CS_CONNECTED') { this.log.info('bilibili: 音频叠加通道已可听（' + waited + ' ms）'); return true; }
        }
      } catch (e) { /* 继续等待。 */ }
    }
    this.log.warn('bilibili: 音频叠加通道在 ' + timeoutMs + ' 毫秒内未就绪');
    return false;
  }

  async verify() {
    if (!this.conn || !this.am) return false;
    try {
      const list = await this._connections();
      const c = list.filter((x) => x.source === SOURCE && x.sink === SINK)[0];
      if (!c) { this.conn = null; this.connState = null; return false; }
      this.connState = c.state; this.conn.id = c.id;
      return c.state === 'CS_CONNECTED' || !c.state;
    } catch (e) { return !!this.conn; }
  }

  async disconnect() {
    const c = this.conn;
    this.conn = null; this.connState = null;
    this._unlink();
    if (!c) return;
    if (c.id != null && this.am) {
      try { await this._call('disconnect', { mainConnectionID: c.id }); }
      catch (e) { this.log.warn('bilibili: 音频通道断开失败: ' + (e && e.message || e)); }
    }
    this.log.info('bilibili: 音频叠加通道已断开');
  }
}

module.exports = OverlayRoute;
