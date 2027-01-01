'use strict';
// 仅翻译本地显示文字。信号名称、标识和已保存设置应保留原值。
const locale = require('./locale.json');
const dict = locale.strings || {};
const language = locale.language || 'en';
const localizedValues = new Set(Object.values(dict));
const cache = new Map();
function getLanguage() { return language; }
// 复数形式存放在翻译表中，例如 fault|faults<TAB>ошибка|ошибки|ошибок。
// 键须与英文单数和复数一致，无变化时如 items|items。无匹配行时返回对应英文形式，再通过 t() 渲染，因此没有复数条目的简体中文也可正常显示。
// 车机 Node 8 无 Intl.PluralRules，由规则函数选取形式。
const PLURAL_RULES = {
    en: (n) => (n === 1 ? 0 : 1),
    ru: (n) => { // 单数、少量复数、多量复数。
        const mod100 = Math.abs(n) % 100, mod10 = mod100 % 10;
        if (mod100 >= 11 && mod100 <= 14) return 2;
        if (mod10 === 1) return 0;
        return mod10 >= 2 && mod10 <= 4 ? 1 : 2;
    },
    'zh-CN': () => 0,
    'zh-TW': () => 0,
    ko: () => 0,
    es: (n) => (n === 1 ? 0 : 1),
};
function plural(n, one, other, lang) {
    const key = one + '|' + other, lng = lang || language;
    const translated = lng !== 'en' && Object.prototype.hasOwnProperty.call(dict, key) && (!lang || lang === language);
    if (!translated) return n === 1 ? one : other;
    const forms = dict[key].split('|'), rule = PLURAL_RULES[lng] || PLURAL_RULES.en;
    return forms[Math.min(rule(n), forms.length - 1)];
}
const folded = Object.create(null);
Object.keys(dict).forEach((key) => { folded[key.toLowerCase()] = dict[key]; });
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const phrases = Object.keys(dict).filter((s) => s.length >= 4 && s.indexOf('|') < 0).sort((a, b) => b.length - a.length);
// 西班牙语通过不区分大小写的匹配找到文本后，继承英文显示文字的大小写，包括全大写标题、首字母大写和句中的小写。若译文以 HUD 等缩写开头，则保留。其他语言采用译文原有大小写。
function caseLike(word, text) {
    if (language !== 'es' || !text) return text;
    if (/[A-Z]/.test(word) && word === word.toUpperCase()) return text.toUpperCase();
    if (/^[A-Z]/.test(word)) return text.charAt(0).toUpperCase() + text.slice(1);
    if (/^[a-z]/.test(word) && /^.\p{Ll}/u.test(text)) return text.charAt(0).toLowerCase() + text.slice(1);
    return text;
}
const pattern = new RegExp('(^|[^A-Za-z0-9_./])(' + phrases.map(escape).join('|') + ')(?=$|[^A-Za-z0-9_./])', 'gi');
function t(value) {
    const s = String(value == null ? '' : value);
    if (language === 'en') return s;
    if (!/[A-Za-z]/.test(s)) return s; // 数值遥测和已翻译标签可走快速路径。
    if (s.trim() === 'rpm') return s; // 保留物理单位。大写的 RPM 标题可以翻译。
    if (cache.has(s)) return cache.get(s);
    const key = s.trim();
    if (localizedValues.has(key)) return s;
    let out;
    if (Object.prototype.hasOwnProperty.call(dict, key)) {
        out = s.slice(0, s.indexOf(key)) + dict[key] + s.slice(s.indexOf(key) + key.length);
    } else if (Object.prototype.hasOwnProperty.call(folded, key.toLowerCase())) {
        out = s.slice(0, s.indexOf(key)) + caseLike(key, folded[key.toLowerCase()]) + s.slice(s.indexOf(key) + key.length);
    } else {
        // 根据上下文区分表示最小值的 min 70 和表示分钟的 12 min。电池容量保留数值和单位，移除英文 of。
        out = language === 'ko' ? s.replace(/(\d+(?:\.\d+)?)\s+of\s+(\d+(?:\.\d+)?)\s+Ah\b/gi, '$1 / $2 Ah') :
            (language === 'zh-CN' || language === 'zh-TW') ? s.replace(/\bmin(?=\s+-?\d)/g, '最小').replace(/\bmax(?=\s+-?\d)/g, '最大')
            .replace(/\bAVG(?=\s+[+-]?\d)/g, '平均').replace(/\bACC\b/g, '加速') :
            language === 'ru' ? s.replace(/\bmin(?=\s+-?\d)/g, 'мин.').replace(/\bmax(?=\s+-?\d)/g, 'макс.')
                .replace(/\bAVG(?=\s+[+-]?\d)/g, 'СРЕД.').replace(/\bACC\b/g, 'РАЗГОН') :
            language === 'es' ? s.replace(/\bmin(?=\s+-?\d)/g, 'mín.').replace(/\bmax(?=\s+-?\d)/g, 'máx.')
                .replace(/\bAVG(?=\s+[+-]?\d)/g, 'MED.').replace(/\bACC\b/g, 'ACEL.')
                // 将 2 of 3 转成 2 de 3，将 5 min ago 或使用 min atrás 的表达转成 hace 5 min。
                .replace(/(\d) of (?=[~\d])/g, '$1 de ')
                .replace(/(\d+) ?(s|m|min|h|days|días) (?:ago|atrás)\b/g, (_, n, u) => 'hace ' + n + ' ' + ({ m: 'min', days: 'días' }[u] || u)) : s;
        out = out.replace(pattern, (_, before, word) => before + (dict[word] || caseLike(word, folded[word.toLowerCase()])));
    }
    if (cache.size >= 2048) cache.clear();
    cache.set(s, out);
    return out;
}
module.exports = { t, plural, PLURAL_RULES, dict, getLanguage };
