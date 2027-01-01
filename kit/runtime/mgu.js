'use strict';
/**
 * MGU App Kit 运行时，在 BMW oap-sdk 上为应用提供少量统一接口。mgu.run 的 start(ctx) 可注册按钮并通过 ctx.loop 向 MAIN_GFX 提交画布。
 * ctx 提供 app、ui、settings、log、theme()、signals、spec、dataDir。屏幕及组件由 app.json 定义，由 kit/tools/build.py 生成 RHMI 布局。每页是车机 HMI 的真实 RHMI 状态，应用可将 Canvas 生成的 PNG 作为资源交给 HMI。
 */
const fs = require('fs');
const path = require('path');
const { OnlineApp, logging } = require('oap-sdk');
const themes = require('./themes');
const { Display } = require('./display');
const { HmiText } = require('./hmi-text');
const { listSheet } = require('./sheet');
const { qrLogSheet } = require('./qrlog');

const sdkLog = logging.getSDKLogger();
const SPEC = JSON.parse(fs.readFileSync(path.join(__dirname, 'app-spec.json'), 'utf8'));

/* 路径。 */
// OAP 应用的工作目录在 oap_<uid>/data，源码在 oap_<uid>/source。
const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const DATA_DIR = fs.existsSync(path.join(APP_ROOT, 'data')) ? path.join(APP_ROOT, 'data') : process.cwd();
const RHMI_RES = path.join(APP_ROOT, 'rhmiData', 'resources');

/* 通过 SDK 的 DLT 和小型轮转文件记录日志。 */
const LOG_FILE = path.join(DATA_DIR, SPEC.id + '.log');
const RUN_TAG = Date.now().toString(36);
// 软件渲染的画面及主页组件图像存入 /tmp 的共享 tmpfs，避免频繁写 eMMC。HMI 需要读取文件和目录，0770 会报 RESOURCE_ERROR。每张图使用最多 4 个轮转文件，占用数百 KB。车机拒绝 RAM 文件时回退到资源目录。
const FRAME_DIR = path.join('/tmp', 'mgu-frames-' + SPEC.id + '-' + (process.getuid ? process.getuid() : 0));
let frameRam = null;                    // null 为尚未尝试，true 为使用 FRAME_DIR，false 为资源目录。清理前次运行留下的画布文件。
try { fs.readdirSync(RHMI_RES).filter((f) => /^dyn_/.test(f)).forEach((f) => { try { fs.unlinkSync(path.join(RHMI_RES, f)); } catch (e) {} }); } catch (e) {}
try { fs.readdirSync(FRAME_DIR).forEach((f) => { try { fs.unlinkSync(path.join(FRAME_DIR, f)); } catch (e) {} }); } catch (e) {}
/** 写入 PNG，参数包含资源目录中的文件名，返回供 HMI 使用的路径。 */
function writeFrame(file, png) {
    if (frameRam !== false) {
        try {
            if (frameRam === null) {
                try { fs.mkdirSync(FRAME_DIR, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }    // Node 8 无递归选项。
                fs.chmodSync(FRAME_DIR, 0o755);
            }
            const ram = path.join(FRAME_DIR, path.basename(file));
            fs.writeFileSync(ram + '.tmp', png);
            fs.chmodSync(ram + '.tmp', 0o644);
            fs.renameSync(ram + '.tmp', ram);
            if (frameRam === null) fileLog('INFO', 'frames: in RAM (' + FRAME_DIR + ')');
            frameRam = true;
            return ram;
        } catch (e) {
            frameRam = false;
            fileLog('WARN', 'frames: not in RAM (' + (e && e.message || e) + '): written to the resource folder');
        }
    }
    fs.writeFileSync(file + '.tmp', png);
    fs.renameSync(file + '.tmp', file);
    return file;
}
/** HMI 拒绝 RAM 中的图像时，后续改用资源目录。 */
function frameRefused(file, e) {
    if (frameRam && file.indexOf(FRAME_DIR + '/') === 0) {
        frameRam = false;
        fileLog('WARN', 'frames: the HMI refused one from RAM (' + (e && e.message || e) + '): written to the resource folder from now on');
    }
}
function fileLog(level, msg) {
    try {
        const st = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE) : null;
        if (st && st.size > 256 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
        fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' ' + level + ' ' + msg + '\n');
    } catch (e) { /* 主机预览的数据目录不可写。 */ }
}
// SDK 可能吞掉第一次 RHMI 资源错误，之后表现为入口工厂为空。应用日志保留最初的错误和警告。
['warn', 'error'].forEach((level) => {
    const original = sdkLog[level];
    sdkLog[level] = (...args) => {
        const message = args.map((x) => x && x.stack || String(x)).join(' ');
        if (message.indexOf(SPEC.id + ': ') !== 0) fileLog('SDK_' + level.toUpperCase(), message);
        return original.apply(sdkLog, args);
    };
});
// 也保留 SDK 解释为什么没创建页面的日志，包括 CONFIG_STATE 启动、资源失败或新版 SDK 的 conditionalLoading rhmiLoadingEnabled skipping loading，见问题 #39。
{
    const original = sdkLog.info;
    sdkLog.info = (...args) => {
        const message = args.map((x) => x && x.stack || String(x)).join(' ');
        if (/conditionalLoading|_createRhmiApplication/.test(message) && message.indexOf(SPEC.id + ': ') !== 0) fileLog('SDK_INFO', message);
        return original.apply(sdkLog, args);
    };
}
const log = {};
['error', 'warn', 'info', 'debug'].forEach((lvl) => {
    log[lvl] = (...a) => {
        const msg = a.map((x) => (x && x.stack) ? x.stack : (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(' ');
        try { sdkLog[lvl](SPEC.id + ': ' + msg); } catch (e) {}
        if (lvl !== 'debug' || process.env.MGU_DEBUG) fileLog(lvl.toUpperCase(), msg);
    };
});

// 将崩溃原因保存在应用日志旁，便于不访问 DLT 时查看。
process.on('uncaughtException', (e) => { fileLog('FATAL', 'uncaught: ' + (e && e.stack || e)); process.exit(1); });
process.on('exit', (code) => fileLog(code ? 'FATAL' : 'INFO', 'exit code ' + code + ' rss=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB'));

/* 写入 data/settings.json 的设置。 */
class Settings {
    /**
     * 先写临时文件再重命名，避免读取者看到半写文件。hu-stub.js 和 test_runtime.js 从本文件抽取真实设置类来测试。
     */
    static writeWhole(file, text) {
        const tmp = file + '.' + process.pid + '.tmp';
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
    }

    constructor(schema) {
        this.schema = schema || [];
        this.file = path.join(DATA_DIR, 'settings.json');
        this.values = {};
        this.listeners = [];
        for (const s of this.schema) this.values[s.key] = s.default;
        try { Object.assign(this.values, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch (e) {}
        // aliases 将旧版设置选项映射为新值。
        for (const s of this.schema) {
            if (s.aliases && Object.prototype.hasOwnProperty.call(s.aliases, this.values[s.key])) this.values[s.key] = s.aliases[this.values[s.key]];
        }
        // 将既有设置一次性迁移至默认 M Tricolour 主题，之后尊重用户的选择。
        const th = this.item('theme');
        if (th && this.values._themeV !== 2) {
            const saved = fs.existsSync(this.file);
            this.values._themeV = 2;            // 新装已经使用默认值，首次保存设置时记录迁移标志。
            if (saved) {
                this.values.theme = th.default;
                try { Settings.writeWhole(this.file, JSON.stringify(this.values, null, 1)); } catch (e) { /* 忽略只读目录错误。 */ }
            }
        }
        // app.json 的 reset 值改变时将该设置恢复到新默认值一次，后续改动继续保存。
        let changed = false;
        for (const it of this.schema) {
            const mark = '_reset_' + it.key;
            if (it.reset && this.values[mark] !== it.reset) { this.values[it.key] = it.default; this.values[mark] = it.reset; changed = true; }
        }
        if (changed && fs.existsSync(this.file)) try { Settings.writeWhole(this.file, JSON.stringify(this.values, null, 1)); } catch (e) { /* 忽略只读目录错误。 */ }
    }
    get(key) { return this.values[key]; }
    set(key, value) {
        this.values[key] = value;
        try { Settings.writeWhole(this.file, JSON.stringify(this.values, null, 1)); } catch (e) { log.warn('settings save: ' + e); }
        this.listeners.forEach((fn) => { try { fn(key, value); } catch (e) { log.error(e); } });
    }
    onChange(fn) { this.listeners.push(fn); }
    item(key) { return this.schema.find((s) => s.key === key); }
    /**
     * 根据 hidden 和 when 判断设置能否显示。when 的各项约束可填一个值或多个可选值，暂时隐藏时保留该设置原值。
     */
    shown(s) {
        if (!s || s.hidden) return false;
        return !s.when || Object.keys(s.when).every((k) => [].concat(s.when[k]).indexOf(this.values[k]) >= 0);
    }
    /**
     * 数字设置的 labels 可为特定值提供文字，例如 0 显示自动。unitBy 和 units 按另一个设置换算显示单位，保存时仍使用 unit。
     * 例如 kW 转 hp 乘 1.34102，摄氏度转华氏度乘 1.8 再加 32。构建脚本会在 HMI 下拉项列出各单位。
     */
    numberText(s, v) {
        if (s.labels && s.labels[String(v)] !== undefined) return s.labels[String(v)];
        const u = s.unitBy && s.units ? s.units[this.values[s.unitBy]] : null;
        if (u && typeof v === 'number') return Math.round(v * (u.mul || 1) + (u.add || 0)) + ' ' + u.unit;
        return String(v) + (s.unit ? ' ' + s.unit : '');
    }
    /** 返回当前设置值的可读文字。 */
    display(key) {
        const s = this.item(key), v = this.values[key];
        if (!s) return String(v);
        if (s.type === 'choice') { const o = (s.options || []).find((x) => x[0] === v); return o ? o[1] : String(v); }
        if (s.type === 'number') return this.numberText(s, v) + (s.markDefault && v === s.default ? ' (default)' : '');
        if (s.type === 'bool') return v ? 'On' : 'Off';
        return String(v);
    }
    /** 选择项或数字设为下一个可选值，到末尾回绕。 */
    cycle(key) {
        const s = this.item(key);
        if (!s) return;
        if (s.type === 'bool') return this.set(key, !this.values[key]);
        const list = s.type === 'choice' ? s.options.map((o) => o[0]) : (s.steps || []);
        if (!list.length) return;
        const i = list.indexOf(this.values[key]);
        this.set(key, list[(i + 1) % list.length]);
    }
}

/* 将 iDrive 7 按钮单元格映射到 iDrive 8 的 LT_Button_MediaEntry_1Row，见 build.py CELLS8。 */
const CELLS8 = { Text: 'PrimaryText', Text1stRow: 'PrimaryText', Text1stCol: 'PrimaryText', Text2ndRow: 'FrequencyText', Text2ndCol: 'FrequencyText' };

/* 界面封装。 */
class Ui {
    constructor(app) {
        this.app = app;
        this.rhmi = app.rhmiApplication;
        this._img = Object.create(null);      // 按组件维护动态图像状态。
        this._visible = Object.create(null);  // 页面名映射到是否可见。
        this._visHandlers = [];
        this._focus = Object.create(null);    // 页面名映射到焦点状态，被原生弹窗覆盖时为 false。
        this._focusHandlers = [];
        this.timing = { png: 0, push: 0 };    // 编码并传给 HMI 图像的耗时，单位毫秒。
        this._cnText = new HmiText();
        // 构建时生成 iDrive 8 描述，由隐藏标签识别。iDrive 8 的按钮为含 PrimaryText 和 FrequencyText 等字段的列表行，无下拉框。
        this.id8 = !!(this.rhmi && this.rhmi.getByName && this.rhmi.getByName('KIT_HMI_ID8'));
        if (this.id8) log.info('ui: iDrive 8 screens');
    }
    /**
     * 将不适用于当前 iDrive 8 控件的 iDrive 7 单元格名映射为新名。按钮的 Text 改为 PrimaryText，标签保留 Text。
     */
    _cell(c, cell) {
        if (!this.id8 || !CELLS8[cell]) return cell;
        const d = c && c._uiDescription, r = d && d.rows && d.rows[0];
        return r && Object.prototype.hasOwnProperty.call(r, cell) ? cell : CELLS8[cell];
    }
    comp(name) {
        const c = this.rhmi && this.rhmi.getByName(name);
        if (!c) log.warn('no RHMI component named ' + name);
        return c;
    }
    _try(what, p) {
        let timer;
        const slow = new Promise((res) => { timer = setTimeout(() => { log.warn(what + ': no answer from HMI after 4 s'); res(); }, 4000); });
        return Promise.race([Promise.resolve(p), slow]).catch((e) => log.warn(what + ': ' + e)).then((v) => { clearTimeout(timer); return v; });
    }

    text(name, text, row, cell) {
        const c = this.comp(name);
        if (c && !row && (!cell || cell === 'Text') && this.display) this.display.label(name, text);   // 窄栏同步更新文字。
        return c ? this._try('text ' + name, this._cnText.set(c, name, row || 0, this._cell(c, cell || 'Text'), text)) : Promise.resolve();
    }
    /** 通过 ui.cells 设置一行的多个字段，例如 LIST 第 3 行的 Text1stCol 和 Text2ndCol。 */
    cells(name, row, obj) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        return Promise.all(Object.keys(obj).map((k) => this._try('cell ' + name + '.' + k, this._cnText.set(c, name, row, this._cell(c, k), obj[k]))));
    }
    /** 设置下拉菜单选中行。 */
    selected(name, row) {
        const c = this.comp(name);
        return c ? this._try('selected ' + name, c.setValue('SelectedItem', row, 'UInt')) : Promise.resolve();
    }
    rows(name, n) { const c = this.comp(name); return c ? this._try('rows ' + name, c.setRowCount(n)) : Promise.resolve(); }
    visible(name, on) { const c = this.comp(name); return c ? this._try('visible ' + name, c.setProperty('Visible', on ? 1 : 0, 'UInt')) : Promise.resolve(); }
    enabled(name, on) { const c = this.comp(name); return c ? this._try('enabled ' + name, c.setProperty('Enabled', on ? 1 : 0, 'UInt')) : Promise.resolve(); }
    checked(name, on, row) {
        const c = this.comp(name);
        if (!c) return Promise.resolve();
        if (this.id8) return this._try('checked ' + name, this._cnText.set(c, name, row || 0, 'FrequencyText', on ? 'On' : 'Off'));
        // setValue 会在必要时创建行，setRowSelected 只检查行是否存在。
        const p = c.setValue(row || 0, 'eParam_RowSelected', !!on, 'Bool');
        return this._try('checked ' + name, p);
    }
    /** 点击时调用 fn({ row, value })。 */
    onClick(name, fn) {
        const c = this.comp(name);
        if (c) c.on('action', (ev) => { log.info('click ' + name); Promise.resolve().then(() => fn(ev || {})).catch((e) => log.error('click ' + name, e)); });
    }
    open(stateName) { return this._try('open ' + stateName, this.rhmi.openState(stateName)); }
    close(stateName) { return this._try('close ' + stateName, this.rhmi.closeState(stateName)); }
    isVisible(stateName) { return !!this._visible[stateName]; }
    /** 当前可见页被 HMI 弹窗覆盖时返回 false。 */
    hasFocus(stateName) { return this._focus[stateName] !== false; }
    onFocus(fn) { this._focusHandlers.push(fn); }
    _setFocus(stateName, on) {
        if (this.hasFocus(stateName) === on) return;
        this._focus[stateName] = on;
        log.info('state ' + stateName + (on ? ' has focus again' : ' covered by an HMI popup'));
        this._focusHandlers.forEach((fn) => { try { fn(stateName, on); } catch (e) { log.error(e); } });
    }
    /** 忘记 HMI 的当前画面，强制提交下一帧。 */
    _invalidate() { Object.keys(this._img).forEach((k) => { this._img[k].lastPx = null; }); }
    onVisible(fn) { this._visHandlers.push(fn); }
    _setVisible(stateName, on) {
        if (this._visible[stateName] === on) return;
        this._visible[stateName] = on;
        if (on) this._focus[stateName] = true;
        if (on) Object.keys(this._img).forEach((k) => { this._img[k].lastPx = null; });      // 强制提交下一帧。
        log.debug('state ' + stateName + (on ? ' visible' : ' hidden'));
        this._visHandlers.forEach((fn) => { try { fn(stateName, on); } catch (e) { log.error(e); } });
    }

    /**
     * 在图像单元格中显示 Canvas 或 PNG Buffer。通过安装时授予访问权限的 rhmiData/resources 向 HMI 提供 PNG，使用应用 ResourceBundle 的句柄。
     * setValue 返回后 HMI 仍会异步加载图像。若马上释放上一帧，启动初期加载慢时曾黑屏约 0.5 秒。保留上一帧直到再下一帧，使用 4 个轮转文件，并通过临时文件重命名保证 HMI 只读到完整文件。
     */
    image(name, img, cell) {
        if (this.display) return this.display.present(name, img, (n, cv) => this._image(n, cv, cell));
        return this._image(name, img, cell);
    }
    _image(name, img, cell) {
        const st = this._img[name] || (this._img[name] = { n: 0, live: [], busy: null, next: null });
        // 有一帧正在传输时，仅保留最新待传帧。
        if (st.busy) { st.next = img; return st.busy; }
        const run = async (frame) => {
            const c = this.comp(name);
            if (!c) return;
            // 画面未变时跳过耗时的编码和推送，例如停车时。每 5 秒或页面重开时强制重传一次以防 HMI 丢失图像。
            const px = Buffer.isBuffer(frame) ? null : Buffer.from(frame.d.buffer, frame.d.byteOffset, frame.d.length);
            if (px && st.shown && st.lastPx && Date.now() - st.lastPush < 5000 && px.equals(st.lastPx)) return;
            const rb = this.rhmi.getResourceBundle();
            // 每次运行重新命名文件。HMI 按路径记忆状态，沿用前次名称可能拒绝读取。
            let file = path.join(RHMI_RES, 'dyn_' + RUN_TAG + '_' + name.toLowerCase() + '_' + (st.n++ % 4) + '.png');
            const t0 = Date.now(), first = !st.shown;
            const png = Buffer.isBuffer(frame) ? frame : frame.png();
            const t1 = Date.now();
            file = writeFrame(file, png);
            if (first) log.info('image ' + name + ': png written ' + (Date.now() - t0) + ' ms');
            try { await rb.createResourceHandles([file]); } catch (e) { frameRefused(file, e); throw e; }
            const handle = rb.getResourceHandle(file);
            if (first) log.info('image ' + name + ': handle ' + JSON.stringify(handle));
            await c.setValue(0, cell || 'Graphic', handle, 'Asset');
            this.timing.png += t1 - t0; this.timing.push += Date.now() - t1;       // 用于循环性能日志。
            if (px) { st.lastPx = Buffer.from(px); st.lastPush = Date.now(); }       // 复制数据，因为调用者可能马上重用 Canvas。
            if (first) { st.shown = true; log.info('image ' + name + ': shown after ' + (Date.now() - t0) + ' ms'); }
            // 保留正在显示以及上一张图，HMI 可能仍在切换，释放更旧的图。
            st.live = st.live.filter((f) => f !== file).concat([file]);
            while (st.live.length > 2) {
                const old = st.live.shift();
                rb.destroyResourceHandles([old]).catch((e) => { if (!st.destroyWarned) { st.destroyWarned = true; log.warn('destroy handle: ' + e); } });
            }
        };
        st.busy = run(img).catch((e) => log.warn('image ' + name + ': ' + e)).then(() => {
            st.busy = null;
            if (st.next) { const n = st.next; st.next = null; return this._image(name, n, cell); }
        });
        return st.busy;
    }
}


/*
 * app.json 的 startWidget 定义主页组件。
 * 依据 MainApp 和行车记录仪应用，build.py 随包生成 rhmiDataStartWidget/。MainApp 在主页加入组件选项，放置时必要情况下启动应用，并用 OnlineApp 的 startWidgetInitialized 传给应用。
 * 同一组件可以有多个 spawn，分别用 spawnId 调用 setValue。widgetSize=1 为小组件，其他值为大组件。
 * MainApp 通过 CREATE_START_WIDGET_RHMI_APP 和随后 SEND_EVENTS 转发放置、关闭、尺寸、可见性和点击事件。较旧 SDK 仅支持前者，patchStartWidgetEvents() 补上后者。
 */
function patchStartWidgetEvents(app) {
    const orig = app._createStartWidgetRhmiApplication;
    if (typeof orig !== 'function') { log.warn('widget: this SDK has no start widget support'); return; }
    const replay = (self, cfg, list) => {
        (list || []).forEach((ev) => {
            const c = self.startWidgetRhmiApplication && self.startWidgetRhmiApplication.getById(Number(ev.componentId));
            if (!c) return;
            if (cfg.components && cfg.components[ev.componentId]) Object.assign(c.spawnedInstances, cfg.components[ev.componentId]);
            const inst = (id) => (c.spawnedInstances[id] = c.spawnedInstances[id] || {});
            if (ev.type === 'created') { Object.assign(inst(ev.spawnId), { context: ev.context }, ev.widgetSize !== undefined ? { widgetSize: ev.widgetSize } : {}); c.emit('created', { spawnId: ev.spawnId, context: ev.context }); }
            else if (ev.type === 'resize') { inst(ev.spawnId).widgetSize = ev.widgetSize; c.emit('resize', { spawnId: ev.spawnId, widgetSize: ev.widgetSize }); }
            else if (ev.type === 'create') c.emit('create', { widgetSize: ev.widgetSize });
            else if (ev.type === 'action') c.emit('action', { spawnId: ev.spawnId, context: ev.context });
            else if (ev.type === 'visible') c.emit('visible', { spawnId: ev.spawnId, visible: ev.visible });
            else if (ev.type === 'abort' || ev.type === 'destroyed') { delete c.spawnedInstances[ev.spawnId]; c.emit(ev.type, { spawnId: ev.spawnId }); }
        });
    };
    app._createStartWidgetRhmiApplication = function (raw) {
        let cfg = null;
        try { cfg = JSON.parse(raw && raw.configData); } catch (e) { /* 由 SDK 报告。 */ }
        if (cfg && cfg.command === 'SEND_EVENTS') {
            // 将 HMI 送给 MainApp 的原始 RHMI 事件直接交给组件解析。
            const sw = this.startWidgetRhmiApplication;
            Object.keys(cfg.rhmiEvents || {}).forEach((id) => {
                const c = sw && sw.getById(Number(id));
                if (c) (cfg.rhmiEvents[id] || []).forEach((e) => { try { c.parseUserEvent(e); } catch (err) { log.warn('widget event: ' + err); } });
            });
            return Promise.resolve({});
        }
        return Promise.resolve(orig.call(this, raw)).then((r) => {
            if (cfg && Array.isArray(cfg.events)) replay(this, cfg, cfg.events);
            return r || {};
        });
    };
}

class Widget {
    constructor(spec) {
        this.spec = spec || {};
        this.comp = null;
        this.vis = Object.create(null);      // spawnId 映射至可见状态，未知时按可见处理。
        this._img = Object.create(null);
        this._change = [];
        this._tap = [];
        this.timing = { png: 0, push: 0 };
    }
    get ready() { return !!this.comp; }
    /** 返回已放置组件以及各自的 spawnId、big、visible。 */
    instances() {
        if (!this.comp) return [];
        return Object.keys(this.comp.spawnedInstances || {}).map((k) => {
            const i = this.comp.spawnedInstances[k] || {};
            return { spawnId: Number(k), big: i.widgetSize !== 1, size: i.widgetSize, visible: this.vis[k] !== false };
        });
    }
    /** 判断主页是否有组件正在显示。 */
    active() { return this.instances().some((i) => i.visible); }
    onChange(fn) { this._change.push(fn); }
    onTap(fn) { this._tap.push(fn); }
    _changed(why) { log.info('widget ' + why + ': ' + JSON.stringify(this.instances())); this._change.forEach((fn) => { try { fn(why); } catch (e) { log.error(e); } }); }
    attach(rhmiApp) {
        const name = SPEC.id.toUpperCase() + '_WIDGET';
        const c = rhmiApp && rhmiApp.getByName(name);
        if (!c) { log.warn('widget: no component ' + name); return; }
        this.comp = c;
        c.on('created', (e) => { this.vis[e.spawnId] = true; this._static(e.spawnId); this._changed('placed'); });
        c.on('resize', (e) => { this._forget(e.spawnId); this._changed('resized'); });
        c.on('visible', (e) => { this.vis[e.spawnId] = !!e.visible; if (e.visible) this._forget(e.spawnId); this._changed(e.visible ? 'shown' : 'hidden'); });
        ['abort', 'destroyed'].forEach((n) => c.on(n, (e) => { delete this.vis[e.spawnId]; this._drop(e.spawnId); this._changed('removed'); }));
        c.on('action', (e) => { log.info('widget tapped (' + e.spawnId + ')'); this._tap.forEach((fn) => { try { fn(e); } catch (err) { log.error(err); } }); });
        this.instances().forEach((i) => this._static(i.spawnId));
        this._changed('ready');
    }
    _forget(spawnId) { const st = this._img[spawnId]; if (st) st.lastPx = null; }
    /** 移除组件后释放句柄以及 RAM 或资源目录中的图像。 */
    _drop(spawnId) {
        const st = this._img[spawnId];
        delete this._img[spawnId];
        if (st && st.live.length && this.comp) this.comp.getResourceBundle().destroyResourceHandles(st.live).catch(() => {});
        for (let k = 0; k < 4; k++) {
            const f = 'dyn_' + RUN_TAG + '_w' + spawnId + '_' + k + '.png';
            [FRAME_DIR, RHMI_RES].forEach((d) => { try { fs.unlinkSync(path.join(d, f)); } catch (e) { /* 资源已经不存在。 */ } });
        }
    }
    /** app.json 的 startWidget.cells 定义固定单元格，每个放置实例填写一次。 */
    _static(spawnId) {
        const cells = this.spec.cells || {};
        Object.keys(cells).forEach((k) => {
            const [value, type] = cells[k];
            this.set(spawnId, k, value, type);
        });
    }
    set(spawnId, cell, value, type) {
        if (!this.comp) return Promise.resolve();
        if ((type || 'Text') === 'Text') value = widgetText(value);
        return Promise.resolve(this.comp.setValue(Number(spawnId), cell, value, type || 'Text'))
            .catch((e) => log.warn('widget ' + cell + ': ' + e));
    }
    /** 将 Canvas 生成的图送到放置的组件，单元格见 startWidget.image。 */
    image(spawnId, img) {
        const st = this._img[spawnId] || (this._img[spawnId] = { n: 0, live: [], busy: null, next: null });
        if (st.busy) { st.next = img; return st.busy; }
        const cell = this.spec.image || 'BackgroundImage1';
        const run = async (frame) => {
            if (!this.comp) return;
            const px = Buffer.from(frame.d.buffer, frame.d.byteOffset, frame.d.length);
            if (st.lastPx && Date.now() - st.lastPush < 5000 && px.equals(st.lastPx)) return;
            const rb = this.comp.getResourceBundle();
            let file = path.join(RHMI_RES, 'dyn_' + RUN_TAG + '_w' + spawnId + '_' + (st.n++ % 4) + '.png');
            const t0 = Date.now(), png = frame.png(), t1 = Date.now();
            file = writeFrame(file, png);
            try { await rb.createResourceHandles([file]); } catch (e) { frameRefused(file, e); throw e; }
            await this.comp.setValue(Number(spawnId), cell, rb.getResourceHandle(file), 'Asset');
            this.timing.png += t1 - t0; this.timing.push += Date.now() - t1;
            if (!st.lastPush) log.info('widget ' + spawnId + ': first image in ' + (Date.now() - t0) + ' ms');
            st.lastPx = Buffer.from(px); st.lastPush = Date.now();
            st.live = st.live.filter((f) => f !== file).concat([file]);
            while (st.live.length > 2) rb.destroyResourceHandles([st.live.shift()]).catch(() => {});
        };
        st.busy = run(img).catch((e) => log.warn('widget image ' + spawnId + ': ' + e)).then(() => {
            st.busy = null;
            if (st.next) { const n = st.next; st.next = null; return this.image(spawnId, n); }
        });
        return st.busy;
    }
    /**
     * 至少有一个可见组件时，以约 fps 次每秒对各组件调用 draw(instance)。绘制完成后逐个提交，传输阻塞时可跳帧。
     */
    loop(fps, draw) {
        let frames = 0;
        const tick = async () => {
            // 为每个已放置组件绘制，避免遗漏可见性事件时画面长期空白。
            const list = this.instances();
            if (list.length) {
                for (const i of list) {
                    try { const cv = await draw(i); if (cv) this.image(i.spawnId, cv); } catch (e) { log.error('widget draw', e); }
                }
                if (++frames % 3 === 0 && typeof global.gc === 'function') { try { global.gc(); } catch (e) { /* 忽略异常。 */ } }
                if (frames % 200 === 0) {
                    log.info('widget loop: png ' + Math.round(this.timing.png / 200) + ' ms, hmi ' + Math.round(this.timing.push / 200) + ' ms per frame');
                    this.timing.png = 0; this.timing.push = 0;
                }
            }
            setTimeout(tick, list.length ? 1000 / Math.max(1, typeof fps === 'function' ? fps() : fps) : 1000);
        };
        setTimeout(tick, 0);
    }
}

/* 通用设置页面。 */
// 由 ctx.settingsRow 注册的自定义项出现在 Kit 设置页底部。
const settingsRows = [];
function wireSettings(ctx) {
    const { ui, settings } = ctx;
    // 隐藏设置没有对应页面控件。
    const schema = settings.schema.filter((s) => !s.hidden);
    // 普通设置页，也可使用应用配置 settings=true 的菜单页。
    if (!schema.length || !schema.some((s) => ui.comp('SET_' + s.key.toUpperCase()))) return;
    // iDrive 7 下拉选项与构建脚本生成的顺序相同。iDrive 8 每个设置占一行，显示标签和值，按下前进到下一选项。
    const values = (s) => (ui.id8 ? null : s.type === 'choice' ? (s.options || []).map((o) => o[0]) : s.type === 'number' ? s.steps || [] : null);
    const refresh = () => Promise.all(schema.map((s) => {
        const comp = 'SET_' + s.key.toUpperCase();
        if (!ui.comp(comp)) return null;
        // 按 when 依赖的其他设置决定是否显示。
        if (s.when) ui.visible(comp, settings.shown(s));
        if (s.type === 'bool' && !ui.id8) return Promise.all([ui.text(comp, s.label), ui.checked(comp, !!settings.get(s.key))]);
        if (values(s)) return ui.selected(comp, Math.max(0, values(s).indexOf(settings.get(s.key))));
        // 其他类型的宽屏设置按钮分两行显示标签及当前值。
        return ui.cells(comp, 0, { Text1stRow: s.label, Text2ndRow: settings.display(s.key) });
    }));
    schema.forEach((s) => {
        const comp = 'SET_' + s.key.toUpperCase();
        if (values(s)) {
            // 选中下拉行后由 HMI 显示当前值。
            ui.onClick(comp, (ev) => {
                const v = values(s)[ev && ev.row];
                if (v !== undefined && v !== settings.get(s.key)) settings.set(s.key, v);
            });
        } else ui.onClick(comp, () => { settings.cycle(s.key); return refresh(); });
    });
    // Kit 控屏时用 sheet.js 覆盖页面，否则使用 HMI 原生设置。两种视图共用设置值。
    settings.onChange(() => { if (!ctx.display.sheet) refresh(); });
    if (ui.comp('BTN_SETTINGS')) {
        ui.onClick('BTN_SETTINGS', () => {
            const d = ctx.display;
            if (d.sheet && d.sheet.settings) { d.closeSheet(); return null; }
            // 末行用于二维码日志，便于无法使用 SSH 的用户反馈问题。
            const qrRow = { label: 'QR log', value: 'The app\'s log as codes to photograph', open: () => qrLogSheet({ file: LOG_FILE, app: SPEC.id, version: SPEC.version }) };
            const sh = listSheet(settings, null, { version: SPEC.version, extra: () => settingsRows.concat([qrRow]) });
            sh.settings = true;
            sh.onClose = () => refresh();
            if (d.openSheet(sh)) return null;
            return refresh().then(() => ui.open('SETTINGS'));
        });
    }
    return refresh();
}

// 主页组件文字保持 ASCII。它使用独立 StringBundle，缺少应用的 SID_CN_DYNAMIC 槽，不能通过这些 StringId 传 Unicode。
function widgetText(s) {
    return String(s).replace(/°/g, '').replace(/[^\x20-\x7e]/g, '');
}

/* 应用运行入口。 */
async function run(impl) {
    try { return await runInner(impl); } catch (e) {
        // 记录异常后继续运行。车机 CorruptAppsHandler 在应用意外退出时清除数据，再发生一次可能卸载自定义应用。
        fileLog('FATAL', 'start failed: ' + (e && e.stack || e));
        throw e;
    }
}
async function runInner(impl) {
    const app = new OnlineApp();
    log.info('starting ' + SPEC.id + ' ' + SPEC.version);
    // 车机缺失的可选接口由安装器根据 app.json 的 _optional 跳过。
    try {
        const missing = JSON.parse(fs.readFileSync(path.join(__dirname, 'missing-interfaces.json'), 'utf8'));
        Object.keys(missing).forEach((i) => log.warn('this unit has no ' + i + ' - running without it: ' + missing[i]));
    } catch (e) { /* 没有缺失接口。 */ }
    // 参考 BMW M Laptimer 的生命周期。状态通道开启即报告 ACTIVE，否则 MainApp 会停止刚启动的应用。后续上报 HMI 可见性，在 MainApp 要求关闭时退出。
    const active = () => Promise.resolve().then(() => app.registerActive())
        .then(() => log.info('registered active')).catch((e) => log.warn('registerActive: ' + e));
    app.on('appStatusProxyReady', active);
    app.on('shutdown', () => { log.info('shutdown requested by MainApp'); setTimeout(() => process.exit(0), 200); });
    // MainApp 在当前或之后放置主页组件时将它交给应用。
    const widget = new Widget(SPEC.startWidget);
    if (SPEC.startWidget) {
        patchStartWidgetEvents(app);
        app.on('startWidgetInitialized', (rhmiApp) => { log.info('widget initialized'); widget.attach(rhmiApp); });
    }
    await app.start();
    active();
    const settings = new Settings(SPEC.settings);
    // app.json 的 autostart=true 时，平台可直接执行 impl.background(bg)。bg 提供 app、log、settings、signals、spec、dataDir，其返回值作为 impl.start 的 ctx.background。
    let background = null;
    if (impl && impl.background) {
        try {
            background = await impl.background({ app, log, settings, signals: require('./signals'), spec: SPEC, dataDir: DATA_DIR });
        } catch (e) { log.error('background start: ' + (e && e.stack || e)); }
        if (!app.rhmiApplication) { log.info('no screens for this start: running in the background'); return; }
    }
    if (!app.rhmiApplication) {
        // SDK 没有创建页面时保持进程空闲。车机可能在一次崩溃后删除数据，再崩溃时卸载，见问题 #39。
        log.error('the SDK created no RHMI application, so the app has no screens and does not start. ' +
            'Causes: the SDK config has rhmiLoadingEnabled off (an SDK extracted from a newer donor app; build.py ' +
            'turns it on - rebuild the app), a CONFIG_STATE start, or the HMI could not load the app\'s resources ' +
            '(see the SDK_ lines above). Idle until MainApp stops it.');
        return;
    }
    const ui = new Ui(app);
    const display = new Display(ui, log, SPEC, settings, () => themes.theme(settings.get('theme')));
    ui.display = display;
    const ctx = {
        app, ui, settings, log, spec: SPEC, dataDir: DATA_DIR, display, widget, background,
        signals: require('./signals'),
        theme: () => themes.theme(settings.get('theme')),
        /**
         * controller.grab(true) 在页面可见时接管旋钮旋转、按下和倾斜。BACK、MENU 和触摸仍有效。
         * 通过 FrontCCU 信号读取控制器事件，需要 GPU 和 HMI 中的 mgu-inputgate.so。用 grab(false) 释放。
         */
        // 抢占时 onInput(fn) 接收 HMI 未处理的控制器事件，字段同 FrontCCU.statusRotaryEncoderState，枚举以数值传递。
        controller: { grab(on) { display.grab(on); }, onInput(fn) { display.onCcu = fn; } },
        /**
         * 使用触摸或旋钮激活选项卡 i 时调用 onTab 的 fn(i)。Kit 控屏下若同时关闭覆盖面板，则调用 fn(i,true)。
         */
        onTab(fn) { display.onTab = fn; },
        /** Kit 控屏时，onTap(fn) 以应用绘图坐标调用 fn(x,y)。 */
        onTap(fn) { display.onTap = fn; },
        /**
         * Kit 控屏时，onTouch(fn) 传入阶段和绘图坐标。1 按下、2 移动、3 抬起。按下返回 true 时应用接管整次手势，不再触发 Kit 点击或滚动。
         */
        onTouch(fn) { display.onTouch = fn; },
        /**
         * settingsRow 添加 GPU 设置页底部的自定义项。value 为文字或求值函数，open() 打开 sheet.js 面板，面板返回 close 时回到设置。原生设置页不显示这些项。
         */
        settingsRow(row) { if (row && row.label) settingsRows.push(row); },
        /** 在当前页之上显示 sheet.js 面板。软件等不支持的渲染路径返回 false。 */
        sheet(sh) { return display.openSheet(sh); },
        /** peekVolume(ms) 让系统音量条透过页面显示指定毫秒数，不支持时返回 false。 */
        peekVolume(ms) { return display.peekVolume(ms); },
        /** Kit 控屏时 hideButton(id) 隐藏已由页面控件代替的按钮。 */
        hideButton(id) { display.hideButton(id); },
        /** 登记 mgu-render 视频帧文件（/dev/shm/mgu-video-<名称>），供 Recorder.video() 引用。 */
        video(id, file) { return display.video(id, file); },
        /** 渲染器是否报告视频能力（mgu-render/1 的 X_READY caps 含 16）。 */
        videoSupported() { return display.videoSupported(); },
        /**
         * cv.scroll=true 时，手指拖动或旋钮滚动调用 onScroll 的 fn(dy)，正值向下滚，尽头返回 false。
         * 若 cv.scroll 提供 y 和 bar 的矩形，焦点先走过 y 上方按钮，再以滚动条高亮标识列表。
         */
        onScroll(fn) { display.onScroll = fn; },
        /**
         * GPU 渲染器、触摸路由或布局变化时调用 onLayout 的 fn()，便于只在数据变化时刷新的应用重绘。
         */
        onLayout(fn) { display.onLayout(fn); },
        /** 提供画一帧的可复用 Recorder，绘制后传给 ui.image。 */
        canvas(w, h) { return display.canvas(w, h); },
        /**
         * stateName 可见时执行 fn。GPU 路径按刷新率调用，最高 60 帧每秒，软件路径以约 fps 运行。
         */
        loop(stateName, fps, fn) {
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
                // 软件帧会分配图像和 PNG 缓冲，Node 8 回收较慢，可能撞到平台内存限制而退出，需要定期回收。
                if (!gpuOn() && frames % 3 === 0 && typeof global.gc === 'function') { try { global.gc(); } catch (e) { /* 忽略异常。 */ } }
                if (frames % (gpuOn() ? 600 : 100) === 0) {
                    const n = gpuOn() ? 600 : 100, tm = ui.timing, png = Math.round(tm.png / n), push = Math.round(tm.push / n), all = (spent / n).toFixed(1);
                    log.info('loop ' + stateName + ': ' + all + ' ms per frame in JS' + (gpuOn() ? ' (GPU renderer)' : ' (draw ' + Math.max(0, all - png - push) + ', png ' + png + ', hmi ' + push + '; asked for ' + fps + ' fps)'));
                    spent = 0; tm.png = 0; tm.push = 0;
                }
                schedule(dt);
            };
            const schedule = (dt) => {
                if (!on || timer !== null || running) return;
                if (gpuOn()) {
                    // 渲染器能接下一帧时发送 tick。内容没变时不发帧，稍后再试。有帧发出后最多等待 250 毫秒作为保底。
                    timer = setTimeout(tick, display.gpu.waiting ? 250 : 16);
                } else timer = setTimeout(tick, Math.max(15, 1000 / fps - (dt || 0)));
            };
            display.onTick(() => {
                // 等渲染器 tick。渲染器退出时退回定时器。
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
        },
    };

    // 仅当菜单未通过 settings=true 集成设置时才有独立 SETTINGS 状态，例如 Doom 的菜单自带设置。
    const settingsScreen = !!(SPEC.settings && SPEC.settings.length) && !(SPEC.screens || []).some((s) => s.settings === true);
    // 跟踪应用各状态和 HMI 设置页的可见性。离开后暂停渲染，打开原生设置时让出当前页面。
    const tracked = (SPEC.screens || []).concat(settingsScreen ? [{ name: 'SETTINGS' }] : []);
    tracked.forEach((s) => {
        const st = ui.comp(s.name);
        if (st && st.on) st.on('visible', (ev) => ui._setVisible(s.name, !!(ev && ev.visible)));
        // HMI 的选项、告警或电话弹窗抢焦点后隐藏 GPU 覆盖层，让弹窗完整显示。
        if (st && st.on) st.on('focus', (ev) => ui._setFocus(s.name, !(ev && ev.focus === false)));
    });
    ui.rhmi.on('applicationStackChanged', (stack) => {
        const shown = stack && Object.keys(stack).length > 0 && ('ROOT_APP' in stack);
        Promise.resolve().then(() => (shown ? app.registerHmiVisible() : app.unregisterHmiVisible()))
            .catch((e) => log.warn('hmi visible: ' + e));
        const open = [].concat.apply([], Object.keys(stack || {}).map((k) => stack[k] || []));
        tracked.forEach((s) => {
            const st = ui.comp(s.name);
            if (st) ui._setVisible(s.name, open.indexOf(st.getId ? st.getId() : -1) >= 0);
            // 从主页或其他应用回来时，HMI 有时不报告焦点恢复，应用需要恢复画面。
            if (st && shown && ui.isVisible(s.name)) ui._setFocus(s.name, true);
        });
    });

    // 应用图块先绑定主页面，和 BMW 自带应用一样，点击时仅打开已映射状态。
    const mainName = (SPEC.screens && SPEC.screens[0] && SPEC.screens[0].name) || 'MAIN';
    let entryUuids = [];
    try {
        const appDesc = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'rhmiData', 'application.json'), 'utf8'));
        entryUuids = ((appDesc.application && appDesc.application.entryPoints) || []).map((e) => e.uuid);
    } catch (e) { log.warn('no rhmiData/application.json: ' + e); }
    const mainState = ui.comp(mainName);
    const mapped = {};
    await Promise.all(entryUuids.map((uuid) => ui.rhmi.mapEntryState(uuid, mainState)
        .then(() => { mapped[uuid] = true; log.info('mapped entry ' + uuid + ' -> ' + mainName); })
        .catch((e) => log.error('map entry state', e))));
    let opening = null;
    // 点击刚启动应用时 HMI 可能返回 INVALID_UUID 或 INVALID_COMPONENTID。每隔 0.8 秒重试，使用户无需第二次点击。
    const openEntry = (uuid, tries) => {
        if (opening) return opening;   // MainApp 可能重复发送相同的点击。
        let again = false;
        const map = mapped[uuid] ? Promise.resolve() : ui.rhmi.mapEntryState(uuid, mainState).then(() => { mapped[uuid] = true; });
        opening = map
            .then(() => (mainState && mainState.updateResources ? mainState.updateResources().catch(() => {}) : null))
            .then(() => ui.rhmi.openEntryState(uuid))
            .then(() => ui._setVisible(mainName, true))
            .catch((e) => {
                if ((tries || 1) > 1 && /INVALID/.test(String(e && e.message ? e.message : e) + ' ' + JSON.stringify(e || {}))) again = true;
                else log.error('open entry state', e);
            })
            .then(() => {
                opening = null;
                if (again) setTimeout(() => openEntry(uuid, tries - 1), 800);
            });
        return opening;
    };
    // 点击主页组件时打开应用。
    widget.onTap(() => { if (entryUuids[0]) openEntry(entryUuids[0]); });
    app.on('entryPointExecute', (uuid, reason, name) => {
        log.info('entry point ' + name + ' (' + reason + ')');
        openEntry(uuid);
    });

    // 给 HMI 的界面调用无响应时不能阻塞启动，MainApp 会一直显示加载状态直到 initialized() 被调用。
    const step = (what, p, ms) => {
        let timer;
        return Promise.race([
            Promise.resolve(p).then(() => log.info(what + ' done')),
            new Promise((res) => { timer = setTimeout(() => { log.warn(what + ' still pending after ' + ms + ' ms, continuing'); res(); }, ms); }),
        ]).catch((e) => log.error(what, e)).then(() => clearTimeout(timer));
    };
    // 菜单首次打开前向 HMI 提交各行，否则列表为空。BMW 自带应用在打开状态前经 updateResources 做这一步。画布页跳过，否则后续 createResourceHandles 可能返回 INVALID_VALUE。
    await step('screen resources', Promise.all((SPEC.screens || []).filter((s) => s.kind !== 'canvas')
        .concat(settingsScreen ? [{ name: 'SETTINGS' }] : [])
        .map((s) => ui.comp(s.name)).filter((st) => st && st.updateResources)
        .map((st) => st.updateResources())), 4000);
    await step('settings screen', wireSettings(ctx), 3000);
    if (impl && impl.start) await step('app start', Promise.resolve().then(() => impl.start(ctx)), 5000);
    await app.initialized();
    log.info('initialized (start reason ' + app.startReason + ')');
    // 图块或收藏入口可能在安装监听前就发送执行通知，此时像 M Laptimer 一样主动打开页面。
    const lastEntry = app.getLastExecutedEntryPointUuid && app.getLastExecutedEntryPointUuid();
    if (lastEntry && ['ENTRY_POINT', 'BOOKMARK', 'LUM'].indexOf(String(app.startReason)) >= 0) openEntry(lastEntry, 6);
    process.on('unhandledRejection', (e) => log.error('unhandled', e));
    return ctx;
}

module.exports = { run, log, Settings, SPEC };
