'use strict';
/**
 * 处理柴油或汽油发动机的转速表上限和默认红线。
 * 创建 Engine 后可按 Engine.SIGNAL[0] 将 engine.handlers() 合入已有 Vehicle2 监听，同一接口共用代理。
 * scaleMax() 读取 rpmScale。为 0 时按红线加 800 rpm 后向千位取整，例如 7000 → 8000。redline() 读取红线设置，自动时取音色默认值或 setAuto() 提供的汽油机实车值，最高不超过刻度上限。engine.value 可在设置为 0 时根据类型选择默认值。
 * engine 设置可选 auto、diesel、petrol。自动模式读取 Vehicle2.statusVehiclePartType.typeEngine，并将最近有效类型缓存至 data/engine.json，便于重启后立即使用。未知时默认汽油类型，无值通知不清空缓存。
 */
const fs = require('fs');
const path = require('path');

/** 先写临时文件再重命名覆盖，避免并发读取或断电产生半写文件。 */
function writeWhole(file, text) {
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
}

// 按该类型本身的红线计算自动刻度上限，见 scaleMax()。
const PROFILES = { diesel: { scaleMax: 6000, redline: 5000 }, petrol: { scaleMax: 8000, redline: 7000 } };
// VehicleTypes.TypeEngine 接受名称和数值。0 为无信息，15 为无效，均按未知处理。
const TYPES = {
    4: 'petrol', 5: 'petrol', 6: 'diesel', 7: 'diesel', 8: 'petrol', 9: 'petrol',
    BENZIN_DIREKTEINSPRITZUNG: 'petrol', BENZIN_KONVENTIONELL: 'petrol', DIESEL_DIREKTEINSPRITZUNG: 'diesel',
    DIESEL_KONVENTIONELL: 'diesel', ELEKTROMOTOR: 'petrol', HYBRIDMOTOR: 'petrol',
};
const typeOf = (raw) => (raw !== undefined && raw !== null && Object.prototype.hasOwnProperty.call(TYPES, raw) ? TYPES[raw] : null);

class Engine {
    constructor(opts) {
        this.settings = opts.settings; this.log = opts.log;
        this.file = path.join(opts.dataDir, 'engine.json');
        this.listeners = []; this.logged = false;
        this.type = null; this.auto = null;
        try { const t = JSON.parse(fs.readFileSync(this.file, 'utf8')).type; this.type = t === 'diesel' || t === 'petrol' ? t : null; } catch (e) { /* 尚未就绪。 */ }
        this.last = this.profile();
        if (this.settings.onChange) this.settings.onChange((key) => { if (key === 'engine' || key === 'redline' || key === 'rpmScale') this._changed(true); });
    }
    /** statusVehiclePartType 的上报值。 */
    feed(v) {
        const raw = v ? v.typeEngine : undefined, t = typeOf(raw);
        if (!this.logged) { this.logged = true; if (this.log) this.log.info('engine type: ' + JSON.stringify(raw) + ' -> ' + (t || 'unknown')); }
        if (!t || t === this.type) return;
        this.type = t;
        try { writeWhole(this.file, JSON.stringify({ type: t })); } catch (e) { if (this.log) this.log.warn('engine save: ' + e); }
        this._changed(false);
    }
    handlers() { return { statusVehiclePartType: (v) => this.feed(v) }; }
    detected() { return this.type; }
    profile() {
        const s = this.settings.get('engine');
        return s === 'diesel' || s === 'petrol' ? s : this.type || 'petrol';
    }
    /** 转速表顶格读取 rpmScale，自动时取红线加 800 rpm 后向上取整到千位。 */
    scaleMax() {
        const s = this.settings.get('rpmScale');
        if (typeof s === 'number' && s > 0) return s;
        return Math.ceil((this._redline() + 800) / 1000) * 1000;
    }
    value(key, perProfile) {
        const v = this.settings.get(key);
        return typeof v === 'number' && v !== 0 ? v : perProfile[this.profile()];
    }
    _redline() { return this.value('redline', { diesel: PROFILES.diesel.redline, petrol: this.auto || PROFILES.petrol.redline }); }
    setAuto(rpm) {
        const v = typeof rpm === 'number' && rpm >= 3000 && rpm <= 12000 ? rpm : null;
        if (v === this.auto) return;
        this.auto = v;
        if (this.log) this.log.info('engine: Auto redline ' + (v || PROFILES[this.profile()].redline) + (v ? ' (this engine)' : ' (profile)'));
        this._changed(true);
    }
    redline() { return Math.min(this._redline(), this.scaleMax()); }
    onChange(fn) { this.listeners.push(fn); }
    _changed(always) {
        const p = this.profile();
        if (!always && p === this.last) return;
        this.last = p;
        this.listeners.forEach((fn) => { try { fn(); } catch (e) { if (this.log) this.log.error(e); } });
    }
}
Engine.SIGNAL = ['de.bmw.infotainment.vehicle.Vehicle2', 'statusVehiclePartType'];
Engine.PROFILES = PROFILES;
Engine.typeOf = typeOf;

module.exports = Engine;
