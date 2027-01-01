'use strict';
/**
 * 带抗锯齿的轻量 RGBA 画布，可编码 PNG。
 * 车机 Node 8 无原生 canvas，因此用纯 JavaScript。应用绘制仪表后将 PNG 写入 rhmiData/ 并交给 HMI，见 mgu.js 的 Screen.setImage。坐标单位为像素，角度从 12 点方向顺时针计。
 */
const zlib = require('zlib');
const fonts = require('./fonts');
const { t } = require('./i18n');

/* 颜色运算。 */
const cache = Object.create(null);
function rgba(c) {
    if (Array.isArray(c)) return c.length === 4 ? c : [c[0], c[1], c[2], 255];
    if (cache[c]) return cache[c];
    let s = String(c).replace('#', '');
    if (s.length === 3) s = s.split('').map((x) => x + x).join('');
    const v = [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16),
        s.length >= 8 ? parseInt(s.slice(6, 8), 16) : 255];
    cache[c] = v;
    return v;
}
function mix(a, b, t) {
    a = rgba(a); b = rgba(b);
    return [0, 1, 2, 3].map((i) => Math.round(a[i] + (b[i] - a[i]) * t));
}
function withAlpha(c, a) { const v = rgba(c); return [v[0], v[1], v[2], Math.round(a * 255)]; }

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** 求相对中心点 (dx, dy) 到圆角矩形的有符号距离，hw、hh 为半宽高，r 为圆角半径。 */
function rrDist(dx, dy, hw, hh, r) {
    const qx = Math.abs(dx) - (hw - r), qy = Math.abs(dy) - (hh - r);
    const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
    return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/** 在等距色阶 [c0, c1, ...] 上按 f（0～1）求颜色。 */
function ramp(stops, f) {
    if (stops.length === 1) return rgba(stops[0]);
    const x = clamp01(f) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x));
    return mix(stops[i], stops[i + 1], x - i);
}
const RAD = Math.PI / 180;

class Canvas {
    constructor(w, h) {
        this.w = w | 0; this.h = h | 0;
        this.d = new Uint8Array(this.w * this.h * 4);
    }

    clear(c) {
        const v = rgba(c || [0, 0, 0, 0]);
        // 先填一个像素，再成倍复制，减少逐像素写入。
        const d = this.d, n = d.length;
        if (!n) return this;
        d[0] = v[0]; d[1] = v[1]; d[2] = v[2]; d[3] = v[3];
        for (let len = 4; len < n; len *= 2) d.copyWithin(len, 0, Math.min(len, n - len));
        return this;
    }

    /**
     * 将 sw × sh RGBA 图像按最近邻缩放到指定矩形。可选圆角半径 r；
     * 按源 alpha 混合（预览中用于圆角封面，车机原生渲染器用 op 18 的 r）。
     */
    drawImage(src, sw, sh, x, y, w, h, r) {
        const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
        const x1 = Math.min(this.w, Math.round(x + w)), y1 = Math.min(this.h, Math.round(y + h));
        if (x1 <= x0 || y1 <= y0) return this;
        const d = this.d, fx = sw / w, fy = sh / h;
        const rad = Math.max(0, Number(r) || 0), hw = w / 2, hh = h / 2;
        const corner = rad > 0 && rad <= Math.min(hw, hh);
        for (let py = y0; py < y1; py++) {
            const sy = Math.min(sh - 1, ((py - y + 0.5) * fy) | 0) * sw;
            const ly = py + 0.5 - y, cy = ly < rad ? rad : (ly > h - rad ? h - rad : ly);
            let di = (py * this.w + x0) * 4;
            for (let px = x0; px < x1; px++, di += 4) {
                const si = (sy + Math.min(sw - 1, ((px - x + 0.5) * fx) | 0)) * 4;
                let sa = src[si + 3];
                if (corner && sa) {
                    const lx = px + 0.5 - x, cx = lx < rad ? rad : (lx > w - rad ? w - rad : lx);
                    const dx = lx - cx, dy = ly - cy;
                    if (dx * dx + dy * dy > rad * rad) sa = 0;
                }
                if (!sa) continue;
                if (sa === 255) { d[di] = src[si]; d[di + 1] = src[si + 1]; d[di + 2] = src[si + 2]; d[di + 3] = 255; continue; }
                const a = sa / 255, da = d[di + 3] / 255, oa = a + da * (1 - a);
                if (oa <= 0) continue;
                const k = da * (1 - a);
                d[di] = (src[si] * a + d[di] * k) / oa;
                d[di + 1] = (src[si + 1] * a + d[di + 1] * k) / oa;
                d[di + 2] = (src[si + 2] * a + d[di + 2] * k) / oa;
                d[di + 3] = oa * 255;
            }
        }
        return this;
    }

    /** 绘制 record.setImage() 注册的像素图像（软件路径与预览）；r 为圆角半径。 */
    image(id, x, y, w, h, r) {
        const rec = require('./record');
        const im = rec.imageById.get(id);
        if (!im || !im.data) return this;
        return this.drawImage(im.data, im.w, im.h, x, y, w, h, r);
    }

    /**
     * 将另一个画布图层按透明度混合到 (x, y)。跳过透明像素并直接复制不透明像素，提高缓存图层的绘制速度。
     */
    blit(src, x, y) {
        x = Math.round(x); y = Math.round(y);
        const sw = src.w, d = this.d, s = src.d;
        const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(this.w, x + sw), y1 = Math.min(this.h, y + src.h);
        const px = [0, 0, 0, 255];
        for (let py = y0; py < y1; py++) {
            let si = ((py - y) * sw + (x0 - x)) * 4, di = (py * this.w + x0) * 4;
            for (let qx = x0; qx < x1; qx++, si += 4, di += 4) {
                const a = s[si + 3];
                if (a === 0) continue;
                if (a === 255) { d[di] = s[si]; d[di + 1] = s[si + 1]; d[di + 2] = s[si + 2]; d[di + 3] = 255; continue; }
                // 内联计算目标像素不透明时的混合，结果等同于 da=1 的 _blend，省去逐像素调用。
                if (d[di + 3] === 255) {
                    const sa = a / 255, k = 1 - sa;
                    d[di] = s[si] * sa + d[di] * k; d[di + 1] = s[si + 1] * sa + d[di + 1] * k; d[di + 2] = s[si + 2] * sa + d[di + 2] * k;
                    continue;
                }
                px[0] = s[si]; px[1] = s[si + 1]; px[2] = s[si + 2]; px[3] = a;
                this._blend(qx, py, px, 1);
            }
        }
        return this;
    }

    /** 将颜色 c 按覆盖率 cov 混合到整数坐标的像素上。 */
    _blend(x, y, c, cov) {
        if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
        const sa = (c[3] / 255) * cov;
        if (sa <= 0) return;
        const i = (y * this.w + x) * 4, d = this.d;
        const da = d[i + 3] / 255;
        const oa = sa + da * (1 - sa);
        if (oa <= 0) return;
        const k = da * (1 - sa);
        d[i] = (c[0] * sa + d[i] * k) / oa;
        d[i + 1] = (c[1] * sa + d[i + 1] * k) / oa;
        d[i + 2] = (c[2] * sa + d[i + 2] * k) / oa;
        d[i + 3] = oa * 255;
    }

    fillRect(x, y, w, h, c) {
        c = rgba(c);
        const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w)), y1 = Math.min(this.h, Math.ceil(y + h));
        if (x1 <= x0 || y1 <= y0 || c[3] === 0) return this;
        const d = this.d, W4 = this.w * 4, r = c[0], g = c[1], b = c[2], ca = c[3] / 255;
        // 内联像素循环，边缘像素使用部分覆盖率。
        for (let py = y0; py < y1; py++) {
            const cy = clamp01(Math.min(py + 1, y + h) - Math.max(py, y));
            let i = py * W4 + x0 * 4;
            for (let px = x0; px < x1; px++, i += 4) {
                const cov = (px === x0 || px === x1 - 1) ? cy * clamp01(Math.min(px + 1, x + w) - Math.max(px, x)) : cy;
                const sa = ca * cov;
                if (sa >= 1) { d[i] = r; d[i + 1] = g; d[i + 2] = b; d[i + 3] = 255; continue; }
                if (sa <= 0) continue;
                const da = d[i + 3] / 255, oa = sa + da * (1 - sa), k = da * (1 - sa);
                d[i] = (r * sa + d[i] * k) / oa;
                d[i + 1] = (g * sa + d[i + 1] * k) / oa;
                d[i + 2] = (b * sa + d[i + 2] * k) / oa;
                d[i + 3] = oa * 255;
            }
        }
        return this;
    }

    /** 纵向渐变填充。stops 为 [位置, 颜色]，位置介于 0 和 1。 */
    gradientRect(x, y, w, h, stops) {
        const st = stops.map((s) => [s[0], rgba(s[1])]);
        for (let py = Math.max(0, y | 0); py < Math.min(this.h, y + h); py++) {
            const t = (py - y) / Math.max(1, h - 1);
            let k = 0;
            while (k < st.length - 2 && t > st[k + 1][0]) k++;
            const a = st[k], b = st[Math.min(k + 1, st.length - 1)];
            const tt = b[0] === a[0] ? 0 : clamp01((t - a[0]) / (b[0] - a[0]));
            this.fillRect(x, py, w, 1, mix(a[1], b[1], tt));
        }
        return this;
    }

    /** 抗锯齿圆角矩形填充。 */
    roundRect(x, y, w, h, r, c) {
        c = rgba(c);
        r = Math.min(r, w / 2, h / 2);
        const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w)), y1 = Math.min(this.h, Math.ceil(y + h));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const cx = px + 0.5, cy = py + 0.5;
                const dist = rrDist(cx - (x + w / 2), cy - (y + h / 2), w / 2, h / 2, r);
                const cov = clamp01(0.5 - dist);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    /** 按给定线宽绘制圆角矩形轮廓。 */
    strokeRoundRect(x, y, w, h, r, width, c) {
        c = rgba(c);
        r = Math.min(r, w / 2, h / 2);
        const x0 = Math.max(0, Math.floor(x - 1)), y0 = Math.max(0, Math.floor(y - 1));
        const x1 = Math.min(this.w, Math.ceil(x + w + 1)), y1 = Math.min(this.h, Math.ceil(y + h + 1));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const cx = px + 0.5, cy = py + 0.5;
                const dist = rrDist(cx - (x + w / 2), cy - (y + h / 2), w / 2, h / 2, r);      // 负距离表示在形状内部。
                const cov = clamp01(0.5 - dist) * clamp01(dist + width + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    /**
     * 纵向渐变圆角卡片，stops 与 gradientRect 相同。仅圆角方块逐像素着色，开销接近 fillRect。
     */
    card(x, y, w, h, r, stops) {
        const st = stops.map((v) => [v[0], rgba(v[1])]);
        r = Math.min(r, w / 2, h / 2);
        const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(this.h, Math.ceil(y + h));
        for (let py = y0; py < y1; py++) {
            const t = (py - y) / Math.max(1, h - 1);
            let k = 0;
            while (k < st.length - 2 && t > st[k + 1][0]) k++;
            const a = st[k], b = st[Math.min(k + 1, st.length - 1)];
            const c = mix(a[1], b[1], b[0] === a[0] ? 0 : clamp01((t - a[0]) / (b[0] - a[0])));
            const cy = py + 0.5;
            const inCorner = cy < y + r || cy > y + h - r;
            if (!inCorner) { this.fillRect(x, py, w, 1, c); continue; }
            const qy = Math.max(Math.abs(cy - (y + h / 2)) - (h / 2 - r), 0);
            const covY = clamp01(Math.min(py + 1, y + h) - Math.max(py, y));
            this.fillRect(x + r, py, w - 2 * r, covY, c);
            for (const [ex0, ex1] of [[x, x + r], [x + w - r, x + w]]) {
                for (let px = Math.max(0, Math.floor(ex0)); px < Math.min(this.w, Math.ceil(ex1)); px++) {
                    const qx = Math.max(Math.abs(px + 0.5 - (x + w / 2)) - (w / 2 - r), 0);
                    const cov = clamp01(0.5 - (Math.sqrt(qx * qx + qy * qy) - r)) * covY;
                    if (cov > 0) this._blend(px, py, rgba(c), cov);
                }
            }
        }
        return this;
    }

    /**
     * 用横向渐变填充圆角条。以 spanX 到 spanX+spanW 为完整色阶，部分填充时保持对应刻度的颜色。
     */
    rampRect(x, y, w, h, r, stops, spanX, spanW) {
        if (w <= 0 || h <= 0) return this;
        r = Math.min(r, w / 2, h / 2);
        const sx = spanX == null ? x : spanX, sw = Math.max(1, spanW == null ? w : spanW);
        const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
        const x1 = Math.min(this.w, Math.ceil(x + w)), y1 = Math.min(this.h, Math.ceil(y + h));
        const col = [];
        for (let px = x0; px < x1; px++) col.push(ramp(stops, (px + 0.5 - sx) / sw));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const cov = clamp01(0.5 - rrDist(px + 0.5 - (x + w / 2), py + 0.5 - (y + h / 2), w / 2, h / 2, r));
                if (cov > 0) this._blend(px, py, col[px - x0], cov);
            }
        }
        return this;
    }

    /** 填充圆形。 */
    circle(cx, cy, r, c) { return this.arc(cx, cy, 0, r, 0, 360, c); }

    /**
     * 绘制半径 r0 到 r1、从 a0 到 a1 的环形扇区。角度从 12 点顺时针。
     * opts.round 控制圆端帽，opts.ramp 及 rampFrom、rampTo 定义随角度变化的色阶，也支持反向。opts.skip(py) 可提供当前行已绘制的半开区间以跳过。
     */
    arc(cx, cy, r0, r1, a0, a1, c, opts) {
        c = rgba(c);
        let lut = null, rf = 0, rs = 1;
        if (opts && opts.ramp) {
            rf = opts.rampFrom == null ? Math.min(a0, a1) : opts.rampFrom;
            rs = (opts.rampTo == null ? Math.max(a0, a1) : opts.rampTo) - rf;      // 带符号的角跨度。
            if (Math.abs(rs) < 1e-6) rs = 1e-6;
            lut = [];
            for (let i = 0; i <= 64; i++) lut.push(ramp(opts.ramp, i / 64));
        }
        if (a1 < a0) { const t = a0; a0 = a1; a1 = t; }
        const full = a1 - a0 >= 360;
        const round = opts && opts.round && !full;
        const rm = (r0 + r1) / 2, hw = (r1 - r0) / 2;
        const capA = [a0 * RAD, a1 * RAD];
        const caps = round ? capA.map((a) => [cx + Math.sin(a) * rm, cy - Math.cos(a) * rm]) : null;
        // 只扫描扇区端点和其中 90° 倍数的极点构成的包围框。
        let bx0 = cx - r1, bx1 = cx + r1, by0 = cy - r1, by1 = cy + r1;
        if (!full) {
            const pts = [];
            [a0, a1].forEach((a) => { const t = a * RAD; [r0, r1].forEach((r) => pts.push([cx + Math.sin(t) * r, cy - Math.cos(t) * r])); });
            for (let k = Math.ceil(a0 / 90) * 90; k <= a1; k += 90) { const t = k * RAD; pts.push([cx + Math.sin(t) * r1, cy - Math.cos(t) * r1]); }
            const pad = round ? (r1 - r0) / 2 + 1 : 1;
            bx0 = Math.min.apply(null, pts.map((p) => p[0])) - pad; bx1 = Math.max.apply(null, pts.map((p) => p[0])) + pad;
            by0 = Math.min.apply(null, pts.map((p) => p[1])) - pad; by1 = Math.max.apply(null, pts.map((p) => p[1])) + pad;
        }
        const x0 = Math.max(0, Math.floor(bx0 - 1)), x1 = Math.min(this.w, Math.ceil(bx1 + 1));
        const y0 = Math.max(0, Math.floor(by0 - 1)), y1 = Math.min(this.h, Math.ceil(by1 + 1));
        const mid = ((a0 + a1) / 2) * RAD, half = ((a1 - a0) / 2) * RAD;
        const skipOf = opts && opts.skip;
        for (let py = y0; py < y1; py++) {
            const dy = py + 0.5 - cy, sk = skipOf ? skipOf(py) : null;
            let si = 0;
            for (let px = x0; px < x1; px++) {
                if (sk) {
                    while (si < sk.length && sk[si][1] <= px) si++;
                    if (si < sk.length && px >= sk[si][0]) { px = sk[si][1] - 1; continue; }
                }
                const dx = px + 0.5 - cx;
                const dd = Math.sqrt(dx * dx + dy * dy);
                if (dd > r1 + 1 || dd < r0 - 1) continue;
                let cov = clamp01(r1 - dd + 0.5) * (r0 > 0 ? clamp01(dd - r0 + 0.5) : 1);
                if (cov <= 0) continue;
                if (!full) {
                    // 像素角度相对扇区中心线测量。
                    let ang = Math.atan2(dx, -dy) - mid;
                    while (ang > Math.PI) ang -= 2 * Math.PI;
                    while (ang < -Math.PI) ang += 2 * Math.PI;
                    const outside = (Math.abs(ang) - half) * Math.max(dd, 1);   // 超出边缘的像素距离。
                    let v = cov * clamp01(0.5 - outside);
                    if (round && v < 1) {
                        for (const p of caps) {
                            const ex = px + 0.5 - p[0], ey = py + 0.5 - p[1];
                            v = Math.max(v, clamp01(hw - Math.sqrt(ex * ex + ey * ey) + 0.5));
                        }
                    }
                    cov = v;
                }
                if (cov > 0) {
                    if (lut) {
                        // 按色阶方向计算相对 rampFrom 的角度（0～360）。
                        const span = Math.abs(rs);
                        let da = (Math.atan2(dx, -dy) / RAD - rf) * (rs < 0 ? -1 : 1);
                        da = ((da % 360) + 360) % 360;
                        if (da > span + (360 - span) / 2) da -= 360;            // 处于起始角前的边缘。
                        c = lut[Math.round(clamp01(da / span) * 64)];
                    }
                    this._blend(px, py, c, cov);
                }
            }
        }
        return this;
    }

    /** 抗锯齿圆端粗线。 */
    line(xa, ya, xb, yb, width, c) {
        c = rgba(c);
        const hw = width / 2;
        const x0 = Math.max(0, Math.floor(Math.min(xa, xb) - hw - 1)), x1 = Math.min(this.w, Math.ceil(Math.max(xa, xb) + hw + 1));
        const y0 = Math.max(0, Math.floor(Math.min(ya, yb) - hw - 1)), y1 = Math.min(this.h, Math.ceil(Math.max(ya, yb) + hw + 1));
        const vx = xb - xa, vy = yb - ya, len2 = vx * vx + vy * vy || 1;
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                const qx = px + 0.5 - xa, qy = py + 0.5 - ya;
                const t = clamp01((qx * vx + qy * vy) / len2);
                const ex = qx - vx * t, ey = qy - vy * t;
                const cov = clamp01(hw - Math.sqrt(ex * ex + ey * ey) + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    /**
     * 抗锯齿填充凸多边形。覆盖率由各边距离权重相乘算出，与 GPU 渲染器一致。点序可顺时针或逆时针。
     */
    convex(pts, c) {
        c = rgba(c);
        const n = pts.length;
        let area = 0;
        for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; area += a[0] * b[1] - b[0] * a[1]; }
        if (Math.abs(area) < 1e-6) return this;
        const s = area > 0 ? 1 : -1, E = [];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < n; i++) {
            const a = pts[i], b = pts[(i + 1) % n], ex = b[0] - a[0], ey = b[1] - a[1], l = Math.sqrt(ex * ex + ey * ey);
            if (l > 1e-6) { const nx = -ey / l * s, ny = ex / l * s; E.push([nx, ny, -(nx * a[0] + ny * a[1])]); }
            x0 = Math.min(x0, a[0]); x1 = Math.max(x1, a[0]); y0 = Math.min(y0, a[1]); y1 = Math.max(y1, a[1]);
        }
        for (let py = Math.max(0, Math.floor(y0) - 1); py < Math.min(this.h, Math.ceil(y1) + 1); py++) {
            for (let px = Math.max(0, Math.floor(x0) - 1); px < Math.min(this.w, Math.ceil(x1) + 1); px++) {
                const qx = px + 0.5, qy = py + 0.5;
                let cov = 1;
                for (let k = 0; k < E.length && cov > 0; k++) cov *= clamp01(E[k][0] * qx + E[k][1] * qy + E[k][2] + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }
    quad(pts, c) { return this.convex(pts, c); }
    triangle(pts, c) { return this.convex(pts, c); }

    /**
     * 用奇偶规则一次填充简单多边形，支持凹形。每像素行分 4 个子行，边缘按占比覆盖，避免相邻分块间的细缝。
     */
    fill(pts, c) { return this.fillPolys([pts], c); }
    /**
     * 将多个多边形的边统合后按奇偶规则填成一个形状，消除三角剖分的接缝。rows=[ya,yb) 限制绘制行范围，分批画出的像素与一次绘制相同。
     */
    fillPolys(polys, c, rows) {
        polys = (polys || []).filter((q) => q && q.length >= 3);
        if (!polys.length) return this;
        c = rgba(c);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        polys.forEach((q) => q.forEach((p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }));
        const X0 = Math.max(0, Math.floor(x0)), X1 = Math.min(this.w, Math.ceil(x1));
        const Y0 = Math.max(0, Math.floor(y0), rows ? rows[0] : 0), Y1 = Math.min(this.h, Math.ceil(y1), rows ? rows[1] : Infinity);
        if (X1 <= X0 || Y1 <= Y0) return this;
        const S = 4, acc = new Float32Array(X1 - X0), xs = [];
        const span = (l, r) => {
            l = Math.max(l, X0); r = Math.min(r, X1);
            for (let px = Math.floor(l); px < r; px++) acc[px - X0] += Math.min(r, px + 1) - Math.max(l, px);
        };
        // 每行只测试可能与它相交的边对 a、b，保持多边形顺序和输出像素相同。
        const byRow = new Array(Y1 - Y0);
        for (const pts of polys) {
            const n = pts.length;
            for (let i = 0; i < n; i++) {
                const a = pts[i], b = pts[(i + 1) % n];
                if (a[1] === b[1]) continue;
                const lo = Math.max(Y0, Math.floor(Math.min(a[1], b[1]))), hi = Math.min(Y1 - 1, Math.floor(Math.max(a[1], b[1])));
                for (let r = lo; r <= hi; r++) (byRow[r - Y0] || (byRow[r - Y0] = [])).push(a, b);
            }
        }
        for (let py = Y0; py < Y1; py++) {
            const E = byRow[py - Y0];
            if (!E) continue;
            acc.fill(0);
            for (let k = 0; k < S; k++) {
                const sy = py + (k + 0.5) / S;
                xs.length = 0;
                for (let i = 0; i < E.length; i += 2) {
                    const a = E[i], b = E[i + 1];
                    if ((a[1] <= sy) !== (b[1] <= sy)) xs.push(a[0] + (sy - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
                }
                xs.sort((p, q) => p - q);
                for (let j = 0; j + 1 < xs.length; j += 2) span(xs[j], xs[j + 1]);
            }
            for (let px = X0; px < X1; px++) { const cov = acc[px - X0] / S; if (cov > 0.002) this._blend(px, py, c, Math.min(1, cov)); }
        }
        return this;
    }

    /**
     * 整条粗路径统一抗锯齿，采用圆接和圆端，避免转折处因重叠混合变粗。
     */
    stroke(pts, width, c) {
        if (!pts || pts.length < 2) return this;
        c = rgba(c);
        const hw = width / 2;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        pts.forEach((p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
        x0 = Math.max(0, Math.floor(x0 - hw - 1)); x1 = Math.min(this.w, Math.ceil(x1 + hw + 1));
        y0 = Math.max(0, Math.floor(y0 - hw - 1)); y1 = Math.min(this.h, Math.ceil(y1 + hw + 1));
        for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
                let d2 = Infinity;
                for (let i = 1; i < pts.length; i++) {
                    const xa = pts[i - 1][0], ya = pts[i - 1][1], vx = pts[i][0] - xa, vy = pts[i][1] - ya;
                    const qx = px + 0.5 - xa, qy = py + 0.5 - ya, t = clamp01((qx * vx + qy * vy) / (vx * vx + vy * vy || 1));
                    const ex = qx - vx * t, ey = qy - vy * t;
                    d2 = Math.min(d2, ex * ex + ey * ey);
                }
                const cov = clamp01(hw - Math.sqrt(d2) + 0.5);
                if (cov > 0) this._blend(px, py, c, cov);
            }
        }
        return this;
    }

    /** 绘制折线，例如历史曲线。 */
    polyline(pts, width, c) {
        for (let i = 1; i < pts.length; i++) this.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, c);
        return this;
    }

    /** 填充曲线和基线 y 之间的区域，用于迷你曲线的光效。 */
    fillUnder(pts, baseY, c) {
        c = rgba(c);
        for (let i = 1; i < pts.length; i++) {
            const [xa, ya] = pts[i - 1], [xb, yb] = pts[i];
            for (let px = Math.floor(xa); px < Math.ceil(xb); px++) {
                const t = xb === xa ? 0 : (px + 0.5 - xa) / (xb - xa);
                const top = ya + (yb - ya) * clamp01(t);
                this.fillRect(px, top, 1, baseY - top, c);
            }
        }
        return this;
    }

    /**
     * 文本绘制。font 为预生成的字体家族，align 控制左中右对齐，y 是基线，返回绘制宽度（像素）。
     */
    text(str, x, y, size, c, opts) {
        opts = opts || {};
        const s = opts.literal ? String(str) : t(str);
        const f = fonts.get(opts.font || 'label', size, s);
        if (!f) return 0;
        c = rgba(c);
        const scale = size / f.size;
        const w = fonts.measure(f, s) * scale + (opts.spacing || 0) * Math.max(0, s.length - 1);
        let pen = opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x;
        for (const ch of s) {
            const g = f.glyphs[ch.codePointAt(0)] || f.glyphs[63];
            if (!g) continue;
            const [gx, gy, gw, gh, ox, oy, adv] = g;
            if (gw && gh) this._blit(f, gx, gy, gw, gh, pen + ox * scale, y + oy * scale, scale, c);
            pen += adv * scale + (opts.spacing || 0);
        }
        return w;
    }

    textWidth(str, size, opts) {
        const s = opts && opts.literal ? String(str) : t(str), f = fonts.get((opts && opts.font) || 'label', size, s);
        return f ? fonts.measure(f, s) * (size / f.size) + ((opts && opts.spacing) || 0) * Math.max(0, s.length - 1) : 0;
    }

    /** 从图集读取透明度，对字形双线性缩放并着色。 */
    _blit(f, gx, gy, gw, gh, dx, dy, scale, c) {
        // 将逐像素查询的共同计算提到每行，避免每个像素调用函数。可节省约五分之一的帧时间，像素一致。
        const A = f.alpha, AW = f.atlasW;
        const tw = gw * scale, th = gh * scale;
        const x0 = Math.floor(dx), y0 = Math.floor(dy);
        const pxA = Math.max(0, x0), pxB = Math.min(this.w, Math.ceil(dx + tw));
        for (let py = Math.max(0, y0); py < Math.min(this.h, Math.ceil(dy + th)); py++) {
            const sy = (py + 0.5 - dy) / scale - 0.5;
            if (scale === 1) {
                const ry = Math.round(sy), rowOk = ry >= 0 && ry < gh, rb = (gy + ry) * AW + gx;
                for (let px = pxA; px < pxB; px++) {
                    const rx = Math.round((px + 0.5 - dx) / scale - 0.5);
                    const v = rowOk && rx >= 0 && rx < gw ? A[rb + rx] : 0;
                    if (v > 0) this._blend(px, py, c, v / 255);
                }
                continue;
            }
            const iy = Math.floor(sy), fy = sy - iy;
            const r0 = iy >= 0 && iy < gh, r1 = iy + 1 >= 0 && iy + 1 < gh, b0 = (gy + iy) * AW + gx, b1 = b0 + AW;
            for (let px = pxA; px < pxB; px++) {
                const sx = (px + 0.5 - dx) / scale - 0.5;
                const ix = Math.floor(sx), fx = sx - ix;
                const c0 = ix >= 0 && ix < gw, c1 = ix + 1 >= 0 && ix + 1 < gw;
                const v = (r0 && c0 ? A[b0 + ix] : 0) * (1 - fx) * (1 - fy) + (r0 && c1 ? A[b0 + ix + 1] : 0) * fx * (1 - fy)
                    + (r1 && c0 ? A[b1 + ix] : 0) * (1 - fx) * fy + (r1 && c1 ? A[b1 + ix + 1] : 0) * fx * fy;
                if (v > 0) this._blend(px, py, c, v / 255);
            }
        }
    }

    /**
     * 编码 8 位 RGBA PNG。zlib 级别 1 为默认，耗时约为级别 4 的一半，文件稍大。
     */
    png(level) {
        const w = this.w, h = this.h, d = this.d;
        // 使用原生复制保留 RGBA。逐像素转 RGB（约 83 万像素）的车机计算开销大于额外压缩开销。车机约 50 毫秒每帧，PC 从 9.6 降到 6.1 毫秒，文件大约增加 9%。
        const stride = w * 4 + 1, raw = Buffer.allocUnsafe(stride * h);
        const src = Buffer.from(d.buffer, d.byteOffset, d.length);
        for (let y = 0; y < h; y++) { raw[y * stride] = 0; src.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4); }
        const chunk = (type, body) => {
            const len = Buffer.alloc(4); len.writeUInt32BE(body.length, 0);
            const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]);
            const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb) >>> 0, 0);
            return Buffer.concat([len, tb, crc]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
        ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;             // 8 位 RGBA。
        return Buffer.concat([
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            chunk('IHDR', ihdr),
            chunk('IDAT', zlib.deflateSync(raw, { level: level == null ? 1 : level })),
            chunk('IEND', Buffer.alloc(0)),
        ]);
    }
}

let CRC_T = null;
function crc32(buf) {
    if (!CRC_T) {
        CRC_T = new Int32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            CRC_T[n] = c;
        }
    }
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = CRC_T[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return c ^ -1;
}

module.exports = { Canvas, rgba, mix, ramp, withAlpha, RAD };
