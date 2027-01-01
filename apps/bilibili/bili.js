'use strict';
/**
 * 哔哩哔哩数据客户端，供车机应用使用。只依赖 Node 8.7 自带模块，不使用 fetch、可选链等新语法。
 *
 * 说明：B 站没有面向第三方车机客户端的公开开放平台接口，这里使用网页端使用的接口
 * （api.bilibili.com / passport.bilibili.com）。接口可能随时变化或触发风控（-412 / -352），
 * 所有失败都转成带 kind / code 的 Error，由界面层给出提示。
 */
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const uplink = require('./uplink');

const API_HOST = 'api.bilibili.com';
const PASSPORT_HOST = 'passport.bilibili.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// WBI 签名用的固定重排表（网页端 wbi 常量）。
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52
];
const SESSION_COOKIES = ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'];
const QUALITY = {
  6: '240P 极速', 16: '360P 流畅', 32: '480P 清晰', 64: '720P 高清', 74: '720P 60帧',
  80: '1080P 高清', 112: '1080P+ 高码率', 116: '1080P 60帧', 120: '4K 超清', 125: 'HDR 真彩色', 127: '8K 超高清'
};

function biliError(kind, message, extra) {
  const e = new Error(message || kind);
  e.kind = kind;
  if (extra) Object.assign(e, extra);
  return e;
}

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function rawRequestOnce(host, path, headers, timeout, lookup) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn, value) => { if (!done) { done = true; fn(value); } };
    const options = { hostname: host, port: 443, path: path, method: 'GET', headers: headers, timeout: timeout };
    if (lookup) options.lookup = lookup;      // mgu-uplink 的租约 DNS；没有时用系统默认解析。
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', () => finish(reject, biliError('network', '连接中断')));
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        try {
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          if (enc === 'gzip') buf = zlib.gunzipSync(buf);
          else if (enc === 'deflate') {
            // 弹幕 XML（list.so / comment.bilibili.com）声明 Content-Encoding: deflate，
            // 实际是带压缩位的 raw DEFLATE（cc bd ...），没有 zlib 头。
            try { buf = zlib.inflateSync(buf); } catch (e1) { buf = zlib.inflateRawSync(buf); }
          }
        } catch (e) {
          finish(reject, biliError('parse', '响应解压失败'));
          return;
        }
        finish(resolve, { status: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
      });
    });
    req.on('timeout', () => { req.destroy(); finish(reject, biliError('timeout', '请求超时')); });
    req.on('error', (e) => finish(reject, biliError('network', (e && e.message) || '网络错误')));
    req.end();
  });
}

/** 对瞬时网络错误（EHOSTUNREACH 等）重试 2 次；不重试超时和接口业务错误。 */
async function rawRequest(host, path, headers, timeout, lookup) {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await rawRequestOnce(host, path, headers, timeout, lookup);
    } catch (e) {
      last = e;
      if (!e || e.kind !== 'network' || attempt === 2) throw e;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw last;
}

/** 简单 Cookie 容器，保存登录态和 buvid 设备标识。 */
class CookieJar {
  constructor(initial) {
    this.map = {};
    if (initial) Object.keys(initial).forEach((k) => { this.map[k] = String(initial[k]); });
  }
  header() {
    return Object.keys(this.map).map((k) => k + '=' + this.map[k]).join('; ');
  }
  set(key, value) {
    if (key) this.map[key] = String(value == null ? '' : value);
  }
  setFromHeaders(lines) {
    (lines || []).forEach((line) => {
      const kv = String(line).split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) this.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    });
  }
  clearSession() {
    SESSION_COOKIES.forEach((k) => { delete this.map[k]; });
  }
  loggedIn() {
    return !!this.map.SESSDATA;
  }
}

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(parseInt(n, 10)));
}

/** 去掉搜索结果标题里的 <em class="keyword"> 高亮标签。 */
function cleanTitle(s) {
  return decodeEntities(String(s == null ? '' : s).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** "12:34" / "1:02:03" 转秒。 */
function parseDuration(d) {
  if (typeof d === 'number') return d;
  const parts = String(d || '').split(':').map((x) => parseInt(x, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function httpsUrl(u) {
  return String(u || '').replace(/^\/\//, 'https://').replace(/^http:/, 'https:');
}

/** 把热门、排行、搜索、详情里的视频统一成界面使用的形状。 */
function normVideo(v) {
  v = v || {};
  const st = v.stat || {};
  const duration = typeof v.duration === 'string' && v.duration.indexOf(':') >= 0 ? parseDuration(v.duration) : (Number(v.duration) || 0);
  return {
    bvid: v.bvid || '',
    aid: Number(v.aid || v.id || 0),
    cid: Number(v.cid || 0),
    title: cleanTitle(v.title),
    owner: String(v.owner && v.owner.name || v.author || ''),
    mid: Number(v.owner && v.owner.mid || v.mid || 0),
    pic: httpsUrl(v.pic),
    duration: duration,
    views: Number(st.view != null ? st.view : v.play) || 0,
    danmaku: Number(st.danmaku != null ? st.danmaku : v.video_review) || 0,
    like: Number(st.like != null ? st.like : v.like) || 0,
    pubdate: Number(v.pubdate) || 0,
    desc: String(v.desc || v.description || ''),
    tname: String(v.tname || v.typename || '')
  };
}

function mixinKey(imgUrl, subUrl) {
  const a = String(imgUrl || '').split('/').pop().split('.')[0];
  const b = String(subUrl || '').split('/').pop().split('.')[0];
  const raw = a + b;
  return MIXIN.map((i) => raw.charAt(i)).join('').slice(0, 32);
}

/** 生成带 w_rid 的查询串。供 _signed 与离线测试使用。 */
function wbiQuery(params, key, now) {
  const p = Object.assign({}, params, { wts: Math.floor((now == null ? Date.now() : now) / 1000) });
  const q = Object.keys(p).sort().map((k) => {
    const v = String(p[k] == null ? '' : p[k]).replace(/[!'()*]/g, '');
    return encodeURIComponent(k) + '=' + encodeURIComponent(v);
  }).join('&');
  return q + '&w_rid=' + md5(q + key);
}

/** 从扫码成功后返回的 URL 查询串里取 Cookie。 */
function cookiesFromUrl(url) {
  const out = {};
  const q = String(url || '').split('?')[1] || '';
  q.split('&').forEach((pair) => {
    const i = pair.indexOf('=');
    if (i > 0) {
      const k = decodeURIComponent(pair.slice(0, i));
      if (k && k !== 'gourl' && k !== 'first_domain' && k !== 'Expires') out[k] = pair.slice(i + 1);
    }
  });
  return out;
}

/** 从 DASH 结果里挑一条可直接交给 ffmpeg 的视频流和一条音频流。优先 AVC，便于车机硬解。 */
function pickDash(d, qn) {
  const dash = d.dash || {};
  const videoList = (dash.video || []).filter((v) => v.baseUrl || v.base_url);
  const audioList = (dash.audio || []).filter((a) => a.baseUrl || a.base_url);
  const avc = videoList.filter((v) => /^avc/i.test(String(v.codecs || '')) || /^avc/i.test(String(v.codecid || '')));
  const pool = avc.length ? avc : videoList;
  pool.sort((a, b) => (Number(b.id) - Number(a.id)) || (Number(a.bandwidth || 0) - Number(b.bandwidth || 0)));
  let video = null;
  for (let i = 0; i < pool.length; i++) {
    if (Number(pool[i].id) <= qn) { video = pool[i]; break; }
  }
  if (!video) video = pool[pool.length - 1] || null;
  audioList.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
  const audio = audioList[0] || null;
  const pack = (x) => x ? {
    id: Number(x.id), codecs: String(x.codecs || ''), width: Number(x.width || 0), height: Number(x.height || 0),
    bandwidth: Number(x.bandwidth || 0), url: x.baseUrl || x.base_url || '',
    backup: (x.backupUrl || x.backup_url || []).slice(0, 3)
  } : null;
  return { video: pack(video), audio: pack(audio), hasDash: !!(video || audio) };
}

class BiliClient {
  constructor(opts) {
    opts = opts || {};
    this.log = opts.log || console;
    this.timeout = opts.timeout || 12000;
    this.dataDir = opts.dataDir || null;
    this.jar = new CookieJar(opts.cookies);
    this.cookieFile = opts.cookieFile || null;
    this.cookieFiles = Array.isArray(opts.cookieFiles) ? opts.cookieFiles.slice() : (this.cookieFile ? [this.cookieFile] : []);
    if (!this.cookieFiles.length && this.cookieFile) this.cookieFiles.push(this.cookieFile);
    this.wbi = null;
  }

  /** 从应用数据目录读取已保存的 Cookie。 */
  load() {
    for (let i = 0; i < this.cookieFiles.length; i++) {
      try {
        const j = JSON.parse(fs.readFileSync(this.cookieFiles[i], 'utf8'));
        if (j && j.cookies) { this.jar = new CookieJar(j.cookies); return this; }
      } catch (e) { /* 尝试下一个位置。 */ }
    }
    return this;
  }

  save() {
    if (!this.cookieFiles.length) return;
    const data = JSON.stringify({ savedAt: Date.now(), cookies: this.jar.map });
    for (let i = 0; i < this.cookieFiles.length; i++) {
      try {
        const f = this.cookieFiles[i], tmp = f + '.tmp';
        fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch (e) { /* 忽略不支持 chmod 的文件系统。 */ }
        fs.renameSync(tmp, f);
      } catch (e) {
        if (this.log && this.log.warn) this.log.warn('bilibili: save cookies to ' + this.cookieFiles[i] + ': ' + (e && e.message));
      }
    }
  }

  logout() {
    this.jar.clearSession();
    this.wbi = null;
    this.save();
  }

  _call(host, path, params, o) {
    o = o || {};
    let qs = '';
    if (typeof params === 'string') qs = params;
    else if (params) {
      qs = Object.keys(params).filter((k) => params[k] !== undefined && params[k] !== null).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
    }
    const full = path + (qs ? '?' + qs : '');
    const headers = {
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Encoding': 'gzip, deflate',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': o.referer || 'https://www.bilibili.com/',
      'Origin': o.origin || 'https://www.bilibili.com'
    };
    const cookie = this.jar.header();
    if (cookie) headers.Cookie = cookie;
    return rawRequest(host, full, headers, this.timeout, uplink.lookupFor(this.dataDir)).then((res) => {
      if (res.headers && res.headers['set-cookie']) {
        const sc = res.headers['set-cookie'];
        this.jar.setFromHeaders(Array.isArray(sc) ? sc : [sc]);
      }
      let j;
      try { j = JSON.parse(res.body); } catch (e) {
        throw biliError('parse', '接口返回异常（HTTP ' + res.status + '）', { status: res.status });
      }
      if (typeof j.code !== 'number') throw biliError('parse', '接口返回格式异常', { status: res.status });
      const allow = o.allow || [];
      if (j.code !== 0 && allow.indexOf(j.code) < 0) {
        let msg = j.message || ('接口错误 ' + j.code);
        if (j.code === -412 || j.code === -352) msg = 'B 站接口触发风控，请稍后再试';
        if (j.code === -101) msg = '需要登录后使用';
        throw biliError('bili', msg, { code: j.code, status: res.status });
      }
      return j;
    });
  }

  /** 首次请求前拿到 buvid3 / buvid4，否则搜索等接口容易返回 -412。 */
  async _session() {
    if (this.jar.map.buvid3) return;
    const j = await this._call(API_HOST, '/x/frontend/finger/spi', null, {});
    const d = j.data || {};
    if (d.b_3) this.jar.set('buvid3', d.b_3);
    if (d.b_4) this.jar.set('buvid4', encodeURIComponent(d.b_4));
    this.jar.set('b_nut', String(Math.floor(Date.now() / 1000)));
  }

  async _wbi() {
    if (this.wbi && this.wbi.exp > Date.now()) return this.wbi;
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/nav', null, { allow: [-101] });
    const img = j.data && j.data.wbi_img;
    if (!img || !img.img_url || !img.sub_url) throw biliError('bili', '无法获取 WBI 密钥');
    this.wbi = { key: mixinKey(img.img_url, img.sub_url), exp: Date.now() + 6 * 3600 * 1000 };
    return this.wbi;
  }

  async _signed(path, params, o) {
    const w = await this._wbi();
    return this._call(API_HOST, path, wbiQuery(params, w.key), o);
  }

  /** 热门视频，pn 从 1 开始，每页 20 条。 */
  async popular(pn) {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/popular', { pn: pn || 1, ps: 20 });
    return ((j.data && j.data.list) || []).map(normVideo).filter((v) => v.bvid);
  }

  /** 全区排行榜，一次返回约 100 条。 */
  async ranking() {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/ranking/v2', { rid: 0, type: 'all' });
    return ((j.data && j.data.list) || []).map(normVideo).filter((v) => v.bvid);
  }

  /** 后续推荐（详情页右侧）。接口返回 data 数组，排除当前视频。 */
  async related(bvid) {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/archive/related', { bvid: bvid });
    return (j.data || []).map(normVideo).filter((v) => v.bvid && v.bvid !== bvid);
  }

  /** 视频弹幕 XML（list.so 的 deflate 是 raw DEFLATE，rawRequest 已兼容）。返回按出现时间排序的条目。 */
  async danmaku(cid) {
    if (!cid) return [];
    const headers = {
      'User-Agent': UA, 'Accept': '*/*', 'Accept-Encoding': 'deflate', 'Accept-Language': 'zh-CN,zh;q=0.9',
      'Referer': 'https://www.bilibili.com/'
    };
    const cookie = this.jar.header();
    if (cookie) headers.Cookie = cookie;
    const res = await rawRequest(API_HOST, '/x/v1/dm/list.so?oid=' + encodeURIComponent(cid), headers, this.timeout, uplink.lookupFor(this.dataDir));
    const xml = res.body;
    if (xml.indexOf('<d ') < 0 && xml.indexOf('<i>') < 0) throw biliError('parse', '弹幕接口返回异常');
    const out = [];
    const re = /<d p="([^"]*)">([\s\S]*?)<\/d>/g;
    let m;
    while ((m = re.exec(xml))) {
      const p = String(m[1]).split(',');
      const time = Number(p[0]);
      const mode = Number(p[1]) || 1;
      const size = Number(p[2]) || 25;
      const color = Number(p[3]) || 16777215;
      let text = String(m[2] || '').replace(/<[^>]*>/g, '');
      text = decodeEntities(text).replace(/\s+/g, ' ').trim();
      if (!text || !isFinite(time) || time < 0 || mode < 1 || mode > 3) continue;
      out.push({ time: Math.round(time * 100) / 100, mode: mode, size: size, color: color, text: text });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /** B 站搜索框里的热搜词。 */
  async hotSearch(limit) {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/search/square', { limit: limit || 10 });
    const list = (j.data && j.data.trending && j.data.trending.list) || [];
    return list.map((x) => ({ keyword: String(x.keyword || ''), show: String(x.show_name || x.keyword || '') })).filter((x) => x.keyword);
  }

  /** 搜索视频，需要 WBI 签名。 */
  async search(keyword, page) {
    await this._session();
    const j = await this._signed('/x/web-interface/search/type', {
      search_type: 'video', keyword: keyword, page: page || 1, page_size: 20, order: 'totalrank'
    }, { referer: 'https://search.bilibili.com/' });
    return ((j.data && j.data.result) || []).map(normVideo).filter((v) => v.bvid);
  }

  /** 搜索页默认提示词（BLBL 同款 `/wbi/search/default`）。 */
  async searchDefault() {
    await this._session();
    const j = await this._signed('/x/web-interface/wbi/search/default', {}, { referer: 'https://search.bilibili.com/' });
    return String(j.data && j.data.show_name || '').trim();
  }

  /** 输入联想（BLBL 同款 s.search.bilibili.com/main/suggest，建议由调用方做 200ms 防抖）。 */
  async suggest(term) {
    const t = String(term == null ? '' : term).trim();
    if (!t) return [];
    const j = await this._call('s.search.bilibili.com', '/main/suggest', {
      term: t.toLowerCase(), main_ver: 'v1', func: 'suggest', suggest_type: 'accurate', sub_type: 'tag'
    }, { referer: 'https://search.bilibili.com/' });
    const tags = (j.result && j.result.tag) || [];
    const out = [];
    tags.forEach((x) => {
      const v = String(x && x.value || '').trim();
      if (v && out.indexOf(v) < 0) out.push(v);
    });
    return out.slice(0, 10);
  }

  /** 视频详情，补全简介、cid、分P 等信息。 */
  async view(bvid) {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/view', { bvid: bvid });
    const d = j.data || {};
    if (!d.bvid) throw biliError('bili', '视频不存在或已失效');
    const v = normVideo(d);
    v.aid = Number(d.aid || 0);
    v.cid = Number(d.cid || 0);
    v.desc = String(d.desc || '');
    v.tname = String(d.tname || '');
    v.pages = (d.pages || []).map((p) => ({ cid: Number(p.cid || 0), page: Number(p.page || 0), part: String(p.part || ''), duration: Number(p.duration || 0) }));
    return v;
  }

  /**
   * 播放地址。未登录最多拿到 480P（id 32 / 16）；登录后通常可拿到 720P（64）。
   * fnval=4048 请求 DASH，返回的视频流和音频流是分开的，需要原生播放器分别解码。
   */
  async playurl(bvid, cid, qn) {
    await this._session();
    const want = qn || 64;
    const j = await this._signed('/x/player/playurl', {
      bvid: bvid, cid: cid, qn: want, fnval: 4048, fnver: 0, fourk: 1
    }, { referer: 'https://www.bilibili.com/video/' + bvid });
    const d = j.data || {};
    const streams = pickDash(d, want);
    const durl = (d.durl || []).map((x) => ({ url: x.url || '', backup: x.backup_url || [], size: Number(x.size || 0) }));
    return {
      quality: Number(d.quality || 0),
      qualityLabel: QUALITY[Number(d.quality)] || ('清晰度 ' + d.quality),
      accept: d.accept_description || [],
      video: streams.video,
      audio: streams.audio,
      durl: durl,
      timelength: Number(d.timelength || 0),
      isDash: streams.hasDash
    };
  }

  /** 登录状态。未登录时接口返回 code -101，但仍带 WBI 密钥。 */
  async nav() {
    await this._session();
    const j = await this._call(API_HOST, '/x/web-interface/nav', null, { allow: [-101] });
    const d = j.data || {};
    return {
      isLogin: j.code === 0 && !!d.isLogin,
      uname: String(d.uname || ''),
      mid: Number(d.mid || 0),
      face: httpsUrl(d.face || ''),
      vip: d.vip_label && d.vip_label.text ? String(d.vip_label.text) : (Number(d.vipStatus || 0) === 1 ? '大会员' : '')
    };
  }

  /** 生成登录二维码。返回的 url 交给 kit/qr 编码成二维码，key 用于轮询。 */
  async qrGenerate() {
    await this._session();
    const j = await this._call(PASSPORT_HOST, '/x/passport-login/web/qrcode/generate', null, {
      referer: 'https://passport.bilibili.com/login', origin: 'https://passport.bilibili.com'
    });
    const d = j.data || {};
    if (!d.url || !d.qrcode_key) throw biliError('bili', '无法生成登录二维码');
    return { url: String(d.url), key: String(d.qrcode_key) };
  }

  /**
   * 轮询扫码状态。返回 state: wait（未扫）/ scan（已扫码待确认）/ ok（成功并已写入 Cookie）/
   * expired（二维码过期）/ error。
   */
  async qrPoll(key) {
    const j = await this._call(PASSPORT_HOST, '/x/passport-login/web/qrcode/poll', { qrcode_key: key, source: 'main-fe-header' }, {
      referer: 'https://passport.bilibili.com/login', origin: 'https://passport.bilibili.com'
    });
    const d = j.data || {};
    if (Number(d.code) === 0) {
      const cookies = cookiesFromUrl(d.url);
      if (cookies.SESSDATA) {
        Object.keys(cookies).forEach((k) => { this.jar.set(k, cookies[k]); });
        this.wbi = null;
        this.save();
        return { state: 'ok' };
      }
      return { state: 'error', message: '登录成功但未收到会话 Cookie' };
    }
    if (Number(d.code) === 86101) return { state: 'wait' };
    if (Number(d.code) === 86090) return { state: 'scan' };
    if (Number(d.code) === 86038) return { state: 'expired' };
    return { state: 'error', message: String(d.message || ('扫码状态 ' + d.code)) };
  }
}

module.exports = {
  BiliClient: BiliClient,
  CookieJar: CookieJar,
  UA: UA,
  // 以下供离线测试使用。
  _internal: { cleanTitle: cleanTitle, parseDuration: parseDuration, normVideo: normVideo, mixinKey: mixinKey, wbiQuery: wbiQuery, pickDash: pickDash, cookiesFromUrl: cookiesFromUrl }
};
