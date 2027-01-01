'use strict';
/**
 * 应用内的本地媒体 HTTP 代理（仅监听 127.0.0.1）。
 *
 * 为什么不用 HTTP CONNECT / -http_proxy：随包的 FFmpeg 7.1.5 构建启用的协议是
 * file,pipe,tcp,tls,http,https,crypto，没有 httpproxy；而 FFmpeg 的 TLS 协议在走代理时
 * 会打开 "httpproxy" 协议，于是直接报 "Protocol not found"。
 * 所以由 App 自己用 Node https（带 mgu-uplink 租约 DNS）读取上游流，再以普通 HTTP 提供给 ffmpeg：
 *   http://127.0.0.1:<port>/media/<token>
 *
 * 0.3.1 起的稳定性改动：
 *  - 上游地址优先使用 B 站给的 443 稳定镜像（upos-*），PCDN/edge 主机排在后面；
 *  - 连接/响应头超时与“读完了但上游停顿”分开计时；播放端暂停、跳转或磁盘慢造成
 *    回压时暂停上游并冻结停顿计时，绝不再因为 20 秒没有新的 socket 事件就杀掉还在正常
 *    排队的数据（0.2.x/0.3.0 的可疑行为，会表现为声音几秒后消失、视频提前结束）；
 *  - 上游中途断开或长时间不送数据时，从已转发的字节数续传（Range: bytes=N-），
 *    自动换下一个备用地址，把两段流无缝拼接给 ffmpeg；
 *  - 所有尝试都失败且已经发送了部分数据时，直接断开本地连接（让 ffmpeg 报错并由界面提示），
 *    而不是以干净 EOF 结束而被误判为“播放结束”。
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const uplink = require('./uplink');

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control'];
const CONNECT_TIMEOUT_MS = 8000;      // 建连 + 等响应头；已开始播放后不适用
const STALL_MS = 8000;                // 播放端正在读时，上游多久没有新字节就换备用地址
const MAX_REDIRECTS = 4;

function parseRange(h) {
  if (!h) return null;
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(h).trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] === '' ? null : Number(m[2]);
  if (!isFinite(start) || (end !== null && (!isFinite(end) || end < start))) return null;
  return { start: start, end: end };
}

function parseContentRange(h) {
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(h || '').trim());
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

/** 尽量把稳定 CDN 镜像排在前面；同一档内保持 B 站给出的原顺序。 */
function urlScore(u) {
  try {
    const x = new URL(u);
    const host = x.hostname.toLowerCase();
    const port = x.port ? Number(x.port) : (x.protocol === 'https:' ? 443 : 80);
    let s = 0;
    if (x.protocol === 'https:') s += 3;
    if (port === 443 || port === 80) s += 3; else s -= 4;
    if (/^upos-|\.upos-|mirror|akamaized|\.hdslb\.com$/.test(host)) s += 3;
    if (/\.bilivideo\.(com|cn)$/.test(host)) s += 1;
    if (/(^|[.-])(mcdn|pcdn|edge|mountaintoys|szbdyd)([.-]|$)/.test(host)) s -= 5;
    if (/^b-[a-z0-9]+\./.test(host)) s -= 2;          // 常见的 PCDN 节点名
    return s;
  } catch (e) { return -99; }
}

function orderUrls(urls) {
  const seen = {}, arr = [];
  (urls || []).forEach((u, i) => {
    const s = String(u || '');
    if (!s || seen[s]) return;
    seen[s] = 1;
    arr.push({ u: s, i: i, s: urlScore(s) });
  });
  arr.sort((a, b) => b.s - a.s || a.i - b.i);
  return arr.map((x) => x.u);
}

/**
 * routes: { video: { urls: [...], headers: { Referer, 'User-Agent' }, connectMs, stallMs }, audio: {...} }
 * 返回 { port, url(id) -> 本机 http 地址, close() }
 */
function start(dataDir, log, routes) {
  return new Promise((resolve, reject) => {
    const tokens = {};
    Object.keys(routes || {}).forEach((id) => {
      const r = routes[id];
      if (r && Array.isArray(r.urls) && r.urls.length) {
        tokens[id] = {
          urls: orderUrls(r.urls), headers: r.headers || {},
          connectMs: Number(r.connectMs) || CONNECT_TIMEOUT_MS,
          stallMs: Number(r.stallMs) || STALL_MS
        };
      }
    });
    const sockets = new Set();
    let port = 0;
    const urlFor = (id) => (tokens[id] ? 'http://127.0.0.1:' + port + '/media/' + id : '');
    const note = (msg) => { try { if (log && log.info) log.info('bilibili: media proxy ' + msg); } catch (e) { /* ignore */ } };

    const server = http.createServer((req, res) => {
      const m = /^\/media\/([A-Za-z0-9_-]+)(?:\?.*)?$/.exec(req.url || '');
      const route = m && tokens[m[1]];
      const id = m ? m[1] : '?';
      if (!route || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return;
      }
      const isHead = req.method === 'HEAD';
      let started = false, finished = false, aborted = false, failedLogged = false;
      let trial = 0, bytesSent = 0, expected = null, localStart = 0, localEnd = null;
      let backpressured = false, watch = null, active = null, skip = 0;
      let responseStatus = 0;

      function clearWatch() { if (watch) { clearTimeout(watch); watch = null; } }
      function failLogged() {
        if (failedLogged || !log || !log.warn) return;
        failedLogged = true;
      }
      function failAll(err) {
        if (finished) return;
        finished = true; clearWatch(); killActive();
        const msg = (err && err.message) || 'failed';
        if (!started) {
          try { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('upstream failed: ' + msg); } catch (e) { /* ignore */ }
        } else {
          // 已发出的流不能以 EOF 收尾：那会让 ffmpeg 当成正常结束。断开连接，让解码器报错。
          try { res.destroy(); } catch (e) { /* ignore */ }
        }
        if (!failedLogged && log && log.warn) { failedLogged = true; log.warn('bilibili: media proxy ' + id + ': ' + msg); }
      }
      function finishLocal() {
        if (finished) return;
        finished = true; clearWatch(); killActive();
        try { res.end(); } catch (e) { /* ignore */ }
      }
      function killActive() {
        clearWatch();
        const a = active; active = null;
        if (!a) return;
        if (a.timer) { clearTimeout(a.timer); a.timer = null; }
        try { if (a.ures && !a.ures.destroyed) a.ures.destroy(); } catch (e) { /* ignore */ }
        try { if (a.up && !a.up.destroyed) a.up.destroy(); } catch (e) { /* ignore */ }
      }
      function next(err) {
        if (finished || aborted) return;
        clearWatch(); killActive();
        if (trial >= route.urls.length) { failAll(err); return; }
        const reason = (err && err.message) || '';
        if (trial > 0) note(id + ': retry ' + (trial + 1) + '/' + route.urls.length + (reason ? ' (' + reason + ')' : ''));
        open(route.urls[trial++], MAX_REDIRECTS, err);
      }
      function armWatch() {
        clearWatch();
        if (!started || finished || aborted || backpressured || isHead || !active) return;
        watch = setTimeout(() => {
          watch = null;
          if (finished || aborted || backpressured || !active) return;
          note(id + ': upstream stalled after ' + bytesSent + ' bytes, trying next URL');
          next(new Error('upstream stall'));
        }, route.stallMs);
      }
      res.on('drain', () => {
        if (finished || aborted) return;
        backpressured = false;
        if (active && active.ures && !active.ures.destroyed) { try { active.ures.resume(); } catch (e) { /* ignore */ } }
        armWatch();
      });
      res.on('finish', () => { if (!finished) { finished = true; clearWatch(); killActive(); } });
      res.on('close', () => {
        if (finished) return;
        aborted = true; clearWatch(); killActive();
      });
      req.on('aborted', () => { if (!finished) { aborted = true; clearWatch(); killActive(); } });

      function applyHeaders(u) {
        const h = {};
        const extra = route.headers || {};
        Object.keys(extra).forEach((k) => { if (extra[k]) h[k] = extra[k]; });
        h['Accept'] = '*/*';
        if (!started) {
          if (req.headers.range) h['Range'] = String(req.headers.range);
        } else {
          const from = localStart + bytesSent;
          h['Range'] = 'bytes=' + from + '-' + (localEnd != null ? localEnd : '');
        }
        return h;
      }

      function open(target, redirectsLeft, lastErr) {
        if (finished || aborted) return;
        let u;
        try { u = new URL(target); } catch (e) { next(e); return; }
        const isHttps = u.protocol === 'https:';
        if (!isHttps && u.protocol !== 'http:') { next(new Error('unsupported protocol ' + u.protocol)); return; }
        const headers = applyHeaders(u);
        const options = {
          hostname: u.hostname, port: Number(u.port) || (isHttps ? 443 : 80),
          path: (u.pathname || '/') + (u.search || ''), method: req.method, headers: headers
        };
        if (isHttps) {
          const lookup = uplink.lookupFor(dataDir);
          if (lookup) options.lookup = lookup;
        }
        const mod = isHttps ? https : http;
        const a = { up: null, ures: null, timer: null };
        active = a;
        let gotHeaders = false;
        const up = mod.request(options, (ures) => {
          if (active !== a) { ures.resume(); return; }
          gotHeaders = true;
          if (a.timer) { clearTimeout(a.timer); a.timer = null; }
          a.ures = ures;
          const status = ures.statusCode || 0;
          const loc = ures.headers.location;
          if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
            ures.resume();
            let nl;
            try { nl = new URL(loc, u).toString(); } catch (e) { nl = loc; }
            killActive();
            open(nl, redirectsLeft - 1, lastErr);
            return;
          }
          if (status !== 200 && status !== 206) {
            ures.resume();
            const err = new Error('HTTP ' + status + ' from ' + u.hostname + (status === 416 ? ' (range)' : ''));
            killActive();
            next(err);
            return;
          }
          if (!started) {
            localStart = 0; localEnd = null; expected = null;
            if (status === 206) {
              const cr = parseContentRange(ures.headers['content-range']);
              if (!cr) { ures.resume(); killActive(); next(new Error('bad Content-Range')); return; }
              localStart = cr.start; localEnd = cr.end; expected = cr.end - cr.start + 1;
            } else {
              const len = Number(ures.headers['content-length']);
              if (isFinite(len) && len >= 0) expected = len;
            }
            const out = {};
            PASS_HEADERS.forEach((k) => { if (ures.headers[k] !== undefined) out[k] = ures.headers[k]; });
            responseStatus = status;
            try { res.writeHead(status, out); } catch (e) { ures.resume(); failAll(e); return; }
            started = true;
            if (isHead) { ures.resume(); finishLocal(); return; }
          } else {
            // 续传：206 必须从 localStart + bytesSent 开始；200 则先丢弃前面的字节。
            if (status === 206) {
              const cr = parseContentRange(ures.headers['content-range']);
              const want = localStart + bytesSent;
              if (!cr || cr.start !== want) {
                ures.resume();
                killActive();
                next(new Error('Content-Range starts at ' + (cr ? cr.start : '?') + ', expected ' + want));
                return;
              }
              if (localEnd == null) localEnd = cr.end;
            } else {
              skip = localStart + bytesSent;
            }
          }
          ures.on('data', (chunk) => {
            if (active !== a || finished || aborted) return;
            armWatch();
            if (skip > 0) {
              if (chunk.length <= skip) { skip -= chunk.length; return; }
              chunk = chunk.slice(skip); skip = 0;
            }
            if (!chunk.length) return;
            let complete = false;
            if (expected != null && bytesSent + chunk.length >= expected) {
              chunk = chunk.slice(0, Math.max(0, expected - bytesSent));
              complete = true;
            }
            bytesSent += chunk.length;
            let ok;
            try { ok = res.write(chunk); } catch (e) { killActive(); failAll(e); return; }
            if (!ok) { backpressured = true; clearWatch(); try { ures.pause(); } catch (e) { /* ignore */ } }
            if (complete) finishLocal();
          });
          ures.on('end', () => {
            if (active !== a || finished || aborted) return;
            clearWatch();
            if (expected != null && bytesSent < expected) {
              killActive();
              next(new Error('upstream ended early (' + bytesSent + '/' + expected + ')'));
            } else finishLocal();
          });
          ures.on('aborted', () => {
            if (active !== a) return;
            killActive(); next(new Error('upstream aborted'));
          });
          ures.on('error', (e) => {
            if (active !== a) return;
            killActive(); next(e);
          });
          ures.on('close', () => {
            if (active !== a || finished || aborted) return;
            if (!ures.complete) { killActive(); next(new Error('upstream closed early')); }
          });
          armWatch();
        });
        a.up = up;
        a.timer = setTimeout(() => {
          if (active !== a || gotHeaders) return;
          killActive(); next(new Error('upstream timeout'));
        }, route.connectMs);
        up.on('error', (e) => {
          if (active !== a) return;
          killActive();
          if (!gotHeaders) next(e);
          else next(new Error((e && e.message) || 'upstream error'));
        });
        up.end();
      }

      next(null);
    });
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve({
        port: port,
        url: urlFor,
        close: () => new Promise((done) => {
          sockets.forEach((s) => { try { s.destroy(); } catch (e) { /* ignore */ } });
          sockets.clear();
          try { server.close(() => done()); } catch (e) { done(); }
        })
      });
    });
  });
}

module.exports = { start: start, orderUrls: orderUrls, _internal: { parseRange: parseRange, parseContentRange: parseContentRange, urlScore: urlScore } };
