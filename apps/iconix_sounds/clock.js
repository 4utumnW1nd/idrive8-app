'use strict';
/* 用单调时钟计时，避免 GPS 或网络同步系统时间导致数据过期或超时判断错乱。单位为毫秒；起点任意但不取 0，0 用于表示尚未发生。 */
const BASE = 1e9;
module.exports = {
  now() { const t = process.hrtime(); return BASE + t[0] * 1000 + Math.floor(t[1] / 1e6); }
};
