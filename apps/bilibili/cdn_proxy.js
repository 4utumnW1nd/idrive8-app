'use strict';
/**
 * 应用内的本地 HTTPS CONNECT 代理，只监听 127.0.0.1 的随机端口。
 *
 * 车机自己的 resolver 不能解析公网域名，而 mgu-uplink 按 uid 放行并给出 DNS 服务器。
 * 应用进程用 uplink.js 的租约 DNS 解析域名，替同机上的 ffmpeg 连接 B 站 CDN：
 * 只允许 CONNECT 到 443 端口的 B 站 CDN 域名（bilivideo / hdslb / akamaized 等），TLS 由 ffmpeg 与 CDN 端到端完成，
 * 代理不接触内容。播放停止时由主进程关闭。
 */
const http = require('http');
const net = require('net');
const uplink = require('./uplink');

const ALLOW_HOST = /(^|\.)(bilivideo\.com|bilivideo\.cn|hdslb\.com|biliapi\.net|biliapi\.com|bilibili\.com|akamaized\.net|szbdyd\.com)$/i;

/**
 * allow：本次 playurl 返回的 URL 主机+端口列表（如 'cbf929o.edge.mountaintoys.cn:4483'），
 * 用于放行 B 站 PCDN 使用的非 443 端口和第三方域名；固定的 B 站域名则允许任意端口。
 */
function start(dataDir, log, allow) {
  const allowed = new Set((allow || []).map((s) => String(s).toLowerCase()));
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      res.writeHead(405, { 'Connection': 'close' }); res.end();
    });
    server.on('connect', (req, clientSock, head) => {
      sockets.add(clientSock);
      clientSock.on('close', () => sockets.delete(clientSock));
      const target = String(req.url || '');
      const i = target.lastIndexOf(':');
      const host = i > 0 ? target.slice(0, i) : target;
      const port = Number(i > 0 ? target.slice(i + 1) : 443) || 443;
      const key = (host + ':' + port).toLowerCase();
      if (!ALLOW_HOST.test(host) && !allowed.has(key)) {
        if (log && log.warn) log.warn('bilibili: CDN proxy denied CONNECT ' + key);
        try { clientSock.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) { /* ignore */ }
        clientSock.destroy();
        return;
      }
      let up;
      const lookup = uplink.lookupFor(dataDir);
      try { up = net.connect({ host: host, port: port, lookup: lookup }); }
      catch (e) { clientSock.destroy(); return; }
      sockets.add(up);
      up.on('close', () => sockets.delete(up));
      let established = false;
      up.on('connect', () => {
        established = true;
        try { clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) { up.destroy(); return; }
        if (head && head.length) up.write(head);
        up.pipe(clientSock);
        clientSock.pipe(up);
      });
      up.on('error', (e) => {
        if (log && log.warn) log.warn('bilibili: CDN proxy ' + host + ': ' + (e && e.message));
        if (!established) { try { clientSock.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); } catch (e2) { /* ignore */ } }
        clientSock.destroy();
      });
      clientSock.on('error', () => up.destroy());
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port: port, url: 'http://127.0.0.1:' + port,
        close: () => new Promise((done) => {
          sockets.forEach((s) => { try { s.destroy(); } catch (e) { /* ignore */ } });
          sockets.clear();
          try { server.close(() => done()); } catch (e) { done(); }
        })
      });
    });
  });
}

module.exports = { start: start, ALLOW_HOST: ALLOW_HOST };
