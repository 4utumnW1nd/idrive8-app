'use strict';
/**
 * 控制应用画面的显示位置和渲染路径。应用将 Recorder 中的一帧交给 ui.image(name, canvas)。
 * GPU 路径通过 mgu-renderd 将命令画到 HMI 应用区域上方，ctx.loop 按屏幕刷新节奏运行，最高 60 帧每秒。HMI 图像控件只需要一张纯背景图。软件路径将命令重放到 Canvas 后提交 PNG。
 * 全屏布局在 HMI 返回列右侧铺开，占用标题条的一部分作为应用名和选项卡，余下透明以显示系统状态。底部采用 48 像素窄按钮栏，标签对齐 HMI 下方按钮，焦点由 Focusable=3 的事件提示。标准布局保留原厂标题和按钮栏，仅渲染应用图像范围。
 * 支持触摸的渲染器可用 ctx.onTab(i) 处理标签点击，保留 HMI 自己的返回和状态区。mgu-render/1 全屏时 Kit 接管顶栏、页面、按钮栏与旋钮，设置和卡片作为覆盖面板绘制并处理拖动，旋钮左推返回。没有 chrome 的应用如 Doom 用上游协议。前台门控不允许显示时，将页面改画到 HMI 图像。
 */
const { Recorder, play } = require('./record');
const { Canvas } = require('./canvas');
const { RenderClient } = require('./renderd');
const G = require('./gauges');
const { drawCredit } = require('./credits');

// FrontCCU 的各方向短推和长推，DREHGEBER 枚举按数字传递。
const TILT = { 1: 'N', 2: 'N', 4: 'E', 5: 'E', 7: 'S', 8: 'S', 10: 'W', 11: 'W' };
const PAGE = { w: 1600, h: 520 };
// 仅用于翻页的底部按钮。
const PAGER = ['BTN_PAGE', 'BTN_PREV'];
// 无按钮栏页面与顶栏、屏幕底部之间的间隔。
const PAGE_GAP = 6;

/* 在车机实测的 1920 × 720 中控 HMI 几何参数。 */
const HMI7 = {
    screen: { w: 1920, h: 720 },
    img: { x: 124, y: 82, w: 1600, h: 520 },   // 画布页按钮栏从 x=132 开始。每项宽为文字宽加 180 像素。HMI 文字宽约为 40 像素 label 字体的 1.465 倍，实测下一页 412、上一页 507、设置 370 像素。
    btn: { x: 132, pad: 180, size: 40, k: 1.465 },
    left: 84,                                   // HMI 返回箭头列 x=0～84 保持透明。
    barTop: 596,                                // HMI 原生按钮栏的顶边线宽 2 像素，栏体从 y=600 开始。
    colEnd: 530,                                // HMI 主页及返回箭头的原生显示范围到此为止。
    headBg: '#000000',                          // HMI 标题和状态条。
    status: { x: 1340, h: 76 },                 // 右上角自通知到时钟的一组状态图标。
    volume: { x: 528, y: 448, w: 863, h: 238 }, // 照片实测音量条位置，误差约 1 像素，边缘宽 6 像素。
};
/*
 * iDrive 8 为 2880 × 960，由 X_READY 给出状态条下方的应用区，默认从 (0,76) 开始、大小 2880 × 764。应用区内不用给返回箭头和系统图标留空。默认值尚待实车测量。
 */
const HMI8 = Object.assign({}, HMI7, {
    screen: { w: 2880, h: 960 },
    area: { x: 0, y: 76, w: 2880, h: 764 },
    img: { x: 0, y: 76, w: 2880, h: 764 },
    left: 0,
    colEnd: 0,
    status: { x: 2880, h: 0 },
    volume: null,
});
/* 通过 Display._place 采用当前渲染器提供的屏幕几何数据。 */
const geometryFor = (scr) => (scr && scr.w === HMI8.screen.w && scr.h === HMI8.screen.h ? HMI8 : HMI7);
let HMI = HMI7;
/* 全屏布局使用覆盖整个屏幕的表面坐标。 */
const FULL = {
    headH: 80,                                  // 将标题绘制在 HMI 顶栏中。
    barH: 48,                                   // 1600 × 520 应用页的 y<38 选项卡移到顶栏，略缩左右留边，让页面主体可以放大。
    src: { x: 12, y: 38, w: 1576, h: 482 },
};
const LAYOUTS = ['full', 'standard'];
const CTL_RETRIES = 3, CTL_RETRY_MS = 30000;   // 通过 _ctlRetry 重连并重新申请旋钮。

// 等待 HMI 页面打开动画结束后再显示画面。
const SHOW_DELAY_MS = 350;

class Display {
    constructor(ui, log, spec, settings, themeFn) {
        this.ui = ui; this.log = log; this.spec = spec; this.settings = settings; this.theme = themeFn;
        this.gpu = null;
        this.state = null;                 // GPU 渲染器负责显示的首个画布页面。
        this.recorders = new Map();
        this.videoFiles = new Map();      // ctx.video 登记的视频帧文件，id -> /dev/shm/mgu-video-*。
        this.lastWords = null; this.lastSent = 0;
        this.pressed = null; this.pressedT = 0;   // 最近按下的底栏按钮，用于闪动效果。
        this.focused = null;                         // 当前旋钮焦点所在的底栏按钮。
        this.labels = {};                            // ui.text 修改过的底栏标签。
        this.barOff = 0;                             // HMI 按钮栏向左滚动的距离。
        this.tickHandlers = [];
        this.layoutHandlers = [];                    // 画面布局改变时调用 ctx.onLayout。
        this.bgShown = null;
        this.place = null;
        this.frames = 0; this.statT = Date.now();
        this.sheet = null;                           // openSheet 打开的覆盖页，见 sheet.js。
        this.ccuLast = null;                         // 缓存控制器上次的计数、按键和推向。
        this.ownHidden = new Set();                  // hideButton 声明在 Kit 控屏时省略的其他按钮。
        G.onConfirm(() => { this.lastWords = null; this.tickHandlers.forEach((fn) => fn()); });   // 破坏性操作进入二次确认或确认过期。
        const canvasScreens = (spec.screens || []).filter((s) => s.kind === 'canvas');
        this.screen = canvasScreens[0] || null;
        if (!this.screen) return;
        this.ui.onVisible((name, v) => {
            if (name === 'SETTINGS') { this._syncVisible(); if (!v) this._lost(); return; }
            if (name !== this.screen.name) return;
            if (v) this.barOff = 0;                   // HMI 重建页面。
            if (!v) this.closeSheet();
            this._syncVisible();
        });
        if (this.ui.onFocus) this.ui.onFocus((name) => { if (name === this.screen.name) { this._syncVisible(); this._lost(); } });
        settings.onChange((k) => {
            if (k === 'layout' || k === 'renderer') this.closeSheet();
            if (k === 'layout') { this._place(); this.lastWords = null; }
            if (k === 'theme') this.bgShown = null;
            if (k === 'renderer') this._mode();
        });
        this._mode();
        // 以焦点事件高亮窄栏按钮，按下时闪动。
        (this.screen.buttons || []).forEach((b) => {
            const c = ui.rhmi && ui.rhmi.getByName(b[0]);
            if (!c || !c.on) return;
            // 焦点变化后立刻重绘按钮栏，避免只在数据变化时刷新的应用停留在旧焦点。
            // 焦点到达当前页按钮说明弹窗已消失。若 HMI 未上报焦点恢复，此时恢复应用页面焦点。
            const inFront = () => { if (this.ui._setFocus) this.ui._setFocus(this.screen.name, true); };
            c.on('action', () => {
                inFront();
                this._syncVisible();            // HMI 收到按钮栏点击后，渲染器暂时隐藏应用。
                this.pressed = b[0]; this.pressedT = Date.now(); this._repaint();
                setTimeout(() => this._repaint(), 320);              // 按压高亮结束。
            });
            c.on('focus', (ev) => {
                if (!ev || typeof ev.value !== 'boolean') return;          // 只处理含行号的事件。
                if (ev.value) { inFront(); this.focused = b[0]; this.focusTab = null; this.focusKey = 'bar:' + b[0]; this._scroll(); } else if (this.focused === b[0]) this.focused = null;
                this._repaint();
            });
        });
    }

    /** 根据 renderer 设置开启或关闭 GPU，Socket 尚未出现时等待。 */
    _mode() {
        const want = (process.env.MGU_RENDERER || this.settings.get('renderer') || 'auto') !== 'software';
        if (this.poll) { clearInterval(this.poll); this.poll = null; }
        if (!want) {
            if (this.gpu) { this.gpu.show(false); this.gpu.close(); this.gpu = null; this.place = null; this._lost(); }
            this.log.info('display: software rendering (setting)');
            return;
        }
        if (this.gpu) return;
        const file = process.env.MGU_RENDERD_FILE;       // 测试时记录帧流，供 mgu-renderd --replay 使用。
        if (file || RenderClient.available()) { this._startGpu(file); return; }
        this.log.info('display: no mgu-renderd socket - software rendering until it appears');
        this.poll = setInterval(() => {
            if (RenderClient.available()) { clearInterval(this.poll); this.poll = null; this._startGpu(); }
        }, 5000);
    }

    _startGpu(file) {
        // 不绘制像素图像的应用启用 mgu-render/1，Doom 的 chrome 为 false。
        const native = this.screen.chrome !== false && process.env.MGU_RENDERD_PROTO !== 'upstream';
        const gpu = this.gpu = new RenderClient(this.spec.id, this.log, Object.assign({ native }, file ? { file } : {}));
        // ctx.video 可能早于 GPU 连接登记，连接建立后补发 VIDEO 消息。
        this.videoFiles.forEach((path, id) => gpu.video(id, path));
        gpu.on('ready', () => { if (this.gpu !== gpu) return; this._place(); this._syncVisible(); this._grab(); });
        gpu.on('tick', () => { if (this.gpu === gpu) { this.tickT = Date.now(); this.tickHandlers.forEach((fn) => fn()); } });
        gpu.on('close', () => { if (this.gpu === gpu) { clearTimeout(this.frontTimer); this.blocked = false; this._lost(); } });
        gpu.on('stats', (s) => { this.gpuStats = s; });
        // 前台门控确认应用在前台时 mgu-render/1 才显示。门控与页面状态不同步时先用 HMI 图像，例如遗留安装重复占用 RHMI UUID。
        gpu.on('state', (st) => {
            if (this.gpu !== gpu) return;
            clearTimeout(this.frontTimer);
            if (st.front) {
                this._ctlRetry(gpu);
                if (this.blocked) { this.blocked = false; this.log.info('display: renderer has the app in front again'); this.lastWords = null; this._syncVisible(); this._grab(); this._hmiBar(); }
                return;
            }
            this.frontTimer = setTimeout(() => {
                if (this.gpu !== gpu || gpu.onScreen || this.blocked || !this._shown()) return;
                this.blocked = true;
                this.log.warn('display: the renderer does not have this app in front while its screen shows - drawing in the HMI (journalctl -u mgu-render says why)');
                this.closeSheet();
                this._grab();
                this._lost();                       // 恢复显示 HMI 按钮栏。
            }, 1500);
        });
        gpu.on('ccu', (v) => { if (this.gpu !== gpu) return; if (this.onCcu && !this.own()) this.onCcu(v); else this._ccu(v); });
        gpu.on('touch', (phase, x, y) => { if (this.gpu === gpu) this._touch(phase, x, y); });
        // 点击 HMI 时若界面未离开本页，则恢复显示。
        gpu.on('closed', () => setTimeout(() => { if (this.gpu === gpu) this._syncVisible(); }, 700));
        G.onLayerDrop((id) => { if (this.gpu) this.gpu.dropLayer(id); });
        gpu.connect();
        if (this.grabbing) gpu.grab(true);
    }

    /**
     * 若应用连接时另一个渲染器占着旋钮，前台应用将收不到事件，例如商店打开期间更新应用。每 CTL_RETRY_MS 重连，最多 CTL_RETRIES 次。
     * iDrive 8 的商店渲染器不提供 iDrive 7 的旋钮门控，不做此重连，以免反复闪屏和重新上传资源。
     */
    _ctlRetry(gpu) {
        const now = Date.now();
        if (geometryFor(gpu.screen) !== HMI7) return;
        if (!gpu.native || !gpu.info || gpu.info.controller || !this.ownable() || (this.ctlTries || 0) >= CTL_RETRIES || now - (this.ctlTryT || 0) < CTL_RETRY_MS) return;
        this.ctlTries = (this.ctlTries || 0) + 1; this.ctlTryT = now;
        if (gpu.reconnect()) this.log.info('display: in front without the controller, connecting to the renderer again (' + this.ctlTries + '/' + CTL_RETRIES + ')');
    }

    /** 在启用时接管 iDrive 旋钮，需 GPU 渲染器和 mgu-inputgate.so。 */
    grab(on) {
        this.grabbing = !!on;
        this._grab();
    }
    /** 应用显式请求 grab，或 Kit 控屏且 HMI 有旋钮门控时，判定已接管。 */
    _grab() {
        if (!this.gpu) return;
        const gate = !this.gpu.native || !this.gpu.info || this.gpu.info.controller;
        this.gpu.grab(this.grabbing || (this.own() && gate && !process.env.MGU_NO_GRAB));
    }

    /** 全屏并使用带触摸的 mgu-render/1 时，由 Kit 控屏。 */
    own() { return !!(this.gpu && this.gpu.ready && !this.blocked && this.gpu.native && this.gpu.touch && this.place && this.place.full); }
    /** 供布局阶段判断 own()，避免依赖尚未算出的按钮栏高度。 */
    ownable() {
        const g = this.gpu;
        const h = geometryFor(g && g.screen);
        return !!(g && g.ready && g.native && g.touch && this.layout() === 'full' && g.screen.w === h.screen.w && g.screen.h === h.screen.h);
    }
    /** Kit 控屏且应用有设置按钮时，在顶栏最后加入设置选项卡。 */
    hasSettings() { return !!(this.screen && (this.screen.buttons || []).some((b) => b[0] === 'BTN_SETTINGS')); }
    /** 返回应用页和设置页组成的顶栏标签、选中项和状态标签。 */
    _tabList() {
        // "head": false 隐藏顶栏后，顶栏选项卡既不可见，也不参与旋钮/触摸。
        if (!this.headH()) return { tabs: [], sel: -1, badges: [], settings: -1 };
        const base = this.tabInfo || { tabs: [], sel: -1, badges: [] };
        const tabs = (base.tabs || []).slice();
        const settings = this.own() && this.hasSettings() ? tabs.push('Settings') - 1 : -1;
        const sel = this.sheet && this.sheet.settings ? settings : this.sheet ? -1 : base.sel;
        return { tabs, sel, badges: base.badges || [], settings };
    }
    /** 打开索引 i 对应的应用页或设置。 */
    _openTab(i) {
        const tl = this._tabList();
        if (i === tl.settings) { if (!(this.sheet && this.sheet.settings)) this._click('BTN_SETTINGS'); return; }
        const closed = !!this.sheet;
        this.closeSheet();
        if (this.onTab) try { Promise.resolve(this.onTab(i, closed)).catch((e) => this.log.error('tab', e)); } catch (e) { this.log.error('tab', e); }
    }
    /**
     * 旋钮按顶栏、页面控件、底栏排序。可滚动的页面增加一个焦点位置。cv.scroll 有 y 和 bar 时，将列表焦点插在 y 上方的控件之后。
     */
    _ring() {
        const tl = this._tabList();
        const tabs = tl.tabs.length > 1 || tl.settings >= 0 ? tl.tabs.map((x, i) => ({ k: 'tab:' + i, tab: i })) : [];
        const scroll = this.pageScroll && this.onScroll ? [{ k: 'scroll', scroll: true }] : [];
        const tgts = (this.pageTargets || []).map((q) => ({ k: 'tgt:' + q.key, tgt: q }));
        const top = this.pageScroll && this.pageScroll.y != null ? this.pageScroll.y : -Infinity;
        const over = tgts.filter((p) => p.tgt.y + p.tgt.h <= top);
        // 没有按钮栏（bar=false 或按钮已全部移到页面）时不把隐藏的底栏按钮放进旋钮焦点序列。
        const bar = this.barH() ? this.buttons().map((b) => ({ k: 'bar:' + b.id, bar: b.id })) : [];
        return tabs.concat(over, scroll, tgts.filter((p) => over.indexOf(p) < 0), bar);
    }
    /** 旋钮左推按 HMI 返回键的行为关闭当前页面。 */
    _back() {
        this.log.info('display: back (controller pushed left)');
        Promise.resolve(this.ui.close(this.screen.name)).catch((e) => this.log.warn('back: ' + e));
    }
    /** 判断能否显示覆盖面板，否则使用 HMI 原生页面。 */
    canSheet() { return this.own() && this.active(); }

    /** 将 sheet.js 面板绘制在页面上方直至关闭，不能打开时返回 false。 */
    openSheet(sheet) {
        if (!this.canSheet()) return false;
        if (!this.sheet) this.saved = this.app;          // 保留应用最近一帧，面板关闭时恢复。
        this.sheetHead = false;
        this.sheet = sheet;
        if (!this.sheetTimer) this.sheetTimer = setInterval(() => this._paintSheet(), 33);   // 滚动惯性过渡。
        this._paintSheet();
        return true;
    }
    closeSheet() {
        if (!this.sheet) return;
        const sh = this.sheet;
        this.sheet = null; this.sheetTargets = null; this.sheetHead = false; this.sheetFit = null;
        if (this.sheetTimer) { clearInterval(this.sheetTimer); this.sheetTimer = null; }
        if (this.saved) { this.app = this.saved; this.saved = null; }
        this.lastWords = null;
        this._repaint();
        this.tickHandlers.forEach((fn) => fn());         // 等待应用绘制下一帧。
        if (sh.onClose) try { sh.onClose(); } catch (e) { this.log.error(e); }
    }
    /** 执行面板 press、back 或触摸 act 回调，并处理其返回值。 */
    _sheetResult(fn) {
        let res;
        try { res = fn(); } catch (e) { res = Promise.reject(e); }
        Promise.resolve(res).then((v) => { if (v === 'close') this.closeSheet(); else this._paintSheet(); })
            .catch((e) => { this.log.error('sheet', e); this._paintSheet(); });
    }
    _paintSheet() {
        if (!this.sheet) return;
        if (!this.active() || !this.place.full) return;
        const L = this.last;
        if (!L) return;
        // 应用自定义 fullSrc 后，内容框比例可能不同于 1600×520 的默认页面。覆盖面板仍按
        // sheet.js 的 1600×520 布局绘制，因此单独缩放到顶栏与底栏（若存在）之间的可见区域。
        const fit = this._sheetFit();
        const sc = fit ? fit.s : this.place.scale;
        const r = this.sheetRec && this.sheetRec.textScale === sc ? this.sheetRec : (this.sheetRec = new Recorder(PAGE.w, PAGE.h, { textScale: sc }));
        r.reset();
        r.extra = this.place.extra || 0;
        let targets = [];
        try { targets = this.sheet.draw(r, this.theme()) || []; } catch (e) { this.log.error('sheet draw', e); }
        this.sheetTargets = targets;
        this.sheetFit = fit;
        // 覆盖面板保留应用标签，点击标签离开面板进入对应页面。
        this.app = {
            name: L.name, softImage: L.softImage, w: r.w, h: r.h, textScale: sc, words: new Uint32Array(r.words()),
            atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), videos: new Set(r.videos || []),
            tabs: this.tabInfo || { tabs: [], sel: -1, badges: [] }, reaches: r.extraUsed, sheetFit: fit,
        };
        this._send(L.name, this._compose(), L.softImage, false);
        this._claimTabs(this.chromeRec.tabRects, null);
    }

    /** 覆盖面板专用的放置参数：把 1600×520 页面等比放进顶栏下方、底栏上方的区域。 */
    _sheetFit() {
        const pl = this.place;
        if (!pl || !pl.full || !this.screen || !this.screen.fullSrc) return null;
        const ah = pl.h - this.headH() - this.barH();
        const s = Math.floor(Math.min(pl.w / PAGE.w, ah / PAGE.h) * 1000) / 1000;
        if (!(s > 0)) return null;
        return {
            s: s,
            ox: Math.round((pl.w - PAGE.w * s) / 2),
            oy: this.headH() + Math.round((ah - PAGE.h * s) / 2),
        };
    }

    /** 模拟原生按键行为调用底栏按钮 id。 */
    _click(id) {
        const c = this.ui.rhmi && this.ui.rhmi.getByName(id);
        if (!c || !c.emit) return;
        if (this.sheet && !this.sheet.keepOnBar) this.closeSheet();
        c.emit('action', {});
    }
    /** 打开设置：复用 BTN_SETTINGS 的处理器（Kit 控屏时为设置面板，否则走 HMI 设置页）。 */
    openSettings() { this._click('BTN_SETTINGS'); }

    /** 接收渲染器转发的旋钮旋转、按下和方向推送。 */
    _ccu(v) {
        const k = Number(v.frontRotaryEncoderOperation), pb = Number(v.frontRotaryEncoderPushButton), df = Number(v.frontRotaryEncoderDeflection);
        const L = this.ccuLast;
        this.ccuLast = { k, pb, df };
        if (pb === 15 && df === 15) return;              // 控制器事件通道不可用。
        let d = L ? ((k - L.k + 32768) & 0xffff) - 32768 : 0;
        if (Math.abs(d) > 64) d = 0;                     // 识别计数器重置。
        const down = (x) => x === 1 || x === 2;
        const press = down(pb) && !(L && down(L.pb));
        const tilt = TILT[df] && !(L && TILT[L.df] === TILT[df]) ? TILT[df] : null;
        const tl = this._tabList(), here = Math.max(0, tl.sel >= 0 ? tl.sel : tl.settings);
        if (this.sheet) {
            // 面板内向上推到顶栏，可转动并按下选项卡，向下推回面板。
            if (tilt === 'N' && !this.sheetHead && tl.tabs.length && (!this.sheet.top || this.sheet.top())) { this.sheetHead = true; this._focus({ k: 'tab:' + here, tab: here }); this._paintSheet(); return; }
            if (!this.sheetHead && (tilt === 'N' || tilt === 'S')) { this.sheet.move(tilt === 'N' ? -1 : 1); this._paintSheet(); return; }
            if (this.sheetHead) {
                if (tilt === 'S') { this.sheetHead = false; this._focus(null); this._paintSheet(); return; }
                if (tilt === 'E' || tilt === 'W') d = tilt === 'E' ? 1 : -1;
                if (d) { const i = Math.max(0, Math.min(tl.tabs.length - 1, (this.focusTab != null ? this.focusTab : here) + d)); this._focus({ k: 'tab:' + i, tab: i }); this._paintSheet(); }
                if (press && this.focusTab != null) { this.sheetHead = false; this._openTab(this.focusTab); }
                return;
            }
            if (d) { this.sheet.move(d); this._paintSheet(); }
            if (press) this._sheetResult(() => this.sheet.press());
            if (tilt === 'W') this._sheetResult(() => this.sheet.back());
            return;
        }
        // 向四个方向推到该方向最近的目标。左侧无目标时返回上一页。
        if (tilt) {
            const to = this._toward(tilt, here);
            if (to) { this._focus(to); this._repaint(); } else if (tilt === 'W') this._back();
            return;
        }
        // 将顶栏选项卡、页面按钮和行及底栏按钮排成旋钮焦点序列。
        const ring = this._ring();
        let i = ring.findIndex((p) => p.k === this.focusKey);
        if (d && i >= 0 && ring[i].scroll && this._scrollBy(d * 70)) return;
        if (d && ring.length) {
            // 第一次旋转落在当前页面对应的焦点，找不到时选首个。
            const sel = this._tabList().sel;
            i = i < 0 ? Math.max(0, ring.findIndex((p) => p.tab === sel)) : Math.max(0, Math.min(ring.length - 1, i + d));
            this._focus(ring[i]);
            this._repaint();
        }
        if (press && i >= 0) {
            const p = ring[i];
            if (p.tab != null) this._openTab(p.tab);
            else if (p.tgt) { try { Promise.resolve(p.tgt.run()).catch((e) => this.log.error('target', e)); } catch (e) { this.log.error('target', e); } this.pressed = p.k; this.pressedT = Date.now(); this._repaint(); }
            else if (p.bar) this._click(p.bar);
        }
    }
    /** 让 ctx.onScroll 滚动 dy 逻辑像素，已到该方向尽头时返回 false。 */
    _scrollBy(dy) {
        let moved = false;
        try { moved = !!this.onScroll(dy); } catch (e) { this.log.error('scroll', e); }
        if (moved) this.tickHandlers.forEach((fn) => fn());
        return moved;
    }
    /** 获取焦点位置 p 的屏幕表面像素矩形。 */
    _rectOf(p) {
        const pl = this.place, k = pl.scale;
        if (p.tab != null) return ((this.chromeRec && this.chromeRec.tabRects) || []).find((q) => q.i === p.tab) || null;
        if (p.tgt) return { x: p.tgt.x * k + pl.ox, y: p.tgt.y * k + pl.oy, w: p.tgt.w * k, h: p.tgt.h * k };
        if (p.bar) { const b = this.buttons().find((q) => q.id === p.bar); return b ? { x: b.x - this.barOff - pl.x, y: pl.h - this.barH(), w: b.w, h: this.barH() } : null; }
        if (p.scroll) { const hx = HMI.left - pl.x; return { x: hx, y: this.headH(), w: pl.w - hx, h: pl.h - this.barH() - this.headH() }; }
        return null;
    }
    /**
     * 以控件中心点计算方向内最近的目标，侧向距离按两倍计，dir 可为 N、S、E、W。尚无焦点时取本页选项卡，向左则返回空。
     */
    _toward(dir, here) {
        const ring = this._ring().filter((p) => !p.scroll || this.focusKey === 'scroll');
        const cur = ring.find((p) => p.k === this.focusKey), cr = cur && this._rectOf(cur);
        if (!cr) return dir === 'W' ? null : ring.find((p) => p.tab === here) || ring[0] || null;
        const cx = cr.x + cr.w / 2, cy = cr.y + cr.h / 2;
        let best = null, score = Infinity;
        ring.forEach((p) => {
            if (p === cur || p.scroll) return;
            const r = this._rectOf(p);
            if (!r) return;
            const dx = r.x + r.w / 2 - cx, dy = r.y + r.h / 2 - cy;
            const ahead = dir === 'E' ? dx : dir === 'W' ? -dx : dir === 'S' ? dy : -dy, side = dir === 'E' || dir === 'W' ? Math.abs(dy) : Math.abs(dx);
            if (ahead <= 4) return;
            const sc = ahead + 2 * side;
            if (sc < score) { score = sc; best = p; }
        });
        return best;
    }
    /** 将旋钮焦点放在位置 p，null 表示取消。 */
    _focus(p) {
        this.focusKey = p ? p.k : null;
        this.focusTab = p && p.tab != null ? p.tab : null;
        this.focused = p && p.bar ? p.bar : null;
        if (this.focused) this._scroll();
    }

    /**
     * 触摸坐标为逻辑像素。同一目标按下和抬起才算点击。点击选项卡可翻页，Kit 控屏时还可触发底栏、面板控件和 ctx.onTap。
     */
    _touch(phase, x, y) {
        const inside = (r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
        // ctx.onTouch 可接管完整手势，例如拖动滑块。后续移动和抬起也发送给它，不再触发点击和滚动。
        if (this.own() && this.onTouch && !this.sheet && (phase === 1 || this.touchTaken)) {
            if (phase === 1) {
                let took = false;
                try { took = !!this.onTouch(1, x, y); } catch (e) { this.log.error('touch', e); }
                this.touchTaken = took;
                if (took) { this.ownDown = null; this.downAt = null; return; }
            } else {
                try { this.onTouch(phase, x, y); } catch (e) { this.log.error('touch', e); }
                if (phase === 3) this.touchTaken = false;
                return;
            }
        }
        if (this.own()) {
            const pl = this.place, sx = x * pl.scale + pl.ox, sy = y * pl.scale + pl.oy;
            // 覆盖面板可能按自己的 fit 缩放（fullSrc 页面），把应用逻辑坐标换算到面板逻辑坐标。
            const sf = this.sheet && this.sheetFit;
            const sheetAt = (r) => {
                if (!sf) return inside(r);
                const qx = (sx - sf.ox) / sf.s, qy = (sy - sf.oy) / sf.s;
                return qx >= r.x && qx < r.x + r.w && qy >= r.y && qy < r.y + r.h;
            };
            const bar = sy >= pl.h - this.barH() ? this.buttons().find((b) => sx >= b.x - this.barOff - pl.x && sx < b.x - this.barOff - pl.x + b.w) : null;
            // 覆盖面板打开时，包括设置在内的顶栏选项卡仍可用。
            const tab = !bar && (this.tabs || []).find(inside);
            const tgt = !bar && !tab && !this.sheet ? (this.pageTargets || []).find(inside) : null;
            const key = bar ? 'bar:' + bar.id : tab ? 'tab:' + tab.i : tgt ? 'tgt:' + tgt.key : this.sheet ? 'sheet:' + (this.sheetTargets || []).findIndex(sheetAt) : null;
            if (phase === 3 && this.dragging && !this.sheet) { this.dragging = false; this.ownDown = null; return; }
            if (phase === 3 && !this.dragging && key && key === this.ownDown && (tab || tgt)) {
                this.ownDown = null;
                if (tab) this._openTab(tab.i);
                else {
                    this.pressed = key; this.pressedT = Date.now(); this._repaint();
                    setTimeout(() => this._repaint(), 320);
                    try { Promise.resolve(tgt.run()).catch((e) => this.log.error('target', e)); } catch (e) { this.log.error('target', e); }
                }
                return;
            }
            // 手指拖动面板时滚动列表，不再当点击处理。
            if (phase === 1) { this.ownDown = key; this.downAt = { x, y }; this.lastY = y; this.dragging = false; } else if (phase === 2) {
                if (!this.sheet && this.pageScroll && this.onScroll && !bar && !tab && this.downAt) {
                    if (!this.dragging && Math.abs(y - this.downAt.y) > 14) this.dragging = true;
                    if (this.dragging) this._scrollBy(this.lastY - y);
                }
                if (this.sheet && this.sheet.scroll && !bar && this.downAt) {
                    if (!this.dragging && Math.abs(y - this.downAt.y) > 14) this.dragging = true;
                    if (this.dragging) { this.sheet.scroll((this.lastY - y) * (sf ? pl.scale / sf.s : 1)); this._paintSheet(); }
                }
                this.lastY = y;
            } else if (phase === 3) {
                const was = this.ownDown;
                this.ownDown = null;
                if (this.dragging) { this.dragging = false; if (this.sheet && this.sheet.release) this.sheet.release(); return; }
                if (bar && was === key) { this._click(bar.id); return; }
                if (this.sheet) {
                    const i = (this.sheetTargets || []).findIndex(sheetAt);
                    if (i >= 0 && was === key) this._sheetResult(() => this.sheetTargets[i].act());
                    return;
                }
                if (was && was.indexOf('bar:') === 0) return;
            }
            if (bar || this.sheet || tab || tgt) return;
        }
        const at = (this.tabs || []).find(inside);
        if (!at && this.onTap && this.own() && phase === 3 && this.downAt && Math.abs(x - this.downAt.x) < 30 && Math.abs(y - this.downAt.y) < 30) {
            Promise.resolve().then(() => this.onTap(x, y)).catch((e) => this.log.error('tap', e));
        }
        if (phase === 1) this.tabDown = at ? at.i : -1;
        else if (phase === 3) {
            const i = this.tabDown;
            this.tabDown = -1;
            if (at && at.i === i && this.onTab) Promise.resolve().then(() => this.onTab(i)).catch((e) => this.log.error('tab', e));
        }
    }

    /** 最近一帧的标签矩形，页面用逻辑像素，顶栏用表面像素。 */
    _claimTabs(rects, r) {
        const pl = this.place;
        const logical = (q) => (r ? q : { i: q.i, x: (q.x - pl.ox) / pl.scale, y: (q.y - pl.oy) / pl.scale, w: q.w / pl.scale, h: q.h / pl.scale });
        this.tabs = (rects || []).map(logical);
        const W = pl.w, hx = HMI.left - pl.x, by = pl.h - this.barH();
        // iDrive 7 的触摸顶栏到 HMI 状态区为止。iDrive 8 应用范围没有原生状态区，整行都由应用接收，防止 mgu-render 按 HMI 点击隐藏页面。
        const he = HMI.status.h ? this.headEnd : W;
        if (this.own()) {
            // 为顶栏、应用页及窄栏申请触摸，保留原生返回列和状态区。
            this.gpu.claim([{ x: hx, y: 0, w: he - hx, h: this.headH() }, { x: hx, y: this.headH(), w: W - hx, h: pl.h - this.headH() }].map(logical));
            return;
        }
        if (!this.onTab || this.tabs.length < 2) { this.gpu.claim([]); return; }
        this.gpu.claim(r ? [{ x: 0, y: 0, w: r.w, h: r.h }]
            : [{ x: hx, y: 0, w: he - hx, h: this.headH() }, { x: hx, y: this.headH(), w: W - hx, h: by - this.headH() }].map(logical));
    }

    /** GPU 关闭或失联后恢复 HMI 自己的图像，并立即提交一帧。 */
    _lost() {
        this.lastWords = null; this.bgShown = null;
        this.ui._invalidate && this.ui._invalidate();
        // 若 HMI 还只有纯色背景，立即补画最后一帧，避免仅按变化重绘的应用空白。Kit 控屏时若只是原生弹窗覆盖，则保持纯底，弹窗关闭后恢复 GPU 图层。
        const L = this.last;
        if (L && !this.active() && this.ui.isVisible(this.screen.name)) {
            const plain = this.ownable() && !this.blocked;
            const cv = new Canvas(L.w, L.h);
            if (plain) cv.clear(this.theme().bg); else play(L.frame.words(), cv);
            Promise.resolve(L.softImage(L.name, cv)).catch(() => {});
        }
        this._hmiBar();
        this.tickHandlers.forEach((fn) => fn());
        this.layoutKey = null;
        this._layoutChanged();
    }

    /**
     * Kit 控屏时隐藏 HMI 自有按钮，防止它们在弹窗周边露出。其他显示路径继续显示。
     */
    _hmiBar() {
        const hide = this.ownable() && !this.blocked;
        if (this.hmiBarHidden === hide) return;
        this.hmiBarHidden = hide;
        (this.screen.buttons || []).forEach((b) => { if (this.ui.visible) this.ui.visible(b[0], !hide); });
    }

    layout() {
        const v = this.settings.get('layout') || 'full';
        return LAYOUTS.indexOf(v) >= 0 ? v : 'full';
    }

    /** iDrive 8 优先使用 X_READY 上报且合理的应用区，否则使用 h.area。 */
    _area(h) {
        const a = this.gpu && this.gpu.area;
        return a && a.w >= 1000 && a.h >= 400 && a.x >= 0 && a.y >= 0 && a.x + a.w <= h.screen.w && a.y + a.h <= h.screen.h ? a : h.area;
    }

    /** 计算当前布局的渲染器位置。 */
    _place() {
        if (!this.gpu || !this.gpu.ready) return;
        const scr = this.gpu.screen, v = this.layout();
        HMI = geometryFor(scr);
        let pl;
        // iDrive 8 仅使用全屏布局，没有与 iDrive 7 相同尺寸的 HMI 页面框。
        if ((v === 'standard' && HMI === HMI7) || scr.w !== HMI.screen.w || scr.h !== HMI.screen.h) {
            pl = { x: HMI7.img.x, y: HMI7.img.y, w: HMI7.img.w, h: HMI7.img.h, scale: 1, ox: 0, oy: 0, full: false };
        } else {
            // iDrive 7 表面覆盖全屏以挡住返回列下的原生按钮栏，内容放在返回列右侧。iDrive 8 使用状态条下的区域。
            const a = HMI.area ? this._area(HMI) : { x: 0, y: 0, w: scr.w, h: scr.h };
            const w = a.w - HMI.left, h = a.h;
            // 应用可在 screens[].fullSrc 声明自己的逻辑内容框（例如 ID8 上更宽、更矮的页面），
            // 否则沿用 1600×520 页面的 1576×482 内容框。
            const own = this.screen && this.screen.fullSrc;
            const src = own && own.w > 0 && own.h > 0 ? own : FULL.src;
            const ah = h - this.headH() - this.barH();
            const s = Math.floor(Math.min(w / src.w, ah / src.h) * 1000) / 1000;
            pl = {
                x: a.x, y: a.y, w: a.w, h, full: true, id8: HMI === HMI8,
                scale: s,
                ox: HMI.left + Math.round((w - src.w * s) / 2 - src.x * s),
                oy: Math.round(this.headH() + (ah - src.h * s) / 2 - src.y * s),
            };
            // 无窄栏时，若页面读取了 Recorder 的 extra（如可延伸卡片或覆盖面板），从原位置延伸到底部。否则页面居中，_reach 按帧决定。
            const spare = ah - 2 * PAGE_GAP - src.h * s;
            if (!this.barH() && spare > 0) {
                const top = Math.round(this.headH() + PAGE_GAP - src.y * s);
                if (this.screen && this.screen.chrome === false) {
                    // 应用自行画全屏时，页面从顶部开始。
                    pl.oy = top;
                    pl.extra = Math.floor(spare / s);
                } else {
                    pl.oyMid = pl.oy;
                    pl.oyTop = Math.max(top, Math.round(this.headH() + (ah - FULL.barH - src.h * s) / 2 - src.y * s));
                    pl.extra = Math.floor((h - PAGE_GAP - pl.oyTop) / s - PAGE.h);
                    if (this.reaches) pl.oy = pl.oyTop;     // 恢复上一帧的放置方式，应用也可通过 r.place 按屏幕像素作画。
                }
            }
        }
        this.place = pl;
        this.gpu.place(pl);
        this._grab();
        this._hmiBar();
        this.recorders.clear();             // 字体实际字号跟随缩放比例。
        this.app = null; this.outRec = null;
        this.lastWords = null;              // 位置或资源存储变化时需要重发帧，即使上一帧内容相同。
        this.log.info('display: renderer placement ' + JSON.stringify(pl) + ' (layout ' + v + ')');
        // 仅处理实际变化。hideButton 每隐藏一个按钮都会请求重新布局。
        const key = JSON.stringify([pl, this.own(), this.screen ? this.buttons().map((b) => b.id) : []]);
        if (key !== this.layoutKey) { this.layoutKey = key; this._layoutChanged(); }
    }
    /** 布局变化会令旧帧的栏、标题或位置失效，通知按变化绘制的应用重画。 */
    _layoutChanged() { this.layoutHandlers.forEach((fn) => { try { fn(); } catch (e) { this.log.error('layout', e); } }); }

    /** 无按钮栏时，读取了额外高度的页面扩展到底部，其余垂直居中。 */
    _reach(reaches) {
        const pl = this.place;
        if (!pl || pl.oyTop == null) return;
        const oy = reaches ? pl.oyTop : pl.oyMid;
        if (pl.oy === oy) return;
        pl.oy = oy;
        this.gpu.place(pl);                 // 缩放比例相同，渲染器可复用现有资源。
        this.lastWords = null;              // 下一帧会绘制到更新后的 oy。
    }

    /**
     * HMI 显示音量条时不抢焦点，条在渲染器表面下。将对应区域透明 ms 毫秒，其他画面继续显示，覆盖面板也适用。
     */
    peekVolume(ms) {
        if (!HMI.volume || !this.active() || !this.place.full || !this.app) return false;
        clearTimeout(this.peekTimer);
        this.peekTimer = setTimeout(() => { this.peeking = false; this._repaint(); }, ms);
        if (!this.peeking) { this.peeking = true; this._repaint(); }
        return true;
    }

    /** 检查页面是否显示且未被原生弹窗遮挡。 */
    _shown() {
        // 软件或其他渲染器路径下，HMI 设置页覆盖应用图像。
        return this.ui.isVisible(this.screen.name) && !this.ui.isVisible('SETTINGS') && (!this.ui.hasFocus || this.ui.hasFocus(this.screen.name));
    }

    _syncVisible() {
        if (!this.gpu) return;
        const on = this._shown();
        if (!on && this.showTimer) { clearTimeout(this.showTimer); this.showTimer = null; }
        if (on && !this.gpu.visible) {
            // 等 HMI 打开页面的缩放或滑动动画结束再显示，避免应用画面短暂错位或放大。
            if (!this.showTimer) {
                this.showTimer = setTimeout(() => {
                    this.showTimer = null;
                    if (!this.gpu || this.gpu.visible || !this._shown()) return;
                    this.shownT = Date.now(); this.softDone = false;
                    this.gpu.show(true);
                    this.lastWords = null;
                }, SHOW_DELAY_MS);
            }
            return;
        }
        this.gpu.show(on);
        if (on) this.lastWords = null;
    }

    /** 判断 GPU 路径当前是否可用。 */
    active(stateName) {
        return !!(this.gpu && this.gpu.ready && this.place && !this.blocked && (!stateName || stateName === this.screen.name) && this._shown());
    }

    /** 返回用于画一帧的可复用 Recorder。 */
    canvas(w, h) {
        const scale = this.active() ? this.place.scale : 1;
        const key = w + 'x' + h + '@' + scale;
        let r = this.recorders.get(key);
        if (!r) { r = new Recorder(w, h, { textScale: scale }); this.recorders.set(key, r); }
        r.reset();
        r.tabRects = null;
        // 全屏时 G.frame 把标签交给顶栏统一绘制。
        r.chrome = this.active() && this.place.full && this.screen.chrome !== false ? { tabs: null } : null;
        // 保存帧在屏幕上的位置，供使用屏幕像素绘制的应用通过 r.xf 取用。
        r.place = this.active() ? this.place : null;
        // Kit 接管后，页面中的 G.button 可代替按钮栏的原按钮。
        r.own = this.own() && this.active();
        r.extra = r.own && this.place.extra ? this.place.extra : 0;
        return r;
    }

    /**
     * 显示 Recorder 帧，也兼容旧 Canvas 或 PNG Buffer。返回与 ui.image 相同的 Promise。
     */
    present(name, r, softImage) {
        if (!(r instanceof Recorder)) return softImage(name, r);
        if (r.chrome && r.chrome.tabs) this.tabInfo = r.chrome.tabs;
        else if (r.tabInfo) this.tabInfo = r.tabInfo;
        if (!this.sheet) { this.pageTargets = r.targets || []; this.pageScroll = r.scroll && typeof r.scroll === 'object' ? r.scroll : !!r.scroll; }
        // 覆盖面板显示时保留新画的应用帧，关闭后显示最近一帧。
        if (this.sheet && this.active() && this.place.full) {
            if (r.chrome) this.saved = Object.assign({}, this.saved || {}, {
                name, softImage, w: r.w, h: r.h, textScale: r.textScale, words: new Uint32Array(r.words()),
                atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), videos: new Set(r.videos || []), tabs: r.chrome.tabs,
                reaches: r.extraUsed,
            });
            return Promise.resolve();
        }
        // 标准和软件布局给 DEMO 徽标留最右侧 96 像素。全屏 GPU 路径由 _drawChrome 将它画在原生状态条下。
        if (!(r.chrome && this.active() && this.place.full) && !r._cnStamped) {
            r.xf().noclip();
            drawCredit(r, r.w - 96, 25);
            r._cnStamped = true;
        }
        // _place 依据应用帧是否需要扩展区决定位置，面板帧不会改变应用本身布局。
        this.reaches = !!r.extraUsed;
        if (this.active()) {
            let out = r;
            if (this.place.full && r.chrome) {
                // 保留应用的绘制记录，显示模块可以独立重绘标题和按钮栏。
                this.app = {
                    name, softImage, w: r.w, h: r.h, textScale: r.textScale, words: new Uint32Array(r.words()),
                    atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), videos: new Set(r.videos || []), tabs: r.chrome.tabs,
                    reaches: r.extraUsed,
                };
                out = this._compose();
            } else { this.app = null; this._reach(r.extraUsed); }
            this._send(name, out, softImage, false);
            if (this.place.full && r.chrome) this._claimTabs(this.chromeRec.tabRects, null);
            else if (this.own()) this._claimTabs(null, null);
            else this._claimTabs(r.tabRects, r);
            // 渲染器覆盖 HMI 图像时只设置一次纯背景。
            const t = this.theme();
            if (this.bgShown !== t.bg) {
                this.bgShown = t.bg;
                return softImage(name, new Canvas(r.w, r.h).clear(t.bg));
            }
            return Promise.resolve();
        }
        this.app = null;
        this._keep(name, r, softImage);
        // 原生弹窗盖住 Kit 页面时，_lost 让底图保持纯背景。
        if (this.ownable() && !this.blocked && this.gpu.visible === false && this.ui.isVisible(this.screen.name)) return Promise.resolve();
        const cv = new Canvas(r.w, r.h);
        play(r.words(), cv);
        return softImage(name, cv);
    }

    /** 向渲染器发帧，一秒内与上一帧一致时跳过。 */
    _send(name, out, softImage, force) {
        const w = out.words();
        // 页面没变化时跳过重复内容，但每秒仍至少发一次。渲染器 3 秒未收到帧会隐藏无响应应用。
        const now = Date.now();
        if (!force && this.lastWords && now - this.lastSent < 1000 && this.lastWords.length === w.byteLength && Buffer.from(w.buffer, w.byteOffset, w.byteLength).equals(this.lastWords)) return;
        this.lastSent = now;
        this.gpu.frame(out);
        this.lastWords = Buffer.from(Buffer.from(w.buffer, w.byteOffset, w.byteLength));
        this._keep(name, out, softImage);
        this._stats();
    }

    /** 将应用最新帧和当前标题、按钮栏组合。 */
    _compose() {
        const a = this.app;
        const o = this.outRec && this.outRec.w === a.w && this.outRec.h === a.h ? this.outRec : (this.outRec = new Recorder(a.w, a.h, { textScale: a.textScale }));
        o.reset();
        if (a.sheetFit) {
            // 先用表面像素铺满可见区域，再把 1600×520 的面板缩放到 fit 位置；后续顶栏自带 XF(1,0,0) 会复位。
            o.xf(1, 0, 0);
            o.fillRect(0, 0, this.place.w, this.place.h, this.theme().bg);
            o.xf(a.sheetFit.s, a.sheetFit.ox, a.sheetFit.oy);
        }
        const start = o.n;
        o._grow(a.words.length); o.u.set(a.words, start); o.n = start + a.words.length;
        a.atlases.forEach((x) => o.atlases.add(x)); a.ramps.forEach((x) => o.ramps.add(x));
        if (a.images) a.images.forEach((x) => o.images.add(x));
        if (a.videos) a.videos.forEach((x) => o.videos.add(x));
        if (a.layersUsed.size) { o.layersUsed = o.layersUsed || new Set(); a.layersUsed.forEach((x) => o.layersUsed.add(x)); }
        o.chrome = { tabs: a.tabs };
        this._reach(a.reaches);             // 先更新布局，再由 _drawChrome 按页面位置画焦点。
        this._drawChrome(o);
        return o;
    }

    /** 焦点或按键改变标题和底栏时立即显示，不等应用下一帧。 */
    _repaint() {
        this.lastWords = null;
        if (!this.app || !this.active() || !this.place.full) return;
        const oy = this.place.oy;
        try { this._send(this.app.name, this._compose(), this.app.softImage, true); } catch (e) { this.log.warn('display: repaint ' + e); }
        // 面板关闭可能改变居中页面位置，触摸声明和选项卡坐标也要更新。
        if (this.place.oy !== oy && this.chromeRec) this._claimTabs(this.chromeRec.tabRects, null);
    }

    /** 记住最新帧，供保活重发或 GPU 失联后的软件重绘。 */
    _keep(name, r, softImage) {
        const words = new Uint32Array(r.words());
        this.last = {
            name, softImage, w: r.w, h: r.h,
            frame: { words: () => words, atlases: new Set(r.atlases), ramps: new Set(r.ramps), layersUsed: new Set(r.layersUsed || []), images: new Set(r.images || []), videos: new Set(r.videos || []) },
        };
        if (!this.keepTimer) {
            this.keepTimer = setInterval(() => {
                // 按变化重画的应用也每秒发一帧以满足渲染器保活要求。
                if (this.last && this.active() && Date.now() - this.lastSent >= 1000) { this.lastSent = Date.now(); this.gpu.frame(this.last.frame); }
                this._softIfNoTick();
            }, 500);
            if (this.keepTimer.unref) this.keepTimer.unref();
        }
    }

    /**
     * 页面显示 2 秒后仍无渲染器 tick 时，先把最近一帧提交给 HMI。曾见开机后第一个应用显示空白，GPU 恢复后会盖住该帧。
     */
    _softIfNoTick() {
        const L = this.last;
        if (!L || this.softDone || !this.active() || !this.shownT || Date.now() - this.shownT < 2000 || (this.tickT || 0) > this.shownT) return;
        this.softDone = true;
        this.log.info('display: no frame taken by the renderer 2 s after showing - the last frame drawn in the HMI too');
        const cv = new Canvas(L.w, L.h);
        play(L.frame.words(), cv);
        Promise.resolve(L.softImage(L.name, cv)).catch(() => {});
    }

    _stats() {
        this.frames++;
        const now = Date.now();
        if (now - this.statT >= 10000) {
            const g = this.gpuStats;
            this.log.info('display: ' + Math.round(this.frames * 1000 / (now - this.statT)) + ' fps sent' +
                (g ? ', renderer ' + g.fps + ' fps, ' + (g.avgUs / 1000).toFixed(2) + ' ms per frame (max ' + (g.maxUs / 1000).toFixed(1) + ')' : ''));
            this.frames = 0; this.statT = now;
        }
    }

    /**
     * 全屏顶栏、窄栏和透明状态区在 xf 下按表面像素追加，软件重放跳过这部分。
     */
    _drawChrome(r) {
        const pl = this.place, t = this.theme(), W = pl.w, H = pl.h;
        const head = this.headH();
        const c = this.chromeRec || (this.chromeRec = new Recorder(W, H));
        c.reset();
        const hx = HMI.left - pl.x;
        let sx = 0;
        if (head) {
            const tb = this.own() ? this._tabList() : r.chrome.tabs || { tabs: [], sel: -1, badges: [] };
            // 紧凑顶栏使用 HMI 黑底，只占应用名、标签和徽标的宽度，右侧保留电台、信号和系统图标。
            const end = G.header(c, Object.assign({}, t, { bg: HMI.headBg }), hx, 0, HMI.status.x - pl.x - hx, FULL.headH,
                this.screen.title || this.spec.title, tb.tabs, tb.sel, tb.badges, true, true);
            // 覆盖面板等顶栏变窄时保留应用曾用的最大宽度，避免露出下方原生 HMI 标题。
            if (!this.sheet) this.headMax = Math.max(this.headMax || 0, end);
            sx = this.headEnd = Math.min(HMI.status.x - pl.x, Math.ceil(Math.max(end, this.headMax || 0)));
            if (sx > end) { c.fillRect(end, 0, sx - end, FULL.headH - 2, HMI.headBg); c.fillRect(end, FULL.headH - 2, sx - end, 2, G.withAlpha('#ffffff', 0.22)); }
            // 标出 Display._ccu 控制的选项卡焦点。
            const ft = this.focusTab != null && (!this.sheet || this.sheetHead) && (c.tabRects || []).find((q) => q.i === this.focusTab);
            if (ft) c.strokeRoundRect(ft.x + 4, ft.y + 10, ft.w - 8, ft.h - 20, 10, 2, t.sel || t.accent);
        } else {
            this.headEnd = 0;
            c.tabRects = [];
        }
        // 高亮旋钮当前按钮或行，以及刚按下的目标。
        const k = pl.scale, onPage = (key) => !this.sheet && key && (this.pageTargets || []).find((q) => 'tgt:' + q.key === key);
        const pt = onPage(this.focusKey), pp = Date.now() - this.pressedT < 300 && onPage(this.pressed);
        if (pp) c.roundRect(pp.x * k + pl.ox, pp.y * k + pl.oy, pp.w * k, pp.h * k, (pp.r != null ? pp.r : pp.h / 2) * k, G.withAlpha(t.sel || t.accent, 0.35));
        // 可滚动页面焦点画外框，若 cv.scroll 有 bar，则按列表实际滚动条位置绘制焦点色。
        const sb = this.focusKey === 'scroll' && !this.sheet && this.pageScroll;
        if (sb === true) c.strokeRoundRect(hx + 6, head + 6, W - hx - 12, H - this.barH() - head - 12, 14, 3, G.withAlpha(t.sel || t.accent, 0.8));
        else if (sb && sb.bar) c.roundRect((sb.bar.x - 2) * k + pl.ox, sb.bar.y * k + pl.oy, (sb.bar.w + 4) * k, sb.bar.h * k, (sb.bar.w / 2 + 2) * k, t.sel || t.accent);
        if (pt) c.strokeRoundRect(pt.x * k + pl.ox - 5, pt.y * k + pl.oy - 5, pt.w * k + 10, pt.h * k + 10, (pt.r != null ? pt.r : pt.h / 2) * k + 5, 3, t.sel || t.accent);
        if (head) {
            // 底边线延伸到透明区。
            c.fillRect(sx, 0, W - sx, FULL.headH, HMI.headBg);
            c.fillRect(sx, FULL.headH - 2, W - sx, 2, G.withAlpha('#ffffff', 0.22));
        }
        // 各窄栏标签对齐下方同名 HMI 按钮。
        const by = H - this.barH();
        const btns = this.buttons().map((b) => ({ id: b.id, label: b.label, x: b.x - this.barOff - pl.x, w: b.w }));
        const flash = this.pressed && Date.now() - this.pressedT < 300 ? btns.findIndex((b) => b.id === this.pressed) : -1;
        const focus = btns.findIndex((b) => b.id === this.focused);
        if (btns.length && this.barH()) G.menuBar(c, t, 0, by, W, FULL.barH, btns, focus, 'slim', flash);
        if (head) {
            // HMI 原生状态图标和返回列保持透明。返回列下部遮住原生按钮栏及其溢出标记，例如 eDrive 的长按钮。
            c.clip(sx, 0, W - sx, HMI.status.h).clear(0).noclip();
            if (hx > 0) c.clip(0, 0, hx, HMI.colEnd - pl.y).clear(0).noclip();
            drawCredit(c, W - 18, FULL.headH + 17);
        }
        const v = this.peeking && HMI.volume;
        if (v) c.clip(v.x - pl.x, v.y - pl.y, v.w, v.h).clear(0).noclip();
        r.xf(1, 0, 0).append(c).xf();
    }

    /** ui.text 改变底栏按钮文字时重新计算宽度和布局。 */
    label(id, text) {
        if (!(this.screen && (this.screen.buttons || []).some((b) => b[0] === id))) return;
        if (this.labels[id] === String(text)) return;
        this.labels[id] = String(text);
        this._btns = null;
        this._scroll();
        this._repaint();
    }

    /**
     * 超出屏宽时，HMI 用最小滚动距离让当前按钮完全位于 x=132 至右边沿。窄栏镜像滚动偏移，保证点击命中下方原生按钮。
     */
    _scroll() {
        const f = this.buttons().find((b) => b.id === this.focused);
        if (!f) return;
        const right = HMI.screen.w;
        if (f.x + f.w - this.barOff > right) this.barOff = f.x + f.w - right;
        if (f.x - this.barOff < HMI.btn.x && !(this.screen.barEqual && this.ownable())) this.barOff = f.x - HMI.btn.x;
        if (this.barOff < 0) this.barOff = 0;
    }

    /**
     * app.json 的 bar=false 时窄栏高度为 0。个别全屏应用保留下层 HMI 按钮供焦点和触摸。
     */
    barH() {
        if (this.screen && (this.screen.bar === false || this.screen.chrome === false)) return 0;
        // 全部按钮已移到页面、设置已移到顶栏时省略窄栏。
        return this.ownable() && !this.buttons().length ? 0 : FULL.barH;
    }
    /** Kit 控屏时省略指定底栏按钮，应用会在页面内绘制。 */
    hideButton(id) {
        this.ownHidden.add(id); this._btns = null;
        if (this.place) this._place();
    }
    /** chrome=false 或 head=false 时标题高度为 0；后者仍保留 mgu-render/1 原生 GPU 渲染。 */
    headH() { return this.screen && (this.screen.chrome === false || this.screen.head === false) ? 0 : FULL.headH; }

    /**
     * 返回 HMI 按钮未滚动时的像素位置和标签。Kit 控屏时移除仅用于翻页的按钮。app.json 的 barEqual=true 使按钮均分整行。
     */
    buttons() {
        const own = this.ownable();
        if (this._btns && this._btnsOwn === own && this._btnsHmi === HMI) return this._btns;
        this._btnsOwn = own; this._btnsHmi = HMI;
        const m = new Recorder(1, 1);
        let x = HMI.btn.x;
        this._btns = (this.screen.buttons || []).filter((b) => !own || (PAGER.indexOf(b[0]) < 0 && b[0] !== 'BTN_SETTINGS' && !this.ownHidden.has(b[0]))).map((b) => {
            const label = this.labels[b[0]] != null ? this.labels[b[0]] : String(b[1] || b[0]);
            const w = Math.round(m.textWidth(label, HMI.btn.size, { font: 'label' }) * HMI.btn.k) + HMI.btn.pad;
            const r = { id: b[0], label, x, w };
            x += w;
            return r;
        });
        if (own && this.screen.barEqual && this._btns.length) {
            const n = this._btns.length, w = HMI.screen.w / n;
            this._btns.forEach((b, i) => { b.x = Math.round(i * w); b.w = Math.round((i + 1) * w) - b.x; });
        }
        return this._btns;
    }

    /** 登记视频帧文件（/dev/shm/mgu-video-<名称>）；由 ctx.video 调用，GPU 连接建立后自动补发。 */
    video(id, file) {
        if (file) this.videoFiles.set(id, file); else this.videoFiles.delete(id);
        if (this.gpu) this.gpu.video(id, file || null);
    }
    /** 渲染器是否报告视频能力（mgu-render/1 的 X_READY caps 第 16 位）。 */
    videoSupported() {
        return !!(this.gpu && this.gpu.ready && this.gpu.native && this.gpu.info && this.gpu.info.video);
    }
    onTick(fn) { this.tickHandlers.push(fn); }
    onLayout(fn) { this.layoutHandlers.push(fn); }
}

module.exports = { Display, HMI: HMI7, HMI7, HMI8, FULL };
