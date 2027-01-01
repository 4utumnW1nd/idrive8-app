'use strict';
/**
 * 应用内的本地媒体 HTTP 代理（仅监听 127.0.0.1）。
 *
 * 为什么不用 HTTP CONNECT / -http_proxy：随包的 FFmpeg 7.1.5 构建启用的协议是
 * file,pipe,tcp,tls,http,https,crypto，没有 httpproxy；而 FFmpeg 的 TLS 协议在走代理时
 * 会打开 "httpproxy" 协议，于是直接报 "Protocol not found"。
 * 所以由 App 自己用 Node 的 https（带 mgu-uplink 租约 DNS）读取上游流，再以普通 HTTP 提供给 ffmpeg：
 *   http://127.0.0.1:<port>/media/<token>
 *
 * token 映射到一组上游 URL（主地址 + 备用地址），按顺序重试：PCDN 节点可能返回 403/404、
 * 端口不可达或超时，此时自动改用 B 站给的备用镜像；Range 请求原样转发，支持 ffmpeg 跳转。
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');
const uplink = require('./uplink');

const PASS_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control'];
const UPSTREAM_IDLE_MS = 20000;

/**
 * routes: { video: { urls: [...], headers: { Referer, 'User-Agent' } }, audio: {...} }
 * 返回 { port, url(id) -> 本机 http 地址, close() }
 */
function start(dataDir, log, routes) {
  return new Promise((resolve, reject) => {
    const tokens = {};
    Object.keys(routes || {}).forEach((id) => {
      const r = routes[id];
      if (r && Array.isArray(r.urls) && r.urls.length) tokens[id] = r;
    });
    const sockets = new Set();
    let port = 0;
    const urlFor = (id) => (tokens[id] ? 'http://127.0.0.1:' + port + '/media/' + id : '');

    const server = http.createServer((req, res) => {
      const m = /^\/media\/([A-Za-z0-9_-]+)(?:\?.*)?$/.exec(req.url || '');
      const route = m && tokens[m[1]];
      if (!route || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return;
      }
      const range = req.headers.range ? String(req.headers.range) : '';
      let aborted = false, finished = false, current = null, trial = 0, started = false;

      res.on('finish', () => { finished = true; });
      req.on('aborted', () => { aborted = true; if (current) current.destroy(); });
      res.on('close', () => { if (!finished) { aborted = true; if (current) current.destroy(); } });

      function failAll(err) {
        if (aborted) return;
        if (!started) {
          res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('upstream failed: ' + (err && err.message || 'error'));
        } else {
          try { res.destroy(); } catch (e) { /* ignore */ }
        }
        if (log && log.warn) log.warn('bilibili: media proxy ' + m[1] + ': ' + (err && err.message || 'failed'));
      }

      function next(err) {
        if (aborted) return;
        if (trial >= route.urls.length) { failAll(err); return; }
        open(route.urls[trial++], 4, err);
      }

      function open(target, redirectsLeft, lastErr) {
        if (aborted) return;
        let u;
        try { u = new URL(target); } catch (e) { next(e); return; }
        const isHttps = u.protocol === 'https:';
        if (!isHttps && u.protocol !== 'http:') { next(new Error('unsupported protocol ' + u.protocol)); return; }
        const headers = {};
        const extra = route.headers || {};
        Object.keys(extra).forEach((k) => { if (extra[k]) headers[k] = extra[k]; });
        headers['Accept'] = '*/*';
        if (range) headers['Range'] = range;
        const options = {
          hostname: u.hostname,
          port: Number(u.port) || (isHttps ? 443 : 80),
          path: (u.pathname || '/') + (u.search || ''),
          method: req.method,
          headers: headers
        };
        if (isHttps) {
          const lookup = uplink.lookupFor(dataDir);
          if (lookup) options.lookup = lookup;           // 系统 resolver 到不了公网：用 mgu-uplink 租约 DNS。
        }
        const up = (isHttps ? https : http).request(options, (ures) => {
          const status = ures.statusCode || 0;
          const loc = ures.headers.location;
          if (status >= 300 && status < 400 && loc && redirectsLeft > 0) {
            ures.resume();
            let nl;
            try { nl = new URL(loc, u).toString(); } catch (e) { nl = loc; }
            open(nl, redirectsLeft - 1, lastErr);
            return;
          }
          if (status >= 400 && status !== 416) {
            ures.resume();
            next(new Error('HTTP ' + status + ' from ' + u.hostname));
            return;
          }
          started = true;
          const out = {};
          PASS_HEADERS.forEach((k) => { if (ures.headers[k] !== undefined) out[k] = ures.headers[k]; });
          try { res.writeHead(status, out); } catch (e) { ures.resume(); failAll(e); return; }
          if (req.method === 'HEAD') { ures.resume(); res.end(); return; }
          ures.on('error', (e) => { try { res.destroy(); } catch (e2) { /* ignore */ } failAll(e); });
          ures.pipe(res);
        });
        current = up;
        up.setTimeout(UPSTREAM_IDLE_MS, () => { try { up.destroy(new Error('upstream timeout')); } catch (e) { /* ignore */ } });
        up.on('error', (e) => {
          if (aborted) return;
          if (!started) next(e);
          else { try { res.destroy(); } catch (e2) { /* ignore */ } failAll(e); }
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

module.exports = { start: start };
