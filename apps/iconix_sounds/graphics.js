'use strict';
const RAD2DEG = 180 / Math.PI;
function kitGfx(c) {
  const locale = require('./kit/i18n');
  function t(value) {
    if (locale.getLanguage() !== 'zh-CN') return String(value);
    const text = String(value);
    if (/[\u4e00-\u9fff]/.test(text)) return text;
    return locale.t(text).replace(/\baus\b/g, '关闭').replace(/\bApp /g, '应用 ').replace('车机音量 ', '车机 ').replace(/(\d),(\d) dB/g, '$1.$2 dB');
  }
  return {
    rect: (x, y, w, h, col) => c.fillRect(x, y, w, h, col),
    rrect: (x, y, w, h, r, col) => c.roundRect(x, y, w, h, r, col),
    translate: t,
    width: (s, size) => c.textWidth(s, size, { font: 'light', literal: true }),
    text: (s, x, y, size, col, align, weight) => c.text(t(s), x, y, size, col, { align: align || 'left', font: weight === 'light' ? 'light' : (weight ? 'bold' : 'label'), literal: true }),
    line: (xa, ya, xb, yb, w, col) => c.line(xa, ya, xb, yb, w, col),
    arc: (cx, cy, r, th, a0, a1, col) => {
      // ui.js: Radiant ab 3 Uhr -> Kit: Grad ab 12 Uhr; über 360° hinaus in zwei Stücke teilen
      let d0 = a0 * RAD2DEG + 90, d1 = a1 * RAD2DEG + 90;
      while (d0 >= 360) { d0 -= 360; d1 -= 360; }
      if (d1 <= 360) c.arc(cx, cy, r - th, r, d0, d1, col);
      else { c.arc(cx, cy, r - th, r, d0, 360, col); c.arc(cx, cy, r - th, r, 0, d1 - 360, col); }
    }
  };
}
module.exports = kitGfx;
