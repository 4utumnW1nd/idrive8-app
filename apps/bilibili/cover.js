'use strict';
/**
 * B 站视频封面：App 自己用 Node https（mgu-uplink 租约 DNS）下载 480×270 的 JPEG，
 * 用 jpeg.js 解码成 RGBA，再交给 Kit 的图像表（Recorder.setImage / cv.image）。
 *
 * 封面只是装饰：下载、解码或上传失败时界面继续显示自绘的渐变占位封面，
 * 不影响列表、登录、详情与播放。当前页面最多占用 5 个图像槽（201..205）。
 */
const https = require('https');
const { URL } = require('url');
const uplink = require('./uplink');
const jpeg = require('./jpeg');
const Bili = require('./bili');

const SUFFIX = '@480w_270h_1c.jpg';
const TIMEOUT_MS = 9000;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_STREAMS = 2;
const MAX_CACHE = 12;
const RETRY_MS = 60000;
const SLOT_BASE = 201;
const MAX_SLOTS = 9;      // 列表 9 张（3×3）；详情页当前视频与 4 条推荐共用这些槽位

function coverUrl(pic) {
  const u = String(pic || '');
  if (!/^https?:\/\//.test(u)) return '';
  const q = u.indexOf('?');
  const base = q >= 0 ? u.slice(0, q) : u, tail = q >= 0 ? u.slice(q) : '';
  if (base.indexOf('@') >= 0) return u.replace(/^http:/, 'https:');
  return base.replace(/^http:/, 'https:') + SUFFIX + tail;
}

function rawGet(url, headers, lookup, redirects) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    let x;
    try { x = new URL(url); } catch (e) { finish(reject, new Error('bad cover url')); return; }
    const options = {
      hostname: x.hostname, port: x.port || 443, path: x.pathname + x.search, method: 'GET',
      headers: headers, timeout: TIMEOUT_MS
    };
    if (lookup) options.lookup = lookup;
    const req = https.request(options, (res) => {
      const loc = res.headers && res.headers.location;
      if (res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
        res.resume();
        const next = /^https?:\/\//.test(loc) ? loc : new URL(loc, url).toString();
        rawGet(next, headers, lookup, redirects - 1).then((b) => finish(resolve, b), (e) => finish(reject, e));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); finish(reject, new Error('HTTP ' + res.statusCode)); return; }
      const chunks = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > MAX_BYTES) { req.destroy(); finish(reject, new Error('封面过大')); return; }
        chunks.push(c);
      });
      res.on('error', () => finish(reject, new Error('连接中断')));
      res.on('end', () => finish(resolve, Buffer.concat(chunks)));
    });
    req.on('timeout', () => { req.destroy(); finish(reject, new Error('请求超时')); });
    req.on('error', (e) => finish(reject, new Error((e && e.message) || '网络错误')));
    req.end();
  });
}

/** 居中裁成 16:9 并缩放到 480×270（B 站缩放后缀正常时本来就是 480×270，无需重采样）。 */
function fitCover(img) {
  const sw = img.width | 0, sh = img.height | 0, src = img.data;
  if (!sw || !sh || !src) throw new Error('空图像');
  let cw = sw, ch = sh;
  if (sw * 9 > sh * 16) cw = Math.floor(sh * 16 / 9);
  else if (sw * 9 < sh * 16) ch = Math.floor(sw * 9 / 16);
  const cx = (sw - cw) >> 1, cy = (sh - ch) >> 1;
  if (cw === 480 && ch === 270 && sw === 480 && sh === 270) return { width: 480, height: 270, data: src };
  const tw = 480, th = 270, out = new Uint8Array(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const sy = cy + Math.min(ch - 1, Math.floor((y + 0.5) * ch / th));
    for (let x = 0; x < tw; x++) {
      const sx = cx + Math.min(cw - 1, Math.floor((x + 0.5) * cw / tw));
      const si = (sy * sw + sx) * 4, di = (y * tw + x) * 4;
      out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = 255;
    }
  }
  return { width: tw, height: th, data: out };
}

function decodeCover(buf) {
  const img = jpeg(buf, {
    useTArray: true, formatAsRGBA: true, tolerantDecoding: true,
    maxResolutionInMP: 20, maxMemoryUsageInMB: 64
  });
  return fitCover(img);
}

function defaultFetch(url, dataDir) {
  const opts = {
    'Referer': 'https://www.bilibili.com/', 'User-Agent': Bili.UA || 'Mozilla/5.0',
    'Accept': 'image/jpeg,image/*;q=0.8'
  };
  const once = () => rawGet(url, opts, uplink.lookupFor(dataDir), 3);
  return once().catch(() => new Promise((resolve) => setTimeout(resolve, 350)).then(once));
}

class CoverCache {
  /**
   * opts: { dataDir, log, setImage(id, w, h, data), covers(共享的 st.covers), onChange(),
   *         fetch(url, dataDir), decode(buf), maxCache, maxStreams }
   */
  constructor(opts) {
    opts = opts || {};
    this.dataDir = opts.dataDir || '';
    this.log = opts.log || { warn: function () {} };
    this.setImage = opts.setImage || function () {};
    this.covers = opts.covers || {};
    this.onChange = opts.onChange || function () {};
    this.fetch = opts.fetch || defaultFetch;
    this.decode = opts.decode || decodeCover;
    this.maxCache = opts.maxCache || MAX_CACHE;
    this.maxStreams = opts.maxStreams || MAX_STREAMS;
    this.slots = {};
    this.cache = new Map();
    this.queue = [];
    this.active = 0;
    this.failAt = {};
    this.seq = 0;
  }

  _slotFor(bvid) {
    for (const k of Object.keys(this.slots)) if (this.slots[k] && this.slots[k].bvid === bvid) return this.slots[k];
    return null;
  }

  _publish(slotId, img) {
    const ent = this.slots[slotId];
    if (!ent || !img || !img.data) return;
    try { this.setImage(slotId, img.width, img.height, img.data); }
    catch (e) { this.log.warn('bilibili: cover upload: ' + (e && e.message || e)); return; }
    ent.state = 'ready';
    this.covers[ent.bvid] = { ready: true, id: slotId };
    this.onChange();
  }

  _remember(bvid, img) {
    this.cache.delete(bvid);
    this.cache.set(bvid, img);
    if (this.cache.size > this.maxCache) {
      const keys = Array.from(this.cache.keys());
      for (let i = 0; i < keys.length && this.cache.size > this.maxCache; i++) {
        if (!this._slotFor(keys[i])) this.cache.delete(keys[i]);
      }
    }
  }

  _pump() {
    while (this.active < this.maxStreams && this.queue.length) {
      const slotId = this.queue.shift();
      const ent = this.slots[slotId];
      if (!ent) continue;
      ent.queued = false;
      if (ent.state !== 'new') continue;
      ent.state = 'loading';
      const token = ent.token = ++this.seq, bvid = ent.bvid;
      this.active++;
      Promise.resolve().then(() => this.fetch(coverUrl(ent.pic), this.dataDir)).then((buf) => {
        if (!buf || !buf.length) throw new Error('空封面');
        const img = this.decode(buf);
        if (!img || !img.data) throw new Error('无法解码');
        const cur = this.slots[slotId];
        if (!cur || cur.token !== token) return;
        this._remember(bvid, img);
        this._publish(slotId, img);
      }).catch((e) => {
        const cur = this.slots[slotId];
        if (cur && cur.token === token) cur.state = 'failed';
        this.failAt[bvid] = Date.now();
        this.log.warn('bilibili: cover ' + bvid + ': ' + (e && e.message || e));
      }).then(() => { this.active--; this._pump(); });
    }
  }

  /** 按界面当前页的可见顺序更新封面槽；每帧调用也可以（没有变化时几乎无开销）。 */
  sync(list) {
    const wanted = (list || []).slice(0, MAX_SLOTS);
    const keep = {};
    for (let i = 0; i < MAX_SLOTS; i++) {
      const slotId = SLOT_BASE + i, item = wanted[i] || null, ent = this.slots[slotId];
      if (!item) {
        if (ent) { delete this.covers[ent.bvid]; if (ent.state === 'loading') ent.token = -1; delete this.slots[slotId]; }
        continue;
      }
      keep[item.bvid] = true;
      if (ent && ent.bvid === item.bvid) {
        if (ent.state === 'ready') {
          const c = this.covers[item.bvid];
          if (!c || !c.ready || c.id !== slotId) { const img = this.cache.get(item.bvid); if (img) this._publish(slotId, img); }
        } else if (ent.state === 'new' && !ent.queued && (!this.failAt[item.bvid] || Date.now() - this.failAt[item.bvid] > RETRY_MS)) {
          ent.queued = true; this.queue.push(slotId);
        } else if (ent.state === 'failed' && Date.now() - (this.failAt[item.bvid] || 0) > RETRY_MS) {
          ent.state = 'new'; ent.queued = true; this.queue.push(slotId);
        }
        continue;
      }
      if (ent) { delete this.covers[ent.bvid]; if (ent.state === 'loading') ent.token = -1; }
      const img = this.cache.get(item.bvid);
      this.slots[slotId] = { bvid: item.bvid, pic: item.pic, state: img ? 'ready' : 'new', queued: false, token: 0 };
      if (img) { this._publish(slotId, img); continue; }
      this.covers[item.bvid] = { ready: false, id: slotId };
      const failedAt = this.failAt[item.bvid] || 0;
      if (!failedAt || Date.now() - failedAt > RETRY_MS) {
        this.slots[slotId].queued = true; this.queue.push(slotId);
      }
    }
    Object.keys(this.covers).forEach((b) => { if (!keep[b]) delete this.covers[b]; });
    this._pump();
  }
}

module.exports = { CoverCache, coverUrl, decodeCover, fitCover, rawGet, SLOT_BASE, _internal: { fitCover, coverUrl } };
