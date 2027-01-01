'use strict';
/**
 * 在电脑上模拟车机以运行 dist/<应用>，提供 RHMI ui、真实设置类、ctx 和 kit/mgu 模块，无需 SDK 或 SOME/IP。
 * 用 headUnit() 传构建目录、dataDir、image 回调、fresh 和 sets，调用 hu.start() 加载应用并向 mgu.run 提供 hu.ctx。
 * preview.js 路径按需生成帧，通过 hu.loopFn 绘制当前页，使用演示数据，每帧都送出。live=true 模拟真实 HMI 页面栈、GPU 节拍、按钮、设置面板及持久化。hu.feed() 可注入信号。
 * 作独立脚本运行 node kit/tools/hu-stub.js <构建目录> <数据目录> 时，作为 emu.js 的子进程，与 runLive 定义的 IPC 通信。
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const EventEmitter = require('events');

function headUnit(stage, o) {
    o = o || {};
    const live = !!o.live, out = o.dataDir;
    const kitDir = path.join(stage, 'source', 'javascript', 'kit');
    const spec = JSON.parse(fs.readFileSync(path.join(kitDir, 'app-spec.json'), 'utf8'));
    const log = o.log || { info: console.log, warn: console.warn, error: console.error, debug: () => {} };
    const src = fs.readFileSync(path.join(kitDir, 'mgu.js'), 'utf8').replace(/\r\n/g, '\n');
    const { Settings } = (() => {
        // 复用真实设置类，无需加载 SDK。
        const m = src.match(/class Settings[\s\S]*?\n}\n/);
        const fn = new Function('fs', 'path', 'DATA_DIR', 'log', m[0] + '\nreturn { Settings };');
        return fn(fs, path, out, live ? log : console);
    })();

    const hu = new EventEmitter();
    const handlers = hu.handlers = {};
    const loops = hu.loops = {};
    const main = (spec.screens && spec.screens[0] && spec.screens[0].name) || 'MAIN';
    let shown = main;
    hu.loopFn = () => loops[shown] && loops[shown]();
    hu.spec = spec; hu.kitDir = kitDir; hu.log = log;
    const fresh = !fs.existsSync(path.join(out, 'settings.json'));
    const settings = hu.settings = new Settings(spec.settings);
    if (o.fresh) {
        try { fs.unlinkSync(settings.file); } catch (e) {}
        settings.values = {};
        for (const s of spec.settings || []) settings.values[s.key] = s.default;
        Object.assign(settings.values, { demo: 'on' }, o.sets);
    } else if (live) {
        if (fresh) settings.values.demo = 'on';          // 首次运行使用演示驾驶。
        Object.assign(settings.values, o.sets);
    }

    let display = null;
    const softImage = (n, cv) => ui._image(n, cv);
    const ui = hu.ui = live ? liveUi(hu, () => display, softImage) : {
        image: (name, cv) => display.present(name, cv, softImage),
        _image: (name, cv) => o.image(name, cv),
        text: async (n, t) => console.log('text', n, JSON.stringify(t)),
        cells: async (n, r, x) => console.log('cells', n, r, JSON.stringify(x)),
        rows: async (n, c) => console.log('rows', n, c),
        visible: async () => {}, enabled: async () => {}, checked: async () => {},
        onClick: (n, fn) => { handlers[n] = fn; },
        open: async (n) => { console.log('open', n); if (loops[n]) shown = n; }, close: async () => {},
        isVisible: (n) => !!process.env.MGU_RENDERD_FILE && n === shown, onVisible: () => {}, comp: () => ({}),
    };
    if (live) ui._image = (name, cv) => o.image(name, cv);
    const themeFn = () => require(path.join(kitDir, 'themes')).theme(settings.get('theme'));
    const { Display } = require(path.join(kitDir, 'display'));
    settings.onChange = settings.onChange || (() => {});
    display = hu.display = new Display(ui, log, spec, settings, themeFn);
    if (live) ui.display = display;
    else {
        // 每帧均写入流，包括未变化的帧，确保 frames=<n> 与播放时间同步。
        const send = display._send.bind(display);
        display._send = (n, x, s) => send(n, x, s, true);
    }
    const WIDGETS = hu.WIDGETS = [{ spawnId: 1, big: false, size: 1, visible: true }, { spawnId: 2, big: true, size: 2, visible: true }];
    hu.widgetFn = null;
    hu.settingsRows = [];
    const ctx = hu.ctx = {
        ui, settings, spec, dataDir: out, log, display,
        canvas: (w, h) => display.canvas(w, h),
        onTab(fn) { display.onTab = fn; },
        // 渲染器控制应用时，模拟 Kit 选项卡、页面按钮、覆盖页和滚动。
        onTap(fn) { display.onTap = fn; },
        onTouch(fn) { display.onTouch = fn; },
        sheet: (sh) => display.openSheet(sh),
        // 支持应用在 Kit 设置页底部注册的自定义行。
        settingsRow(row) { if (row && row.label) hu.settingsRows.push(row); },
        hideButton(id) { display.hideButton(id); },
        onScroll(fn) { display.onScroll = fn; },
        onLayout(fn) { display.onLayout(fn); },
        controller: { grab(on) { display.grab(on); }, onInput(fn) { display.onCcu = fn; } },
        signals: live ? liveSignals(hu) : { watch: async (iface) => ({ iface, error: 'preview' }), proxy: async () => { throw new Error('preview'); } },
        theme: themeFn,
        loop: live ? liveLoop(hu) : (n, fps, fn) => { loops[n] = fn; return { stop() {}, kick() {} }; },
        // 预览为 startWidget 创建一大一小两个组件，由 render 绘制。模拟器不提供主页。
        widget: live ? { ready: false, active: () => false, instances: () => [], onChange() {}, onTap() {}, set: async () => {}, image() {}, loop() {} }
            : spec.startWidget ? {
                ready: true, active: () => true, instances: () => WIDGETS, onChange() {}, onTap() {}, set: async () => {},
                loop: (fps, fn) => { hu.widgetFn = fn; },
            } : null,
    };

    hu.start = () => {
        const realLoad = Module._load;
        const run = live ? async (impl) => {
            // 参照 mgu.js 初始化设置、应用和入口页面。
            try { await wireSettings(src, kitDir, spec, hu.settingsRows)(ctx); } catch (e) { log.error('settings screen', e); }
            try { await impl.start(ctx); } catch (e) { log.error('app start', e); }
            log.info('initialized');
            if (!o.closed) ui.open(main);           // 以后台启动，效果同用户离开页面后的关闭状态。
            return ctx;
        } : async (impl) => impl.start(ctx);
        Module._load = function (req) {
            if (/kit[\\/]mgu$/.test(req) || req === './kit/mgu') return { run, log: ctx.log, SPEC: spec, Settings };
            return realLoad.apply(this, arguments);
        };
        require(path.join(stage, 'source', 'javascript', 'app.js'));
    };
    return hu;
}

/** 从应用的 Kit 复用 wireSettings，让设置按钮选择 Kit 面板或原生 HMI 页面。 */
function wireSettings(src, kitDir, spec, rows) {
    const m = src.match(/function wireSettings[\s\S]*?\n}\n/);
    if (!m) return () => {};
    // 二维码日志使用模拟器工作目录下数据目录中的应用日志，格式与 mgu.js 一致。
    return new Function('listSheet', 'SPEC', 'settingsRows', 'qrLogSheet', 'LOG_FILE', m[0] + '\nreturn wireSettings;')(
        require(path.join(kitDir, 'sheet')).listSheet, spec, rows || [], require(path.join(kitDir, 'qrlog')).qrLogSheet, path.join(process.cwd(), spec.id + '.log'));
}

/**
 * 模拟实车的 RHMI 事件接口，组件以 action 和 focus 发出事件。页面按栈管理，打开入栈，关闭或返回出栈，可见性和焦点事件与 mgu.js 的 Ui 一致。
 */
// 可见性事件与 mgu.js 的 Ui._setVisible 和 onVisible 一致。
function liveUi(hu, displayOf, softImage) {
    const log = hu.log, comps = Object.create(null), vis = Object.create(null), visH = [], focusH = [];
    const comp = (n) => comps[n] || (comps[n] = Object.assign(new EventEmitter(), { name: n }));
    const stack = hu.stack = [];
    const setVis = (n, on) => {
        if (!!vis[n] === on) return;
        vis[n] = on;
        log.debug('state ' + n + (on ? ' visible' : ' hidden'));
        visH.forEach((fn) => { try { fn(n, on); } catch (e) { log.error(e); } });
    };
    const changed = () => hu.emit('screens', stack.slice());
    const ui = {
        rhmi: { getByName: comp },
        comp,
        image: (name, img) => displayOf().present(name, img, softImage),
        // 窄栏复制原按钮文字，与 mgu.js 的 Ui.text 一致。
        text: async (n, t, row, cell) => { if (!row && (!cell || cell === 'Text')) displayOf().label(n, t); },
        cells: async () => {}, rows: async () => {}, selected: async () => {},
        visible: async () => {}, enabled: async () => {}, checked: async () => {},
        onClick: (n, fn) => comp(n).on('action', (ev) => {
            log.info('click ' + n);
            Promise.resolve().then(() => fn(ev || {})).catch((e) => log.error('click ' + n, e));
        }),
        // 原生设置用模拟器的设置面板表示。
        open: async (n) => {
            if (n === 'SETTINGS' || !(hu.spec.screens || []).some((s) => s.name === n)) { log.info('open ' + n + ': an HMI screen the emulator does not draw'); hu.emit('hmiscreen', n); return; }
            const top = stack[stack.length - 1];
            if (top === n) return;
            if (stack.indexOf(n) >= 0) stack.splice(stack.indexOf(n), 1);
            stack.push(n);
            if (top) setVis(top, false);
            setVis(n, true);
            changed();
        },
        close: async (n) => {
            const i = stack.indexOf(n);
            if (i < 0) return;
            const top = i === stack.length - 1;
            stack.splice(i, 1);
            if (top) { setVis(n, false); if (stack.length) setVis(stack[stack.length - 1], true); }
            changed();
        },
        /** HMI 的 MENU 或主页关闭应用所有页面并清栈，下回点击应用图块重新打开入口。 */
        home: () => { const s = stack.splice(0); s.forEach((n) => setVis(n, false)); changed(); },
        isVisible: (n) => !!vis[n],
        onVisible: (fn) => visH.push(fn),
        hasFocus: () => true,
        onFocus: (fn) => focusH.push(fn),
        _invalidate: () => {},
        timing: { png: 0, push: 0 },
    };
    return ui;
}

/** GPU 路径每个渲染器 tick 调用一次 ctx.loop，软件路径约每秒 fps 次。 */
// 与 mgu.js 的 runInner 中 ctx.loop 对应，略去回收和耗时统计细节。
function liveLoop(hu) {
    return (stateName, fps, fn) => {
        const { ui, display, log } = hu;
        let timer = null, on = false, running = false, frames = 0, spent = 0;
        const gpuOn = () => display.active(stateName);
        const tick = async () => {
            timer = null;
            if (!on || running) return;
            running = true;
            const t0 = Date.now();
            try { await fn(); } catch (e) { log.error('loop ' + stateName, e); }
            running = false;
            const dt = Date.now() - t0;
            frames++; spent += dt;
            if (frames % (gpuOn() ? 600 : 100) === 0) {
                log.info('loop ' + stateName + ': ' + (spent / (gpuOn() ? 600 : 100)).toFixed(1) + ' ms per frame in JS' + (gpuOn() ? ' (GPU renderer)' : ' (software, asked for ' + fps + ' fps)'));
                spent = 0;
            }
            schedule(dt);
        };
        const schedule = (dt) => {
            if (!on || timer !== null || running) return;
            // 渲染器准备接收新帧时才发送 tick，最长等待 250 毫秒。
            if (gpuOn()) timer = setTimeout(tick, display.gpu.waiting ? 250 : 16);
            else timer = setTimeout(tick, Math.max(15, 1000 / fps - (dt || 0)));
        };
        display.onTick(() => {
            if (!on || running) return;
            if (timer !== null) { clearTimeout(timer); timer = null; }
            if (gpuOn()) tick(); else schedule(0);
        });
        const set = (v) => {
            on = v;
            if (on && timer === null && !running) timer = setTimeout(tick, 0);
            if (!on && timer !== null) { clearTimeout(timer); timer = null; }
        };
        ui.onVisible((name, v) => { if (name === stateName) set(v); });
        if (ui.isVisible(stateName)) set(true);
        return {
            stop: () => set(false),
            kick: () => { if (on && !running) { if (timer !== null) clearTimeout(timer); timer = setTimeout(tick, 0); } },
        };
    };
}

/**
 * ctx.signals.watch 保存回调，hu.feed(iface,field,value) 模拟 SOME/IP 通知并将其提供方设为可用。模拟不支持 UDS 方法和 setter。
 */
function liveSignals(hu) {
    const subs = hu.subs = {};
    const no = () => Promise.reject(new Error('emulator: no SOME/IP'));
    hu.feed = (iface, field, value, avail) => (subs[iface] || []).forEach((s) => {
        if (!s.h[field]) return;
        if (avail !== false) s.res.available = true;
        try { s.h[field](value); } catch (e) { hu.log.warn(iface + '.' + field + ': ' + e); }
    });
    return {
        watch: async (iface, inst, handlers) => {
            const res = { iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
            (subs[iface] = subs[iface] || []).push({ h: handlers || {}, res });
            return res;
        },
        proxy: no, call: no, set: no, on: no, onAvailable: () => Promise.resolve(), hasNative: () => false,
        loadConfig: () => { throw new Error('emulator: no SOME/IP configs'); },
    };
}

/* emu.js 的应用子进程。 */

// 换算方式与 Kit 的 SCALE 保持一致，app.json 的 config.scaling 可以覆盖。
const SCALE = {
    rpm: { factor: 0.25, offset: 0 }, speed: { factor: 0.015625, offset: 0 }, accel: { factor: 0.002, offset: -65 },
    temp: { factor: 1, offset: -48 }, torque: { factor: 0.5, offset: -1023.5 },
};
// FrontCCU 枚举名与应用和 display.js 的方向枚举一致。
const PUSH = ['KEINE_BETAETIGUNG', 'DREHGEBER_KURZ_GEDRUECKT', 'DREHGEBER_LANG_GEDRUECKT'];
const DEFL = { 0: 'MITTELSTELLUNG', 1: 'NORD_KURZ_GEDRUECKT', 4: 'OST_KURZ_GEDRUECKT', 7: 'SUED_KURZ_GEDRUECKT', 10: 'WEST_KURZ_GEDRUECKT' };

/**
 * emu.js IPC。发出 log、spec、settings、screens、focus、soft（软件帧）和 loaded（源码已加载）。接收 tap、reconnect、set、sig、ccu、click 和 hmi 操作（back、home、open）。focus 用于旋钮没有被应用接管时的 HMI 焦点。
 */
function runLive(stage, dataDir) {
    const send = (m) => { if (process.connected) process.send(m); };
    const fmt = (a) => a.map((x) => (x && x.stack) ? x.stack : (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
    const log = {};
    ['error', 'warn', 'info', 'debug'].forEach((l) => { log[l] = (...a) => { if (l !== 'debug' || process.env.MGU_DEBUG) send({ t: 'log', l, s: fmt(a) }); }; });
    console.log = log.info; console.info = log.info; console.warn = log.warn; console.error = log.error;
    fs.mkdirSync(dataDir, { recursive: true });
    // 软件模式或渲染器启动前每秒绘制少量帧。
    let softCv = null, softTimer = null, softT = 0;
    const flushSoft = () => {
        softTimer = null; softT = Date.now();
        const s = softCv; softCv = null;
        try { send({ t: 'soft', name: s.name, png: (Buffer.isBuffer(s.cv) ? s.cv : s.cv.png()).toString('base64') }); } catch (e) { log.warn('soft image: ' + e); }
    };
    const hu = headUnit(stage, {
        live: true, dataDir, log, closed: process.env.MGU_EMU_CLOSED === '1',
        image: (name, cv) => { softCv = { name, cv }; if (!softTimer) softTimer = setTimeout(flushSoft, Math.max(0, softT + 250 - Date.now())); return Promise.resolve(); },
    });
    const { spec, settings, ui } = hu;
    const values = () => Object.assign({}, settings.values);
    settings.onChange(() => send({ t: 'settings', values: values() }));
    hu.on('screens', (stack) => { send({ t: 'screens', stack }); focus(null); });
    hu.on('hmiscreen', (n) => send({ t: 'note', s: n === 'SETTINGS' ? 'The HMI\'s own settings screen opens here on the car: the panel has the settings.' : 'The HMI screen ' + n + ' is not drawn here.' }));
    send({ t: 'spec', spec: { id: spec.id, title: spec.title, version: spec.version, settings: spec.settings || [], screens: spec.screens || [] }, values: values() });

    // 应用未接管控制器时，以当前页面的 HMI 按钮作为焦点范围。
    let focused = null;
    const focusables = () => {
        const sc = (spec.screens || []).find((s) => s.name === hu.stack[hu.stack.length - 1]);
        if (!sc) return [];
        return sc.kind === 'canvas' ? (sc.buttons || []).map((b) => b[0]) : (sc.items || []).filter((i) => i[0] === 'button').map((i) => i[1]);
    };
    const focus = (id) => {
        if (id === focused) return;
        if (focused) ui.comp(focused).emit('focus', { value: false });
        focused = id;
        if (id) ui.comp(id).emit('focus', { value: true });
        send({ t: 'focus', id });
    };
    const ccuLast = { k: 0, pb: 0, df: 0 };
    const hmiCcu = (ev) => {
        const k = ev.frontRotaryEncoderOperation, d = ((k - ccuLast.k + 32768) & 0xffff) - 32768;
        const pressed = ev.pb && !ccuLast.pb, tilt = ev.df && ev.df !== ccuLast.df ? ev.df : 0;
        Object.assign(ccuLast, { k, pb: ev.pb, df: ev.df });
        const f = focusables();
        if (d && f.length) { const i = f.indexOf(focused); focus(f[Math.max(0, Math.min(f.length - 1, i < 0 ? 0 : i + d))]); }
        if (pressed && focused && f.indexOf(focused) >= 0) ui.comp(focused).emit('action', {});
        if (tilt === 10) back();
    };
    const back = () => { const top = hu.stack[hu.stack.length - 1]; if (top) ui.close(top); };
    // 若渲染器没有转发触摸，模拟 HMI 点击位于 Kit 窄栏下的按钮。几何数据见 display.js 的 btn、barOff、barTop。
    const { HMI } = require(path.join(hu.kitDir, 'display'));
    const hmiTap = (x, y) => {
        const d = hu.display, sc = d.screen;
        if (!sc || hu.stack[hu.stack.length - 1] !== sc.name || d.hmiBarHidden || y < HMI.barTop + 4) return;
        const b = d.buttons().find((q) => x >= q.x - d.barOff && x < q.x - d.barOff + q.w);
        if (b) { log.info('HMI: ' + b.id + ' tapped'); ui.comp(b.id).emit('action', {}); }
    };
    // 渲染能力变化后立刻重连模拟车机渲染器重启，保留应用状态。RenderClient 自身重试会等约 3 秒。
    const reconnect = () => {
        const g = hu.display.gpu;
        if (!g || !g.sock) return;
        g.sock.once('close', () => setImmediate(() => {
            if (g.retry) { clearTimeout(g.retry); g.retry = null; }
            if (!g.closed && !g.sock) g.connect();
        }));
        g.sock.destroy();
    };

    // 模拟实车，以每秒 20 次向信号桩传入原始值。
    const S = Object.assign({}, SCALE, (spec.config && spec.config.scaling) || {});
    const raw = (k, v) => Math.round((v - (S[k].offset || 0)) / S[k].factor);
    let manual = null;
    setInterval(() => {
        const v = manual;
        if (!v) return;
        const gear = v.gear === 'P' || v.gear === 'N' ? 'N_OR_P' : v.gear === 'R' ? 'R' : 'G' + String(v.gear).replace(/^D/, '');
        hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineSpeed2', { actualValueRPMEngineCrankshaft: raw('rpm', v.rpm) });
        hu.feed('de.bmw.infotainment.vehicle.Vehicle2', 'statusCarSpeed2', { speedVehicleCentreOfGravity: raw('speed', v.speed) });
        hu.feed('de.bmw.infotainment.vehicle.CDS2', 'statusLongitudinalAccelerationMassCenter', { longitudinalAccelerationCentreOfGravity: raw('accel', v.gLong * 9.80665) });
        hu.feed('de.bmw.infotainment.vehicle.CDS2', 'statusLateralAccelerationMassCenter', { lateralAccelerationCentreOfGravity: raw('accel', v.gLat * 9.80665) });
        hu.feed('de.bmw.infotainment.vehicle.CDS', 'statusEngineTemperature', { temperatureEngineDrive: raw('temp', v.coolant), temperatureEngineOilDrive: raw('temp', v.oil) });
        hu.feed('de.bmw.infrastructure.VehicleInformation', 'statusGearboxDrive', { statusActualGearDrive: gear, statusActualStageDrive: /^D/.test(v.gear) ? 'D' : v.gear });
        hu.feed('de.bmw.infotainment.drivingexcitement.FES', 'statusActualValueTorque2', { actualValueTorqueCrankshaft: raw('torque', v.torque) });
    }, 50);

    process.on('message', (m) => {
        if (m.t === 'set') settings.set(m.k, m.v);
        else if (m.t === 'sig') {
            manual = m.mode === 'manual' ? m.v : null;
            const want = m.mode === 'manual' ? 'auto' : 'on';
            if (settings.get('demo') !== want) settings.set('demo', want);
        } else if (m.t === 'ccu') {
            const e = m.ev;
            // FrontCCU 按 SDK 形式提供枚举名。若应用未接管旋钮，交由模拟 HMI 处理。
            hu.feed('de.bmw.infotainment.controlelements.FrontCCU', 'statusRotaryEncoderState', {
                frontSequenceNumberOperatingElement: e.seq, frontRotaryEncoderOperation: e.knob,
                frontRotaryEncoderPushButton: PUSH[e.pb] || 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: DEFL[e.df] || 'MITTELSTELLUNG',
            }, false);
            if (!m.grabbed) hmiCcu({ frontRotaryEncoderOperation: e.knob, pb: e.pb, df: e.df });
        } else if (m.t === 'click') ui.comp(m.id).emit('action', {});
        else if (m.t === 'tap') hmiTap(Number(m.x), Number(m.y));
        else if (m.t === 'reconnect') reconnect();
        else if (m.t === 'hmi') {
            if (m.a === 'back') back();
            else if (m.a === 'home') ui.home();
            else if (m.a === 'open') ui.open(m.screen || hu.stack[hu.stack.length - 1] || (spec.screens[0] || {}).name);
        }
    });
    process.on('disconnect', () => process.exit(0));
    hu.start();
    send({ t: 'loaded' });              // 应用模块已全部读取，可以重新构建 dist/。
}

if (require.main === module) runLive(path.resolve(process.argv[2]), path.resolve(process.argv[3]));

module.exports = { headUnit };
