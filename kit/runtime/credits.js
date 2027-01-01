'use strict';
// 角落的译者署名只显示在含署名的翻译包。文本在 locale.json 中，由 build.py 从 kit/localization/credit.<语言>.json 写入。
const locale = require('./locale.json');
const CREDIT = typeof locale.credit === 'string' ? locale.credit : '';
function drawCredit(canvas, x, baseline) {
    if (!CREDIT) return;
    canvas.text(CREDIT, x, baseline, 12, '#ffffff40', { align: 'right', font: 'label' });
}
module.exports = { CREDIT, drawCredit };
