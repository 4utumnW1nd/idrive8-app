'use strict';
/**
 * 在设置中用二维码显示最近日志。没有 SSH 的用户可拍照，kit/tools/qrlog_decode.py 可将照片还原成日志。
 * 每页先写 MGULOG2 d<字典> <应用> <版本> <当前页>/<总页数>，换行后是使用 qrlog-dict-<n>.txt 的原始 DEFLATE 数据。首行保留完整时间，后续行用 +秒数 表示相对时间。每页独立压缩，可单独扫描。
 * pages 返回从最新日志切出的 Buffer 数组，logText 缩短日志并遮盖 VIN，qrLogSheet 构造浏览页面。同一选定大小的各页使用相同二维码版本。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const qr = require('./qr');
const { pill, TOP } = require('./sheet');

const SIZES = {
    // 在 1920 × 720 车机上，模块约为 6、5、3 个像素。跳过常用扫码库会误读的版本 23。
    large: { version: 15, label: 'Large' },           // 77 模块，最容易扫描但容量最少。
    medium: { version: 20, label: 'Medium' },         // 97 模块。
    small: { version: 30, label: 'Small' },           // 137 模块，容量最多，拍照需清晰稳定。
};
const ORDER = ['large', 'medium', 'small'];
// 压缩字典由 kit/tools/qrlog_dict.js 生成。已发布字典保持稳定，新字典使用下一个编号。
const DICT = 1;
let dict = null;
function dictionary() {
    if (dict === null) { try { dict = fs.readFileSync(path.join(__dirname, 'qrlog-dict-' + DICT + '.txt')); } catch (e) { dict = false; } }
    return dict || null;
}
// TAIL_BYTES 指定读取文件末尾的字节数。128 kB 曾被 BMW SDK 多行转储占满，m_cluster 1.9.0 因此只保留 17 行。页数仍受 MAX_PAGES 限制。
const MAX_PAGES = 8, LINE_MAX = 300, SDK_MAX = 160, TAIL_BYTES = 512 * 1024;

/** 截取末尾 TAIL_BYTES，保留时分秒，去除堆栈和噪声行。 */
function logText(file) {
    let raw = '';
    try {
        const fd = fs.openSync(file, 'r'), st = fs.fstatSync(fd), n = Math.min(st.size, TAIL_BYTES), buf = Buffer.alloc(n);
        fs.readSync(fd, buf, 0, n, st.size - n);
        fs.closeSync(fd);
        raw = buf.toString('utf8');
        if (n < st.size) raw = raw.slice(raw.indexOf('\n') + 1);          // 跳到首个完整行。
    } catch (e) { return ''; }
    let day = '', last = null;
    const out = [];
    raw.split('\n').forEach((l) => {
        const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)\.\d+Z (\w+) (.*)$/.exec(l);
        if (!m) return;                                    // 堆栈行或 SDK 转储续行。
        if (/^(loop MAIN|display: \d)/.test(m[4])) return; // 过滤帧率记录。截短 BMW SDK 错误转储，忽略警告和信息。
        if (/^SDK_/.test(m[3]) && m[3] !== 'SDK_ERROR') return;
        const msg = m[4].slice(0, m[3] === 'SDK_ERROR' ? SDK_MAX : LINE_MAX);
        if (msg === last) return;                          // 跳过重复行。
        last = msg;
        if (m[1] !== day) { day = m[1]; out.push('-- ' + day + ' (UTC)'); }
        const lvl = m[3] === 'INFO' ? '' : m[3] + ' ';
        out.push(m[2] + ' ' + lvl + msg);
    });
    // VIN 为 17 字符且不含 I、O、Q，读日志无需真实 VIN。
    return out.join('\n').replace(/\b[A-HJ-NPR-Z0-9]{17}\b/g, '<VIN>');
}

/** 使用上一个时间和当前的差值表示相对秒数，遇时间回拨时重新输出完整时间。 */
function relTimes(lines) {
    let last = null;
    return lines.map((l) => {
        const m = /^(\d\d):(\d\d):(\d\d) (.*)$/.exec(l);
        if (!m) return l;
        const t = +m[1] * 3600 + +m[2] * 60 + +m[3], out = last === null || t < last ? l : '+' + (t - last) + ' ' + m[4];
        last = t;
        return out;
    });
}
const pack = (lines) => {
    const d = dictionary(), o = d ? { level: 9, dictionary: d } : { level: 9 };
    return zlib.deflateRawSync(Buffer.from(relTimes(lines).join('\n'), 'utf8'), o);
};
// 无字典文件时用 d0 和普通 DEFLATE，解码器也支持。
const magic = () => 'MGULOG2 d' + (dictionary() ? DICT : 0);

/**
 * 从最新内容开始按压缩后容量切分完整日志行。第一页最新，页内按时间正序，超出 MAX_PAGES 时丢弃最旧数据。返回带标头和 DEFLATE 的 Buffer 数组。
 */
function pages(text, size, head) {
    const cap = qr.capacity(SIZES[size].version, 'L');
    const top = (n, of) => magic() + ' ' + String(head || 'app').replace(/\s+/g, ' ').trim() + ' ' + n + '/' + of + '\n';
    const room = cap - Buffer.byteLength(top(MAX_PAGES, MAX_PAGES));
    const lines = String(text || '').split('\n').filter((l) => l.length);
    // 每页添加首条日志之前的日期行，方便独立读取。
    const days = [];
    lines.forEach((l, i) => { days[i] = /^-- /.test(l) ? null : (i && (/^-- /.test(lines[i - 1]) ? lines[i - 1] : days[i - 1])) || null; });
    const part = (a, b) => (days[a] ? [days[a]] : []).concat(lines.slice(a, b));
    const rev = [];
    let end = lines.length;
    while (end > 0 && rev.length < MAX_PAGES) {
        // 用二分搜索寻找以 end 为末尾且压缩后能放进当前页的最多行数。
        let lo = 1, hi = end;
        if (pack(part(end - 1, end)).length > room) { end--; continue; }   // 跳过单独占一页也超长的行。
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (pack(part(end - mid, end)).length <= room) lo = mid; else hi = mid - 1;
        }
        rev.push(pack(part(end - lo, end)));
        end -= lo;
    }
    if (!rev.length) rev.push(pack(['(the log is empty)']));
    const list = rev;
    return list.map((z, i) => Buffer.concat([Buffer.from(top(i + 1, list.length), 'utf8'), z]));
}

/** 设置中的 QR 日志面板接收日志文件、应用标识、版本和保存尺寸所用的 settings。 */
function qrLogSheet(opts) {
    const o = opts || {};
    const st = { size: 'medium', page: 0, list: null, codes: {} };      // 每次打开时默认使用中等尺寸。
    const load = () => {
        st.list = pages(logText(o.file), st.size, (o.app || 'app') + ' ' + (o.version || ''));
        st.page = Math.min(st.page, st.list.length - 1);
        st.codes = {};
    };
    // 按旋钮焦点顺序存放按钮。旋转切换，按下使用，默认先选下一页。
    const BUTTONS = [
        { id: 'prev', label: () => 'Previous', run: () => { turn(-1); return null; } },
        { id: 'next', label: () => 'Next', run: () => { turn(1); return null; } },
        { id: 'size', label: () => 'Size: ' + SIZES[st.size].label, run: () => { nextSize(); return null; } },
        { id: 'refresh', label: () => 'Refresh', run: () => { load(); return null; } },
        { id: 'back', label: () => 'Back', run: () => 'close' },
    ];
    st.focus = 1;
    const code = (i) => st.codes[i] || (st.codes[i] = qr.encode(st.list[i], { version: SIZES[st.size].version, ecl: 'L' }));
    const setSize = (s) => {
        st.size = s; st.page = 0; load();
    };
    const nextSize = () => setSize(ORDER[(ORDER.indexOf(st.size) + 1) % ORDER.length]);
    const turn = (d) => { st.page = Math.max(0, Math.min(st.list.length - 1, st.page + d)); };
    load();
    return {
        title: 'QR log',
        draw(r, t) {
            r.clear(t.bg);
            const targets = [], bottom = 512 + (r.extra || 0) - 6;
            // 尽量画大二维码，黑字白底并留四个模块的静区。每个模块取整数屏幕像素避免细缝影响识别。
            const q = code(st.page), box = bottom - (TOP + 4), sc = r.textScale || 1, n = q.size + 8;
            const dev = Math.max(1, Math.floor(box * sc / n)), side = dev * n / sc;
            const ox = Math.round((40 + (box - side) / 2) * sc), oy = Math.round((TOP + 4 + (box - side) / 2) * sc);
            const at = (o, k) => (o + k * dev) / sc;       // 含静区的模块边缘 k，单位为页面像素。
            const x0 = 40;
            r.fillRect(at(ox, 0), at(oy, 0), side, side, '#ffffff');
            for (let y = 0; y < q.size; y++) {
                for (let x = 0; x < q.size;) {
                    if (!q.get(x, y)) { x++; continue; }
                    let e = x;
                    while (e < q.size && q.get(e, y)) e++;
                    r.fillRect(at(ox, x + 4), at(oy, y + 4), (e - x) * dev / sc, dev / sc, '#000000');
                    x = e;
                }
            }
            // 右侧的文字和按钮。
            const tx = x0 + box + 50, tw = 1600 - 40 - tx;
            r.text('QR log', tx, TOP + 46, 34, t.text, { font: 'bold' });
            r.text('Page ' + (st.page + 1) + ' of ' + st.list.length, tx, TOP + 92, 26, t.text);
            const help = ['Take a photo of every page and add', 'the photos to your issue on GitHub.', 'The newest lines are on page 1.'];
            // 扫码应用可读首行，剩余压缩数据须由日志解码器解析。
            help.forEach((h, i) => r.text(h, tx, TOP + 138 + i * 32, 22, t.dim));
            // 高亮旋钮当前按钮，移动前默认选中下一页。
            const by = TOP + 250, bw = Math.floor((tw - 16) / 2), sy = by + 68, ky = sy + 68;
            const place = { prev: [tx, by, bw], next: [tx + bw + 16, by, bw], size: [tx, sy, bw], refresh: [tx + bw + 16, sy, bw], back: [tx, ky, tw] };
            BUTTONS.forEach((b, i) => {
                const [x, y, w] = place[b.id];
                pill(r, t, x, y, w, 50, b.label(), i === st.focus);
                targets.push({ x: x, y: y - 6, w: w, h: 62, act: () => { st.focus = i; return b.run(); } });
            });
            r.text(st.size === 'small' ? 'Small: more text per code, hold the phone steady.' : st.size === 'large' ? 'Large: easiest to scan, more pages.' : 'Too hard to scan? Try Size: Large.',
                tx, Math.min(bottom - 8, ky + 92), 20, t.dim);
            return targets;
        },
        // 转动或向上下推旋钮可切换，按下使用，向左返回。在首个按钮向上推可进入顶栏。
        move(d) { st.focus = Math.max(0, Math.min(BUTTONS.length - 1, st.focus + (d > 0 ? 1 : -1))); },
        press() { return BUTTONS[st.focus].run(); },
        back() { return 'close'; },
        top() { return st.focus === 0; },
    };
}

module.exports = { qrLogSheet, pages, logText, SIZES };
