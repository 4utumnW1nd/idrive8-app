'use strict';
/**
 * 应用绘制接口与 canvas.js 一致，将调用编码为紧凑的 32 位字命令，格式见 kit/renderd/src/proto.h。
 * 将记录交给 mgu-renderd 在 GPU 上直接绘制，可达 60 帧每秒。渲染器不可用或电脑预览时，通过 play() 重放到 canvas.js 并以 PNG 提交 HMI。
 * 记录整帧耗时远低于 1 毫秒，不处理单个像素。
 */
const { Canvas, rgba } = require('./canvas');
const fonts = require('./fonts');
const { t } = require('./i18n');

const OP = {
    CLEAR: 1, RECT: 2, GRAD: 3, RRECT: 4, RSTROKE: 5, CARD: 6, RAMPRECT: 7, ARC: 8, LINE: 9,
    TRIS: 10, GLYPHS: 11, LAYER: 12, CLIP: 13, NOCLIP: 14, QUAD: 15, ALPHA: 16, XF: 17, IMAGE: 18, VIDEO: 19,
};

/* 颜色格式为 0xRRGGBBAA。 */
const packCache = new Map();
function pack(c) {
    if (typeof c === 'number') return c >>> 0;
    if (typeof c === 'string') {
        let v = packCache.get(c);
        if (v === undefined) { const a = rgba(c); v = (((a[0] & 255) << 24) | ((a[1] & 255) << 16) | ((a[2] & 255) << 8) | (a[3] & 255)) >>> 0; packCache.set(c, v); }
        return v;
    }
    const a = rgba(c);
    return ((((Math.round(a[0]) & 255) << 24) | ((Math.round(a[1]) & 255) << 16) | ((Math.round(a[2]) & 255) << 8) | (Math.round(a[3]) & 255)) >>> 0);
}
function unpack(v) { return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]; }

/* 所有记录器和传输方式共用的注册表。 */
// 色阶的色标数组映射到标识。
const rampIds = new Map(), rampList = [];
function rampId(stops) {
    const key = stops.join(',');
    let id = rampIds.get(key);
    if (id === undefined) { id = rampList.length + 1; rampIds.set(key, id); rampList[id] = stops.map((s) => (typeof s === 'string' ? s : rgba(s))); }
    return id;
}
// 字形图集按字体家族和字号映射到标识。
const atlasIds = new Map(), atlasList = [];
function atlasId(f, family) {
    let id = atlasIds.get(f);
    if (id === undefined) {
        // 图集标识跨运行和应用保持稳定，供渲染器复用。
        id = 0;
        const k = family + '@' + f.size + (f.cacheKey ? '#' + f.cacheKey : '');
        for (let i = 0; i < k.length; i++) id = (Math.imul(id, 31) + k.charCodeAt(i)) >>> 0;
        id = (id | 1) >>> 0;
        atlasIds.set(f, id); atlasList.push({ id, f });
    }
    return id;
}
function atlasById(id) { const a = atlasList.find((x) => x.id === id); return a ? a.f : null; }

// 像素图像按标识保存宽高、RGBA 数据和版本。setImage() 递增版本，帧记录图像标识和版本，改变后由传输端重新上传。
const imageById = new Map();
function setImage(id, w, h, data) {
    const im = imageById.get(id) || { ver: 0 };
    im.w = w | 0; im.h = h | 0; im.data = data; im.ver = (im.ver + 1) >>> 0;
    imageById.set(id, im);
    return im;
}

// 静态控件图层绘制一次，凭标识取用。
let layerSeq = 0;
const layerById = new Map();

class Recorder {
    /**
     * w、h 为逻辑尺寸。opts.textScale 表示每逻辑像素对应的设备像素数，用实际显示字号挑选字形。
     */
    constructor(w, h, opts) {
        this.w = w | 0; this.h = h | 0;
        this.textScale = (opts && opts.textScale) || 1;
        this.buf = new ArrayBuffer(65536);
        this.f = new Float32Array(this.buf);
        this.u = new Uint32Array(this.buf);
        this.n = 0;
        this.layersUsed = null;      // 当前记录使用的图层标识。
        this.atlases = new Set();    // 当前记录使用的字形图集和色阶，由传输层上传一次。
        this.ramps = new Set();
        this.images = new Set();     // 由 setImage 设置并参与绘制的像素图像。
        this.videos = new Set();     // 本帧引用的视频标识，见 video()。
        this.targets = [];           // 页面可被触摸或旋钮激活的区域，定义为 x、y、w、h、run 和 key。
        this._extra = 0;
        this.extraUsed = false;      // display.js 提供的应用页面下方额外绘图范围。
        this.recording = true;
    }
    /** 返回页面底部可用的额外逻辑像素高度，未提供时为零。 */
    get extra() { if (this._extra) this.extraUsed = true; return this._extra; }
    set extra(v) { this._extra = v || 0; }
    reset() { this.n = 0; this._cnStamped = false; this.targets = []; this.scroll = false; this.extraUsed = false; if (this.layersUsed) this.layersUsed.clear(); this.atlases.clear(); this.ramps.clear(); this.images.clear(); this.videos.clear(); return this; }
    _grow(k) {
        if (this.n + k <= this.u.length) return;
        let len = this.u.length * 2;
        while (len < this.n + k) len *= 2;
        const nb = new ArrayBuffer(len * 4);
        new Uint32Array(nb).set(this.u.subarray(0, this.n));
        this.buf = nb; this.f = new Float32Array(nb); this.u = new Uint32Array(nb);
    }
    /** 录制命令的视图，有效期到下一次绘制调用。 */
    words() { return this.u.subarray(0, this.n); }
    /**
     * 注册可点击的页面目标。旋钮移到目标上再按下也调用 run()。key 跨帧保持焦点，Kit 接管屏幕时为选中项画焦点框。
     */
    target(x, y, w, h, run, key, r) { this.targets.push({ x, y, w, h, run, key: String(key), r }); return this; }

    /* 与 canvas.js 对应的绘图接口。 */
    /**
     * 将 setImage 注册的 id 图像按最近邻缩放到指定矩形。
     * r 为圆角半径：mgu-render 原生协议 op 18 自带圆角（x y w h r id）；
     * 上游协议的 op 18 没有圆角字段，这里把 r 放在版本号的高 16 位里，
     * 软件路径/预览据此绘制圆角，车机原生路径由 renderd.js 转成原生布局。
     */
    image(id, x, y, w, h, r) {
        const im = imageById.get(id);
        if (!im || !(w > 0 && h > 0)) return this;
        const rad = Math.max(0, Math.min(0x7fff, Math.round(Number(r) || 0)));
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.IMAGE; this.u[i + 1] = id; this.u[i + 2] = ((im.ver & 0xffff) | (rad << 16)) >>> 0;
        f[i + 3] = x; f[i + 4] = y; f[i + 5] = w; f[i + 6] = h;
        this.images.add(id);
        this.n += 7; return this;
    }
    /**
     * 车机渲染器的视频帧（mgu-render 原生协议 op 19）：把 video id 的最新一帧按比例装入矩形。
     * 需要先通过 ctx.video(id, '/dev/shm/mgu-video-<名称>') 告诉渲染器帧文件位置；软件路径不显示视频。
     */
    video(id, x, y, w, h, r) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.VIDEO; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r || 0; this.u[i + 6] = id;
        this.videos.add(id);
        this.n += 7; return this;
    }
    clear(c) { this._grow(2); this.u[this.n++] = OP.CLEAR; this.u[this.n++] = pack(c || [0, 0, 0, 0]); return this; }

    fillRect(x, y, w, h, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(6); const f = this.f, i = this.n;
        this.u[i] = OP.RECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; this.u[i + 5] = pack(c);
        this.n += 6; return this;
    }
    gradientRect(x, y, w, h, stops) { return this._grad(OP.GRAD, x, y, w, h, 0, stops); }
    card(x, y, w, h, r, stops) { return this._grad(OP.CARD, x, y, w, h, r, stops); }
    _grad(op, x, y, w, h, r, stops) {
        const k = stops.length, card = op === OP.CARD;
        this._grow(7 + k * 2); const f = this.f; let i = this.n;
        this.u[i++] = op; f[i++] = x; f[i++] = y; f[i++] = w; f[i++] = h;
        if (card) f[i++] = r;
        this.u[i++] = k;
        for (const s of stops) { f[i++] = s[0]; this.u[i++] = pack(s[1]); }
        this.n = i; return this;
    }
    roundRect(x, y, w, h, r, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.RRECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r; this.u[i + 6] = pack(c);
        this.n += 7; return this;
    }
    strokeRoundRect(x, y, w, h, r, width, c) {
        this._grow(8); const f = this.f, i = this.n;
        this.u[i] = OP.RSTROKE; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r; f[i + 6] = width; this.u[i + 7] = pack(c);
        this.n += 8; return this;
    }
    rampRect(x, y, w, h, r, stops, spanX, spanW) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(9); const f = this.f, i = this.n;
        this.u[i] = OP.RAMPRECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r;
        const rid = rampId(stops); this.ramps.add(rid);
        this.u[i + 6] = rid; f[i + 7] = spanX == null ? x : spanX; f[i + 8] = spanW == null ? w : spanW;
        this.n += 9; return this;
    }
    circle(cx, cy, r, c) { return this.arc(cx, cy, 0, r, 0, 360, c); }
    arc(cx, cy, r0, r1, a0, a1, c, opts) {
        this._grow(12); const f = this.f, i = this.n;
        const ramp = opts && opts.ramp;
        let flags = opts && opts.round ? 1 : 0, rf = 0, rt = 0, rid = 0;
        if (ramp) {
            flags |= 2; rid = rampId(ramp); this.ramps.add(rid);
            rf = opts.rampFrom == null ? Math.min(a0, a1) : opts.rampFrom;
            rt = opts.rampTo == null ? Math.max(a0, a1) : opts.rampTo;
        }
        this.u[i] = OP.ARC; f[i + 1] = cx; f[i + 2] = cy; f[i + 3] = r0; f[i + 4] = r1; f[i + 5] = a0; f[i + 6] = a1;
        this.u[i + 7] = pack(c || [0, 0, 0, 0]); this.u[i + 8] = flags; this.u[i + 9] = rid; f[i + 10] = rf; f[i + 11] = rt;
        this.n += 12; return this;
    }
    line(xa, ya, xb, yb, width, c) {
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.LINE; f[i + 1] = xa; f[i + 2] = ya; f[i + 3] = xb; f[i + 4] = yb; f[i + 5] = width; this.u[i + 6] = pack(c);
        this.n += 7; return this;
    }
    polyline(pts, width, c) {
        const col = pack(c);
        for (let i = 1; i < pts.length; i++) this.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, col);
        return this;
    }
    /** 抗锯齿填充凸四边形，依次提供四个顶点。 */
    quad(pts, c) {
        this._grow(10); const f = this.f; let i = this.n;
        this.u[i++] = OP.QUAD;
        for (let k = 0; k < 4; k++) { f[i++] = pts[k][0]; f[i++] = pts[k][1]; }
        this.u[i++] = pack(c);
        this.n = i; return this;
    }
    /**
     * 将简单多边形（含凹形）拆成三角形后作为整体绘制。
     * strip 的点先给上边，再反向给一一对应的下边，沿条带切成四边形，可以精确处理靠得很近的边。
     */
    fill(pts, c, strip) {
        const tr = strip && pts && pts.length >= 4 && pts.length % 2 === 0 ? stripTris(pts) : triangulate(pts), k = tr.length;
        if (!k) return this;
        const col = pack(c);
        this._grow(2 + k * 9); const f = this.f, u = this.u; let i = this.n;
        u[i++] = OP.TRIS; u[i++] = k;
        tr.forEach((t) => t.forEach((p) => { f[i++] = p[0]; f[i++] = p[1]; u[i++] = col; }));
        this.n = i; return this;
    }
    /** 绘制粗路径。录制层将各段记为线。 */
    stroke(pts, width, c) { return this.polyline(pts, width, c); }
    /** 曲线和 baseY 基线之间的填充，每段使用两个三角形。 */
    fillUnder(pts, baseY, c) {
        if (pts.length < 2) return this;
        const col = pack(c), k = (pts.length - 1) * 2;
        this._grow(2 + k * 9); const f = this.f, u = this.u; let i = this.n;
        u[i++] = OP.TRIS; u[i++] = k;
        for (let s = 1; s < pts.length; s++) {
            const xa = pts[s - 1][0], ya = pts[s - 1][1], xb = pts[s][0], yb = pts[s][1];
            f[i++] = xa; f[i++] = ya; u[i++] = col; f[i++] = xb; f[i++] = yb; u[i++] = col; f[i++] = xb; f[i++] = baseY; u[i++] = col;
            f[i++] = xa; f[i++] = ya; u[i++] = col; f[i++] = xb; f[i++] = baseY; u[i++] = col; f[i++] = xa; f[i++] = baseY; u[i++] = col;
        }
        this.n = i; return this;
    }
    /** 设置后续绘制的不透明度（0～1），传 1 恢复。 */
    alpha(a) { this._grow(2); this.u[this.n++] = OP.ALPHA; this.f[this.n++] = a; return this; }
    /**
     * 令设备像素坐标为逻辑坐标乘 s 后加 (ox, oy)，无参 xf() 恢复页面布局。用于以屏幕像素绘制顶栏和菜单。
     */
    xf(s, ox, oy) { this._grow(4); const f = this.f, i = this.n; this.u[i] = OP.XF; f[i + 1] = s || 0; f[i + 2] = ox || 0; f[i + 3] = oy || 0; this.n += 4; return this; }
    /** 添加另一份绘制记录，同时引入其字体、色阶和图层。 */
    append(r) {
        const w = r.words();
        this._grow(w.length); this.u.set(w, this.n); this.n += w.length;
        r.atlases.forEach((a) => this.atlases.add(a)); r.ramps.forEach((a) => this.ramps.add(a));
        if (r.images) r.images.forEach((id) => this.images.add(id));
        if (r.videos) r.videos.forEach((id) => this.videos.add(id));
        if (r.layersUsed) r.layersUsed.forEach((id) => (this.layersUsed || (this.layersUsed = new Set())).add(id));
        return this;
    }
    clip(x, y, w, h) { this._grow(5); const f = this.f, i = this.n; this.u[i] = OP.CLIP; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; this.n += 5; return this; }
    noclip() { this._grow(1); this.u[this.n++] = OP.NOCLIP; return this; }

    /** 以 y 为基线绘制文本，返回逻辑像素宽度。 */
    text(str, x, y, size, c, opts) {
        opts = opts || {};
        const s = opts.literal ? String(str) : t(str), family = opts.font || 'label';
        const f = fonts.get(family, size * this.textScale, s);
        if (!f) return 0;
        const sc = size / f.size, sp = opts.spacing || 0;
        const w = fonts.measure(f, s) * sc + sp * Math.max(0, s.length - 1);
        let pen = opts.align === 'center' ? x - w / 2 : opts.align === 'right' ? x - w : x;
        // 同一图集的连续字符发一个 GLYPHS 命令。韩文等较高图集由 fonts.piece 分块，同一字符串可引用多块。
        this._grow(s.length * 12);
        const fl = this.f, u = this.u, colour = pack(c);
        let i = this.n, head = -1, run = null, cnt = 0;
        const close = () => {
            const aid = atlasId(run, run.family || family); this.atlases.add(aid);
            u[head] = OP.GLYPHS; u[head + 1] = aid; u[head + 2] = colour; u[head + 3] = cnt;
        };
        for (const ch of s) {
            const cp = ch.codePointAt(0), g = f.glyphs[cp] || f.glyphs[63];
            if (!g) continue;
            const gx = g[0], gw = g[2], gh = g[3];
            if (gw && gh) {
                const p = fonts.piece(f, f.glyphs[cp] ? cp : 63), gy = g[1] - (p.y0 || 0);
                if (p !== run) { if (run) close(); run = p; head = i; i += 4; cnt = 0; }
                fl[i++] = pen + g[4] * sc; fl[i++] = y + g[5] * sc; fl[i++] = gw * sc; fl[i++] = gh * sc;
                fl[i++] = gx; fl[i++] = gy; fl[i++] = gx + gw; fl[i++] = gy + gh;
                cnt++;
            }
            pen += g[6] * sc + sp;
        }
        if (run) { close(); this.n = i; }
        return w;
    }
    textWidth(str, size, opts) {
        const s = opts && opts.literal ? String(str) : t(str), f = fonts.get((opts && opts.font) || 'label', size * this.textScale, s);
        return f ? fonts.measure(f, s) * (size / f.size) + ((opts && opts.spacing) || 0) * Math.max(0, s.length - 1) : 0;
    }

    /** 在指定位置绘制 layer() 缓存，旧 Canvas 图层不可用。 */
    blit(L, x, y) {
        if (!L || L.layerId === undefined) throw new Error('Recorder.blit: not a layer');
        this._grow(4); const i = this.n;
        this.u[i] = OP.LAYER; this.u[i + 1] = L.layerId; this.f[i + 2] = Math.round(x); this.f[i + 3] = Math.round(y);
        this.n += 4;
        (this.layersUsed || (this.layersUsed = new Set())).add(L.layerId);
        return this;
    }
}

/**
 * 在 w × h 记录器中调用一次 draw，然后把结果传给 Recorder.blit()。GPU 路径上传为纹理，软件路径只重放到 Canvas 一次。
 */
function makeLayer(w, h, draw, textScale) {
    const r = new Recorder(Math.ceil(w), Math.ceil(h), { textScale });
    draw(r);
    const L = { layerId: ++layerSeq, w: r.w, h: r.h, words: r.words().slice(), soft: null, sublayers: r.layersUsed, atlases: r.atlases, ramps: r.ramps, images: r.images };
    layerById.set(L.layerId, L);
    return L;
}
function dropLayer(L) { layerById.delete(L.layerId); }

/* 通过 canvas.js 重放。 */
function softLayer(L) {
    if (!L.soft) { L.soft = new Canvas(L.w, L.h); play(L.words, L.soft); }
    return L.soft;
}

/**
 * 将简单多边形以耳切法切成绕向一致的三角形。渲染器无多边形命令，自交多边形只切分可处理部分。
 */
function triangulate(pts) {
    const P = [];
    (pts || []).forEach((p) => { const q = P[P.length - 1]; if (!q || q[0] !== p[0] || q[1] !== p[1]) P.push(p); });
    if (P.length > 1 && P[0][0] === P[P.length - 1][0] && P[0][1] === P[P.length - 1][1]) P.pop();
    if (P.length < 3) return [];
    let area = 0;
    for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; area += a[0] * b[1] - b[0] * a[1]; }
    const sg = area < 0 ? -1 : 1, V = P.map((p, i) => i), out = [];
    const cross = (a, b, c) => ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) * sg;
    const inside = (p, a, b, c) => cross(a, b, p) > 0 && cross(b, c, p) > 0 && cross(c, a, p) > 0;
    let i = 0, miss = 0;
    while (V.length > 3 && miss < V.length) {
        const ia = V[(i + V.length - 1) % V.length], ib = V[i % V.length], ic = V[(i + 1) % V.length];
        const a = P[ia], b = P[ib], c = P[ic], cr = cross(a, b, c);
        let ear = Math.abs(cr) <= 1e-9;                          // 直段可移除中间的共线点。
        if (!ear && cr > 0) {
            ear = true;
            for (const j of V) {
                if (j === ia || j === ib || j === ic) continue;
                const q = P[j];
                if ((q[0] === a[0] && q[1] === a[1]) || (q[0] === b[0] && q[1] === b[1]) || (q[0] === c[0] && q[1] === c[1])) continue;
                if (inside(q, a, b, c)) { ear = false; break; }
            }
            if (ear) out.push([a, b, c]);
        }
        if (ear) { V.splice(i % V.length, 1); miss = 0; } else { i++; miss++; }
    }
    if (V.length === 3 && cross(P[V[0]], P[V[1]], P[V[2]]) > 1e-9) out.push([P[V[0]], P[V[1]], P[V[2]]]);
    return out;
}

/** 将条带的上边按正向、下边按反向提供，每个四边形生成两个绕向一致的非空三角形。 */
function stripTris(pts) {
    const n = pts.length / 2, out = [];
    const ar = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    for (let k = 1; k < n; k++) {
        const t0 = pts[k - 1], t1 = pts[k], b1 = pts[2 * n - 1 - k], b0 = pts[2 * n - k];
        [[t0, t1, b1], [t0, b1, b0]].forEach((t) => { if (Math.abs(ar(t[0], t[1], t[2])) > 1e-9) out.push(t); });
    }
    return out;
}

const NOP = new Proxy({}, { get: () => () => 0 });

/**
 * 在 Canvas 上执行记录命令。跳过 xf() 下以屏幕像素绘制的 GPU 顶栏装饰。
 */
function play(words, real) {
    let cv = real;
    const u = words instanceof Uint32Array ? words : new Uint32Array(words);
    const f = new Float32Array(u.buffer, u.byteOffset, u.length);
    let alpha = 1;
    const col = (v) => { const a = unpack(v); if (alpha < 1) a[3] = Math.round(a[3] * alpha); return a; };
    let clip = null;
    let i = 0;
    const n = u.length;
    while (i < n) {
        const op = u[i++];
        switch (op) {
        case OP.CLEAR: cv.clear(unpack(u[i])); i += 1; break;
        case OP.RECT: cv.fillRect(f[i], f[i + 1], f[i + 2], f[i + 3], col(u[i + 4])); i += 5; break;
        case OP.GRAD: case OP.CARD: {
            const card = op === OP.CARD, x = f[i], y = f[i + 1], w = f[i + 2], h = f[i + 3], r = card ? f[i + 4] : 0;
            const k = u[i + (card ? 5 : 4)]; i += card ? 6 : 5;
            const st = [];
            for (let s = 0; s < k; s++) st.push([f[i + s * 2], col(u[i + s * 2 + 1])]);
            i += k * 2;
            if (card) cv.card(x, y, w, h, r, st); else cv.gradientRect(x, y, w, h, st);
            break;
        }
        case OP.RRECT: cv.roundRect(f[i], f[i + 1], f[i + 2], f[i + 3], f[i + 4], col(u[i + 5])); i += 6; break;
        case OP.RSTROKE: cv.strokeRoundRect(f[i], f[i + 1], f[i + 2], f[i + 3], f[i + 4], f[i + 5], col(u[i + 6])); i += 7; break;
        case OP.RAMPRECT: cv.rampRect(f[i], f[i + 1], f[i + 2], f[i + 3], f[i + 4], rampList[u[i + 5]] || ['#fff'], f[i + 6], f[i + 7]); i += 8; break;
        case OP.ARC: {
            const flags = u[i + 7];
            const opts = { round: !!(flags & 1) };
            if (flags & 2) { opts.ramp = rampList[u[i + 8]]; opts.rampFrom = f[i + 9]; opts.rampTo = f[i + 10]; }
            cv.arc(f[i], f[i + 1], f[i + 2], f[i + 3], f[i + 4], f[i + 5], col(u[i + 6]), opts);
            i += 11; break;
        }
        case OP.LINE: cv.line(f[i], f[i + 1], f[i + 2], f[i + 3], f[i + 4], col(u[i + 5])); i += 6; break;
        case OP.QUAD: cv.quad([[f[i], f[i + 1]], [f[i + 2], f[i + 3]], [f[i + 4], f[i + 5]], [f[i + 6], f[i + 7]]], col(u[i + 8])); i += 9; break;
        case OP.TRIS: {
            const k = u[i++];
            // fill() 产生的同色同绕向三角形作为一个形状绘制，消除接缝。
            const tris = [];
            let one = k > 1 && !!cv.fillPolys, sgn = 0;
            for (let t = 0; one && t < k; t++) {
                const b = i + t * 9, q = [[f[b], f[b + 1]], [f[b + 3], f[b + 4]], [f[b + 6], f[b + 7]]];
                const ar = (q[1][0] - q[0][0]) * (q[2][1] - q[0][1]) - (q[1][1] - q[0][1]) * (q[2][0] - q[0][0]);
                const sg = ar > 1e-9 ? 1 : ar < -1e-9 ? -1 : 0;
                if (u[b + 2] !== u[i + 2] || u[b + 5] !== u[i + 2] || u[b + 8] !== u[i + 2] || (sg && sgn && sg !== sgn)) one = false;
                if (sg) sgn = sg;
                tris.push(q);
            }
            if (one) { cv.fillPolys(tris, col(u[i + 2])); i += k * 9; break; }
            for (let t = 0; t < k; t++) {
                const b = i + t * 9;
                cv.triangle([[f[b], f[b + 1]], [f[b + 3], f[b + 4]], [f[b + 6], f[b + 7]]], col(u[b + 2]));
            }
            i += k * 9; break;
        }
        case OP.GLYPHS: {
            const fo = atlasById(u[i]), c = col(u[i + 1]), k = u[i + 2]; i += 3;
            if (fo) for (let g = 0; g < k; g++) {
                const b = i + g * 8, gw = f[b + 6] - f[b + 4], gh = f[b + 7] - f[b + 5];
                cv._blit(fo, f[b + 4], f[b + 5], gw, gh, f[b], f[b + 1], f[b + 2] / gw, c);
            }
            i += k * 8; break;
        }
        case OP.LAYER: { const L = layerById.get(u[i]); if (L) cv.blit(softLayer(L), f[i + 1], f[i + 2]); i += 3; break; }
        case OP.IMAGE: {
            const im = imageById.get(u[i]);
            if (im && cv.drawImage) cv.drawImage(im.data, im.w, im.h, f[i + 2], f[i + 3], f[i + 4], f[i + 5], u[i + 1] >>> 16);
            i += 6; break;
        }
        case OP.VIDEO: i += 6; break;     // 软件路径不显示视频（mgu-render 独占的视频帧）。
        case OP.CLIP: clip = [f[i], f[i + 1], f[i + 2], f[i + 3]]; i += 4; break;     // 软件路径忽略该命令。
        case OP.NOCLIP: clip = null; break;
        case OP.ALPHA: alpha = f[i]; i += 1; break;
        case OP.XF: cv = f[i] > 0 ? NOP : real; i += 3; break;
        default: return real;
        }
    }
    void clip;
    return real;
}

module.exports = { triangulate, stripTris, Recorder, OP, pack, unpack, rampId, rampList, atlasId, atlasList, atlasById, makeLayer, dropLayer, layerById, play, softLayer, setImage, imageById };
