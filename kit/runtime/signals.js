'use strict';
/**
 * 通过 SOME/IP 读取实车信号。
 * 安装器使用 BMW oapgen，将 app.json 的 signals 转成 manifest 后，根据车机总目录 /etc/oap/someip/someip-interfaces.json 生成应用私有 oap_<uid>/someipInterfaces/。流程与 MainApp 一致，应用可使用清单中声明的接口和字段。
 * signals.watch 接受接口名、实例号和字段回调。车机提供方响应后 sub.available 为 true。
 */
const fs = require('fs');
const path = require('path');

let someip = null;
try { someip = require('someip'); } catch (e) { /* 主机预览或未安装。 */ }

const APP_ROOT = path.resolve(__dirname, '..', '..', '..');
const DIRS = [path.join(APP_ROOT, 'someipInterfaces'), path.join(__dirname, '..', '..', 'someipdefs')];

// 在应用 Promise 链内直接调用 buildProxy 或 init 可能与 SDK 的 SOME/IP 流量冲突，导致主线程等 futex 锁。按 SDK 的做法通过新的 setImmediate 回调逐个执行。
// 设置两个串行队列，方法调用和诊断链路所用的代理操作优先于 watch() 初始化，避免请求排在数十次订阅之后。
// 最多连续运行 URGENT_RUN 个优先任务后处理一个订阅，防止连续 UDS 请求导致转速和挡位订阅饿死。
const lanes = [[], []];         // 队列顺序为优先调用、订阅初始化。
const URGENT_RUN = 4;
let running = false, urgentRun = 0;
function pump() {
    if (running) return;
    const setup = lanes[1].length > 0 && (!lanes[0].length || urgentRun >= URGENT_RUN);
    const job = setup ? lanes[1].shift() : lanes[0].shift();
    if (!job) return;
    urgentRun = setup ? 0 : urgentRun + 1;
    running = true;
    setImmediate(() => {
        let p;
        try { p = Promise.resolve(job.fn()); } catch (e) { p = Promise.reject(e); }
        p.then(job.resolve, job.reject).then(() => { running = false; pump(); });
    });
}
function nativeTick(fn, urgent) {
    return new Promise((resolve, reject) => { lanes[urgent ? 0 : 1].push({ fn, resolve, reject }); pump(); });
}

function loadConfig(iface) {
    const f = iface.replace(/\./g, '_') + '.json';
    for (const d of DIRS) {
        try { return JSON.parse(fs.readFileSync(path.join(d, f), 'utf8')); } catch (e) { /* 调度下一项。 */ }
    }
    throw new Error('no SOME/IP config for ' + iface + ' (add it to app.json "signals")');
}

/**
 * 创建代理并订阅字段。handlers 是字段名到回调的映射。带 getter 的字段先通过 getValue() 读一次，无需等待变更通知。
 * opts.pollMs 可在提供方可用时重新读取字段，例如 BMW x_call 的胎压字段只读不订阅。
 */
async function watch(iface, instance, handlers, log, opts) {
    const res = { iface, available: false, proxy: null, error: null, shutdown: () => Promise.resolve() };
    if (!someip) { res.error = 'someip native module not available'; return res; }
    try {
        const cfg = loadConfig(iface);
        const p = await nativeTick(() => someip.buildProxy(cfg, String(instance)).then((px) => px.init().then(() => px)));
        res.proxy = p;
        res.shutdown = () => Promise.resolve().then(() => p.shutdown && p.shutdown()).catch(() => {});
        const fields = Object.keys(handlers || {});
        const fetchAll = () => fields.forEach((f) => {
            if (cfg.fields && cfg.fields[f] && cfg.fields[f].getter) {
                p.getValue(f, 3000).then((v) => handlers[f](v)).catch(() => {});
            }
        });
        await nativeTick(() => {
            try { return p.subscribeToAvailability((a) => { res.available = !!a; if (a) setImmediate(fetchAll); }); } catch (e) { return null; /* 兼容旧版绑定。 */ }
        });
        for (const f of fields) {
            try {
                await nativeTick(() => p.subscribe({ name: f, onReceive: (v) => { try { handlers[f](v); } catch (e) { if (log) log.warn(iface + '.' + f + ': ' + e); } } }));
            } catch (e) {
                if (log) log.warn('subscribe ' + iface + '.' + f + ': ' + e);
            }
        }
        if (p.isAvailable && p.isAvailable()) { res.available = true; fetchAll(); }
        if (opts && opts.pollMs) setInterval(() => { if (res.available) setImmediate(fetchAll); }, opts.pollMs);
    } catch (e) {
        res.error = String(e);
        if (log) log.warn('signals ' + iface + ': ' + e);
    }
    return res;
}

/** 在接口实例上调用方法，例如 InternalTasu 上的 UDS 调用。 */
async function proxy(iface, instance) {
    if (!someip) throw new Error('someip native module not available');
    const cfg = loadConfig(iface);
    return nativeTick(() => someip.buildProxy(cfg, String(instance)).then((p) => p.init().then(() => p)), true);
}

/** 调用 proxy() 返回的代理方法。params 为方法参数结构体。 */
function call(p, method, params, timeoutMs) {
    return nativeTick(() => p.callMethod(method, params || {}, timeoutMs || 5000), true);
}

/**
 * 在 proxy() 或 watch().proxy 上调用字段 setter，例如 ConditionBasedServicesLegacy.cBSReset，底层用 _someIpProxy.setValue。value 为字段结构体，提供方接收后完成。
 * app.json 中字段标志需含 w，安装器才会写入 setter 配置。
 */
function set(p, field, value, timeoutMs) {
    return nativeTick(() => p.setValue(field, value, timeoutMs || 5000));
}

/** 订阅 proxy() 返回的代理上的广播、事件或字段。 */
function on(p, name, fn, log) {
    return nativeTick(() => p.subscribe({ name, onReceive: (v) => { try { fn(v); } catch (e) { if (log) log.warn(name + ': ' + e); } } }), true);
}

/** 代理提供方的可用性变化时调用 fn(bool)。 */
function onAvailable(p, fn) {
    return nativeTick(() => { try { return p.subscribeToAvailability((a) => fn(!!a)); } catch (e) { return null; } }, true)
        .then(() => { if (p.isAvailable && p.isAvailable()) fn(true); });
}

module.exports = { watch, proxy, call, set, on, onAvailable, loadConfig, hasNative: () => !!someip };
