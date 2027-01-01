'use strict';
/**
 * MGU Store 的 mgu-uplink 不修改系统 DNS：被放行的应用需要自己用租约里的 dns 服务器解析域名。
 * mgu-uplink 为每个被放行的应用写 <dataDir>/uplink.json，另有对所有人可读的 /run/mgu-uplink/lease.json。
 * 这里提供 dns.lookup 风格的解析函数，供 BiliClient 的 https 请求和 CDN CONNECT 代理使用。
 */
const fs = require('fs');
const path = require('path');
const dns = require('dns');

function readLease(dataDir) {
  const files = [];
  if (dataDir) files.push(path.join(dataDir, 'uplink.json'));
  files.push('/run/mgu-uplink/lease.json');
  for (let i = 0; i < files.length; i++) {
    try {
      const j = JSON.parse(fs.readFileSync(files[i], 'utf8'));
      if (j && Array.isArray(j.dns) && j.dns.length) return j;
    } catch (e) { /* 文件不存在或网络未连通。 */ }
  }
  return null;
}

/** 返回一个 (hostname, options, cb) 风格的解析函数；没有租约时返回 undefined，使用系统默认解析。 */
function lookupFor(dataDir) {
  const lease = readLease(dataDir);
  if (!lease) return undefined;
  let resolver;
  try {
    resolver = new dns.Resolver();
    resolver.setServers(lease.dns);
  } catch (e) { return undefined; }
  return function lookup(hostname, options, cb) {
    if (typeof options === 'function') { cb = options; options = {}; }
    resolver.resolve4(hostname, (err, addrs) => {
      if (!err && addrs && addrs.length) {
        // B 站域名常返回多个 A 记录；固定取第一个时，个别不可达节点会让整个请求直接 EHOSTUNREACH。
        // 随机分散到全部地址，配合 bili.js 对网络错误的短暂重试。
        cb(null, addrs[Math.floor(Math.random() * addrs.length)], 4);
        return;
      }
      resolver.resolve6(hostname, (err6, addrs6) => {
        if (!err6 && addrs6 && addrs6.length) { cb(null, addrs6[0], 6); return; }
        cb(err || err6 || new Error('no address for ' + hostname));
      });
    });
  };
}

module.exports = { readLease: readLease, lookupFor: lookupFor };
