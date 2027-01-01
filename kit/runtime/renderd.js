'use strict';
/**
 * 应用与 mgu-renderd GPU 渲染器的连接。
 * RenderClient 在 ready 时设置位置，tick 时提交 Recorder 帧，以 show(true) 请求显示。帧用到的字体、色阶和图层每条连接只上传一次，遇重连或变更尺寸时重传。使用 file 时写入回放文件，可用 mgu-renderd --replay 播放。
 * opts.native 请求商店版 mgu-render/1，同一连接可声明触摸和抢占旋钮，X_STATE 表明页面是否显示。只回 READY 时继续使用上游协议。
 * 两种协议都支持像素图像（op 18），但布局不同：上游是 IMAGE(id, ver, x, y, w, h)，原生是 IMAGE(x, y, w, h, r, id)，
 * 上传消息编号也不同（上游 9、原生 10，数据为预乘 RGBA）。记录仍按上游格式生成，原生发送时在这里改写。
 */
const net = require('net');
const fs = require('fs');
const EventEmitter = require('events');
const rec = require('./record');
const OP = rec.OP;

// 优先连接商店的 mgu-render，其次试社区版 Socket，避免共存的旧渲染器先接管应用。
const SOCKETS = process.env.MGU_RENDERD_SOCKET ? [process.env.MGU_RENDERD_SOCKET] : ['/run/mgu-renderd/renderd.sock', '/run/mgu-render/render.sock'];
const SOCKET = SOCKETS[0];
const isSocket = (p) => { try { return fs.statSync(p).isSocket(); } catch (e) { return false; } };
const M = { HELLO: 1, PLACE: 2, SHOW: 3, ATLAS: 4, RAMP: 5, LAYER: 6, FRAME: 7, DROP_LAYER: 8, IMAGE: 9, GRAB: 10,
    VIDEO: 13, DROP_VIDEO: 14 };
const NATIVE_IMAGE = 10;   // mgu-render/1 的 IMAGE 消息（mgu-render 协议文档）
const E = { READY: 101, TICK: 102, ERROR: 103, STATS: 104, CCU: 105 };
// mgu-render 和 IterioDev mgu-renderd 的触摸协议，9 为 CLAIM，105 为 TOUCH，106 为 CLOSED。
const CLAIM = 9, TOUCH = 105, CLOSED = 106;
// mgu-render/1 的规范见 mgu-store native/mgu-render/PROTOCOL.md。
const X = { MODE: 0x4d520001, GRAB: 0x4d520002, READY: 0x4d520101, STATE: 0x4d520102, CCU: 0x4d520103 };
const X_MODE_LAYER = 1;

function msg(type, payload) {
    const len = payload ? payload.length : 0;
    const b = Buffer.allocUnsafe(8 + len + ((4 - (len & 3)) & 3));
    b.writeUInt32LE(type, 0); b.writeUInt32LE(b.length - 8, 4);
    if (len) payload.copy(b, 8);
    if (b.length > 8 + len) b.fill(0, 8 + len);
    return b;
}
function words(u32) { return Buffer.from(u32.buffer, u32.byteOffset, u32.byteLength); }

/**
 * 把 Recorder 记录里的上游 IMAGE 操作改写成 mgu-render/1 原生布局。
 * 上游：op 18, id, ver, x, y, w, h；原生：op 18, x, y, w, h, r, id（r 从 ver 高 16 位取出）。
 * 返回新数组（不改动记录器内部的数据，图层和帧可复用同一份记录）。
 */
function nativeImageOps(src) {
    const out = new Uint32Array(src.length);
    out.set(src);
    const fo = new Float32Array(out.buffer), fi = new Float32Array(src.buffer, src.byteOffset, src.length);
    let i = 0;
    while (i < src.length) {
        const op = src[i];
        let len;
        switch (op) {
        case OP.CLEAR: len = 2; break;
        case OP.RECT: len = 6; break;
        case OP.GRAD: len = 6 + src[i + 5] * 2; break;
        case OP.RRECT: len = 7; break;
        case OP.RSTROKE: len = 8; break;
        case OP.CARD: len = 7 + src[i + 6] * 2; break;
        case OP.RAMPRECT: len = 9; break;
        case OP.ARC: len = 12; break;
        case OP.LINE: len = 7; break;
        case OP.QUAD: len = 10; break;
        case OP.TRIS: len = 2 + src[i + 1] * 9; break;
        case OP.GLYPHS: len = 4 + src[i + 3] * 8; break;
        case OP.LAYER: len = 4; break;
        case OP.CLIP: len = 5; break;
        case OP.NOCLIP: len = 1; break;
        case OP.ALPHA: len = 2; break;
        case OP.XF: len = 4; break;
        case OP.IMAGE: {
            const id = src[i + 1], x = fi[i + 3], y = fi[i + 4], w = fi[i + 5], h = fi[i + 6], r = src[i + 2] >>> 16;
            out[i] = OP.IMAGE;
            fo[i + 1] = x; fo[i + 2] = y; fo[i + 3] = w; fo[i + 4] = h; fo[i + 5] = r; out[i + 6] = id;
            len = 7; break;
        }
        case OP.VIDEO: len = 7; break;
        default: return out;
        }
        i += len;
    }
    return out;
}

class RenderClient extends EventEmitter {
    constructor(appId, log, opts) {
        super();
        this.appId = appId;
        this.log = log || console;
        this.opts = opts || {};
        this.sock = null;
        this.connected = false;
        this.ready = false;
        this.screen = { w: 1920, h: 720 };
        this.placement = null;
        this.visible = false;
        this.inbuf = Buffer.alloc(0);
        this.sent = { atlas: new Set(), ramp: new Set(), layer: new Set(), image: new Map(), video: new Set() };
        this.videos = new Map();     // 视频标识 -> /dev/shm/mgu-video-<名称>，连接建立后发给渲染器。
        this.stats = null;
        this.waiting = false;        // 已提交一帧，尚未收到下一次 tick。
        this.retry = null;
        this.closed = false;
        this.fd = null;              // 文件输出。
        this.claimed = null;         // 本连接已发送的触摸范围 JSON，null 表示尚未发送。
        this.native = false;         // 收到 X_READY 后采用 mgu-render/1。
        this.info = null;            // X_READY 的能力包括 touch、controller、frontGate。
        this.area = null;            // X_READY 提供应用区域，单位为屏幕像素，null 表示未提供。
        this.onScreen = null;        // X_STATE 表示渲染器是否显示应用，null 表示未知。
    }

    /** 检查渲染器 Socket 是否存在。 */
    static available(path) { return path ? isSocket(path) : SOCKETS.some(isSocket); }

    connect() {
        if (this.opts.file) {
            this.fd = fs.openSync(this.opts.file, 'w');
            this.connected = this.ready = true;
            // 用 MGU_RENDERD_SCREEN 模拟其他车机分辨率，例如 2880x960 对应 iDrive 8。
            const m = /^(\d+)x(\d+)$/.exec(process.env.MGU_RENDERD_SCREEN || '');
            if (m) this.screen = { w: Number(m[1]), h: Number(m[2]) };
            // 模拟车机渲染器的触摸路由模式，Kit 接管屏幕，使用选项卡并隐藏按钮栏。
            this.touch = process.env.MGU_RENDERD_TOUCH !== '0';
            this._write(msg(M.HELLO, this._hello()));
            if (this.opts.native) { this.native = true; this._write(this._u32msg(X.MODE, [X_MODE_LAYER])); }
            setImmediate(() => this.emit('ready', this.screen));
            return this;
        }
        // 选择首个存在的 Socket。若无人监听则继续下一项。
        const list = this.opts.socket ? [this.opts.socket] : SOCKETS.filter(isSocket);
        if (!list.length) list.push(SOCKET);
        const path = list[(this.at || 0) % list.length];
        if (path !== this.path) { this.path = path; this.log.info('renderd: socket ' + path); }
        const s = net.createConnection(path);
        this.sock = s;
        s.on('connect', () => {
            this.connected = true;
            this._reset();
            this.inbuf = Buffer.alloc(0);   // 丢弃上一条连接没收全的消息。
            s.setNoDelay && s.setNoDelay(true);
            this.native = false; this.info = null; this.area = null; this.onScreen = null;
            this.claimed = null;
            this._write(msg(M.HELLO, this._hello()));
            // 上游渲染器在 READY 之前接受这些命令，READY 后再发送一次。
            if (this.placement) this._sendPlace();
            if (this.visible) this._write(this._u32msg(M.SHOW, [1]));
            if (this.grabbing && !this.opts.native) this._write(this._u32msg(M.GRAB, [1]));
        });
        s.on('data', (d) => this._data(d));
        s.on('error', (e) => {
            if (!this.connected) this.at = (this.at || 0) + 1;      // 下次重试下一个 Socket。
            if (!this.errLogged) { this.errLogged = true; this.log.warn('renderd: ' + e.message); }
        });
        s.on('close', () => {
            const was = this.ready;
            this.connected = this.ready = this.native = false; this.sock = null; this.waiting = false; this.onScreen = null;
            if (was) { this.log.warn('renderd: connection closed'); this.emit('close'); }
            if (!this.closed) this.retry = setTimeout(() => { this.retry = null; this.connect(); }, this.soon ? 0 : 3000);
            this.soon = false;
        });
        return this;
    }
    /**
     * 立即重连，通过 HELLO 和 READY 重新获取渲染器当前能力。
     */
    reconnect() {
        if (this.closed || !this.sock || !this.ready) return false;
        this.soon = true;
        this.sock.destroy();
        return true;
    }
    /**
     * 抢占后 HMI 忽略 iDrive 旋钮转动、按下和倾斜。BACK、MENU 和触摸仍有效。
     * 需要 HMI 的 mgu-inputgate.so。页面显示时每 0.5 秒续期，grab(false) 立即释放。
     */
    grab(on) {
        on = !!on;
        if (on === !!this.grabbing) return;
        this.grabbing = on;
        if (this.grabTimer) { clearInterval(this.grabTimer); this.grabTimer = null; }
        if (on) this.grabTimer = setInterval(() => { if (this.connected) this._sendGrab(1); }, 500);
        if (this.connected) this._sendGrab(on ? 1 : 0);
    }
    _sendGrab(on) {
        if (this.native) this._write(this._u32msg(X.GRAB, [on]));
        // 请求 mgu-render/1 后等待 READY 确认协议，上游的 GRAB 在原生协议中代表 IMAGE。
        else if (!this.opts.native || this.ready) this._write(this._u32msg(M.GRAB, [on]));
    }
    /** HELLO 传应用标识。启用 opts.native 时也附带请求的协议方言。 */
    _hello() {
        const id = Buffer.from(this.appId);
        return this.opts.native ? Buffer.concat([id, Buffer.from([0]), Buffer.from('proto=mgu-render/1')]) : id;
    }
    /**
     * 将逻辑矩形内的触摸以 touch 事件发给当前应用，阶段 1 为按下、2 为移动、3 为抬起。区域外操作交给 HMI，应用收到 closed。
     * 需要 READY 第四字段声明触摸支持。上游 CLAIM 与 IMAGE 或 GRAB 的编号冲突，mgu-render/1 则支持同连接声明触摸和旋钮抢占。
     */
    claim(rects) {
        if (!this.ready || !this.touch || (!this.native && (this.grabbing || this.sent.image.size))) return;
        const key = JSON.stringify(rects);
        if (key === this.claimed || (this.claimed === null && !rects.length)) return;
        const b = Buffer.alloc(4 + rects.length * 16);
        b.writeUInt32LE(rects.length, 0);
        rects.forEach((r, i) => ['x', 'y', 'w', 'h'].forEach((k, j) => b.writeFloatLE(r[k], 4 + i * 16 + j * 4)));
        this._write(msg(CLAIM, b));
        this.claimed = key;
    }
    close() {
        this.grab(false);
        this.closed = true;
        if (this.retry) clearTimeout(this.retry);
        if (this.sock) this.sock.destroy();
        if (this.fd !== null) { fs.closeSync(this.fd); this.fd = null; }
    }
    _reset() { this.sent.atlas.clear(); this.sent.ramp.clear(); this.sent.layer.clear(); this.sent.image.clear(); this.sent.video.clear(); this.waiting = false; }
    _write(b) {
        if (this.fd !== null) { fs.writeSync(this.fd, b); return true; }
        return this.sock && this.connected ? this.sock.write(b) : false;
    }
    /*
     * 按 IMAGE 消息大小复用已通过 Socket 传送的缓冲。DOOM 的 1920 × 504 大图若每帧复制两次，Node 8 回收不及时，应用可能因内存膨胀被终止。
     */
    _imageBuf(size) {
        const pool = this.imgPool || (this.imgPool = new Map());
        const free = this.fd !== null || !this.sock || this.sock.bufferSize === 0;
        let b = free ? pool.get(size) : null;
        if (!b) {
            b = Buffer.allocUnsafe(size);
            if (size >= 65536) {
                if (pool.size >= 4) pool.delete(pool.keys().next().value);
                pool.set(size, b);
            }
        }
        return b;
    }
    _u32msg(type, arr) { const u = new Uint32Array(arr); return msg(type, words(u)); }

    _data(d) {
        this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, d]) : d;
        while (this.inbuf.length >= 8) {
            const type = this.inbuf.readUInt32LE(0), len = this.inbuf.readUInt32LE(4);
            if (this.inbuf.length < 8 + len) break;
            const p = this.inbuf.slice(8, 8 + len);
            this.inbuf = this.inbuf.slice(8 + len);
            if (type === X.READY && p.length >= 12) {
                const caps = p.readUInt32LE(8);
                this.native = true;
                this.info = { touch: !!(caps & 1), controller: !!(caps & 2), frontGate: !!(caps & 4), video: !!(caps & 16) };
                // 嵌入区域之后报告 HMI 留给应用的区域，单位为屏幕像素。
                this.area = p.length >= 44 ? { x: p.readInt32LE(28), y: p.readInt32LE(32), w: p.readInt32LE(36), h: p.readInt32LE(40) } : null;
            } else if (type === E.READY) {
                this.ready = true; this.errLogged = false;
                this.screen = { w: p.readUInt32LE(4), h: p.readUInt32LE(8) };
                this.touch = p.length >= 16 && p.readUInt32LE(12) !== 0;
                this.log.info('renderd: connected, screen ' + this.screen.w + 'x' + this.screen.h +
                    (this.native ? ', mgu-render/1 ' + JSON.stringify(this.info) : this.opts.native ? ', upstream dialect (no mgu-render/1)' : ''));
                if (this.native) this._write(this._u32msg(X.MODE, [X_MODE_LAYER]));
                if (this.native) this._sendVideos();
                else if (this.grabbing && this.opts.native) this._write(this._u32msg(M.GRAB, [1]));
                this.emit('ready', this.screen);
                // ready 中设置位置后再发送 SHOW。先显示后定位或先显示后发 X_MODE，可能使开机后第一个应用显示空白。
                if (this.placement) this._sendPlace();
                if (this.visible) this._write(this._u32msg(M.SHOW, [1]));
                if (this.native && this.grabbing) this._sendGrab(1);
            } else if (this.native && type === X.STATE && p.length >= 12) {
                const on = !!p.readUInt32LE(4), front = !!p.readUInt32LE(8);
                if (on !== this.onScreen) this.log.info('renderd: ' + (on ? 'on screen' : 'not on screen') + (front ? '' : ' (not in front)'));
                this.onScreen = on;
                this.emit('state', { onScreen: on, front });
            } else if (this.native && type === X.CCU && p.length >= 5) {
                this.emit('ccu', {
                    frontSequenceNumberOperatingElement: p[0], frontRotaryEncoderOperation: p.readUInt16BE(1),
                    frontRotaryEncoderPushButton: p[3], frontRotaryEncoderDeflection: p[4],
                });
            } else if (type === E.TICK) {
                this.waiting = false;
                this.emit('tick', p.readUInt32LE(0), p.readUInt32LE(4));
            } else if ((this.claimed || this.native) && type === TOUCH && p.length >= 12) {
                this.emit('touch', p.readUInt32LE(0), p.readFloatLE(4), p.readFloatLE(8));
            } else if ((this.claimed || this.native) && type === CLOSED) {
                this.visible = false;
                this.emit('closed');
            } else if (!this.native && type === E.CCU && p.length >= 5) {
                // 已抢占旋钮时，接收 HMI 未处理的 FrontCCU 控制器事件。
                this.emit('ccu', {
                    frontSequenceNumberOperatingElement: p[0], frontRotaryEncoderOperation: p.readUInt16BE(1),
                    frontRotaryEncoderPushButton: p[3], frontRotaryEncoderDeflection: p[4],
                });
            } else if (type === E.STATS) {
                this.stats = { fps: p.readUInt32LE(0), avgUs: p.readUInt32LE(4), maxUs: p.readUInt32LE(8) };
                this.emit('stats', this.stats);
            } else if (type === E.ERROR) {
                this.log.warn('renderd error: ' + p.toString());
            }
        }
    }

    /**
     * 指定屏幕像素下的显示范围，内部逻辑坐标乘 scale 后平移 (ox, oy)。
     */
    place(pl) {
        const resize = !this.placement || pl.w !== this.placement.w || pl.h !== this.placement.h;
        if (this.placement && !resize && ['x', 'y', 'scale', 'ox', 'oy'].every((k) => pl[k] === this.placement[k])) return;
        const scaleChanged = this.placement && this.placement.scale !== pl.scale;
        this.placement = Object.assign({}, pl);
        // 尺寸变化会丢弃应用资源，比例变化只需重传按旧比例绘制的图层。
        if (resize) this._reset();
        else if (scaleChanged) { this.sent.layer.clear(); this.waiting = false; }
        if (this.ready) this._sendPlace();
    }
    _sendPlace() {
        const p = this.placement, b = Buffer.alloc(28);
        b.writeInt32LE(p.x | 0, 0); b.writeInt32LE(p.y | 0, 4); b.writeInt32LE(p.w | 0, 8); b.writeInt32LE(p.h | 0, 12);
        b.writeFloatLE(p.scale, 16); b.writeFloatLE(p.ox || 0, 20); b.writeFloatLE(p.oy || 0, 24);
        this._write(msg(M.PLACE, b));
    }
    show(on) {
        on = !!on;
        if (on === this.visible) return;
        this.visible = on;
        if (this.ready) this._write(this._u32msg(M.SHOW, [on ? 1 : 0]));
    }

    _ensureAtlas(id) {
        if (this.sent.atlas.has(id)) return;
        const f = rec.atlasById(id);
        if (!f) return;
        const head = Buffer.alloc(12);
        head.writeUInt32LE(id, 0); head.writeUInt32LE(f.atlasW, 4); head.writeUInt32LE(f.atlasH, 8);
        this._write(msg(M.ATLAS, Buffer.concat([head, f.alpha])));
        this.sent.atlas.add(id);
    }
    _ensureRamp(id) {
        if (this.sent.ramp.has(id)) return;
        const stops = rec.rampList[id];
        if (!stops) return;
        const u = new Uint32Array(2 + stops.length);
        u[0] = id; u[1] = stops.length;
        stops.forEach((c, i) => { u[2 + i] = rec.pack(c); });
        this._write(msg(M.RAMP, words(u)));
        this.sent.ramp.add(id);
    }
    _ensureRes(r) {
        if (r.atlases) r.atlases.forEach((id) => this._ensureAtlas(id));
        if (r.ramps) r.ramps.forEach((id) => this._ensureRamp(id));
        if (r.layersUsed || r.sublayers) (r.layersUsed || r.sublayers).forEach((id) => this._ensureLayer(id));
        if (r.images) r.images.forEach((id) => this._ensureImage(id));
        if (r.videos) r.videos.forEach((id) => this._ensureVideo(id));
    }
    /** 为视频标识登记帧文件（/dev/shm/mgu-video-<名称>）。传 null 取消登记。 */
    video(id, file) {
        if (!file) {
            if (this.videos.delete(id) && this.ready && this.native && this.info && this.info.video) this._write(this._u32msg(M.DROP_VIDEO, [id]));
            return;
        }
        this.videos.set(id, file);
        if (this.ready && this.native) this._ensureVideo(id);
    }
    _sendVideos() { this.videos.forEach((file, id) => this._ensureVideo(id)); }
    /** 向 mgu-render 声明视频帧文件；渲染器不报告视频能力时不发送，应用层会提示升级。 */
    _ensureVideo(id) {
        if (this.sent.video.has(id)) return;
        if (!this.native || !this.info || !this.info.video) {
            if (this.native && !this.vidWarned) { this.vidWarned = true; this.log.warn('renderd: the renderer has no video support (mgu-render >= 0.4.0 needed)'); }
            return;
        }
        const file = this.videos.get(id);
        if (!file) return;
        this._write(msg(M.VIDEO, Buffer.concat([words(new Uint32Array([id])), Buffer.from(file)])));
        this.sent.video.add(id);
    }
    /** 当前连接缺少图像的最新版本时上传。 */
    _ensureImage(id) {
        const im = rec.imageById.get(id);
        if (!im || !im.data) return;
        if (this.sent.image.get(id) === im.ver) return;
        const n = im.w * im.h * 4, b = this._imageBuf(8 + 12 + n);
        if (this.native) {
            if (im.w > 1024 || im.h > 1024 || im.w < 1 || im.h < 1) {
                if (!this.imgWarned) { this.imgWarned = true; this.log.warn('renderd: native images are limited to 1024 px (' + im.w + 'x' + im.h + ')'); }
                return;
            }
            b.writeUInt32LE(NATIVE_IMAGE, 0); b.writeUInt32LE(12 + n, 4);
            b.writeUInt32LE(id, 8); b.writeUInt32LE(im.w, 12); b.writeUInt32LE(im.h, 16);
            const s = im.data;
            for (let i = 0, j = 20; i < n; i += 4, j += 4) {
                const a = s[i + 3];
                if (a === 255) { b[j] = s[i]; b[j + 1] = s[i + 1]; b[j + 2] = s[i + 2]; }
                else if (!a) { b[j] = b[j + 1] = b[j + 2] = 0; }
                else { b[j] = (s[i] * a + 127) / 255 | 0; b[j + 1] = (s[i + 1] * a + 127) / 255 | 0; b[j + 2] = (s[i + 2] * a + 127) / 255 | 0; }
                b[j + 3] = a;
            }
        } else {
            b.writeUInt32LE(M.IMAGE, 0); b.writeUInt32LE(12 + n, 4);
            b.writeUInt32LE(id, 8); b.writeUInt32LE(im.w, 12); b.writeUInt32LE(im.h, 16);
            Buffer.from(im.data.buffer, im.data.byteOffset, n).copy(b, 20);
        }
        this._write(b);
        this.sent.image.set(id, im.ver);
    }
    _ensureLayer(id) {
        if (this.sent.layer.has(id)) return;
        const L = rec.layerById.get(id);
        if (!L) return;
        this._ensureRes(L);
        const head = Buffer.alloc(12);
        head.writeUInt32LE(id, 0); head.writeFloatLE(L.w, 4); head.writeFloatLE(L.h, 8);
        this._write(msg(M.LAYER, Buffer.concat([head, words(this.native ? nativeImageOps(L.words) : L.words)])));
        this.sent.layer.add(id);
    }
    dropLayer(id) {
        if (this.sent.layer.delete(id) && this.ready) this._write(this._u32msg(M.DROP_LAYER, [id]));
    }

    /** 发送 Recorder 记录的一帧，未连接时返回 false。 */
    frame(r) {
        if (!this.ready || !this.placement) return false;
        this._ensureRes(r);
        this.waiting = true;
        return this._write(msg(M.FRAME, words(this.native && r.images && r.images.size ? nativeImageOps(r.words()) : r.words())));
    }
}

module.exports = { RenderClient, SOCKET, SOCKETS, nativeImageOps };
