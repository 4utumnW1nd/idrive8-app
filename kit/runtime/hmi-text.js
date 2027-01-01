'use strict';
// 当前固件的 RHMI Text 传递 Unicode 可能失败。非 ASCII 字符使用 SDK 的 UTF-8 StringBundle 和 StringId。
const { t } = require('./i18n');
const SLOT_COUNT = 256; // 车机 HMI 最多接受 1024 条字符串，包括静态菜单资源。
const slotId = (n) => 'SID_CN_DYNAMIC_' + ('0000' + n).slice(-4);
class HmiText {
    constructor() { this.slots = new Map(); }
    set(component, name, row, cell, value) {
        const key = JSON.stringify([name, row, cell]);
        const text = t(value);
        if (!/[^\x20-\x7e]/.test(text)) return component.setValue(row, cell, text, 'Text');
        if (!this.slots.has(key)) {
            if (this.slots.size >= SLOT_COUNT) return Promise.reject(new Error('Chinese text resource pool exhausted'));
            this.slots.set(key, slotId(this.slots.size));
        }
        const sid = this.slots.get(key), bundle = component.getStringBundle();
        const strings = {}; strings[sid] = text;
        return bundle.setStrings(strings).then(() => component.setValue(row, cell, sid, 'StringId'));
    }
}
module.exports = { HmiText, SLOT_COUNT, slotId };
