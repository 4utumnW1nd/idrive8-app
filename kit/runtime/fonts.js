'use strict';
/**
 * 加载 kit/runtime/fonts 的预生成字形图集，生成工具为 kit/tools/bake_fonts.py，并为请求选择合适字号。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DIR = path.join(__dirname, 'fonts');
const families = Object.create(null);

function family(name) {
    if (families[name] !== undefined) return families[name];
    let fam = null;
    try {
        const j = JSON.parse(fs.readFileSync(path.join(DIR, name + '.json'), 'utf8'));
        fam = j.sizes.map((s) => ({
            size: s.size, ascent: s.ascent, descent: s.descent, atlasW: s.atlasW, atlasH: s.atlasH, split: s.split || 0,
            glyphs: s.glyphs, _alpha: s.alpha, alpha: null, family: name, cacheKey: j.cacheKey || '',
        }));
    } catch (e) { fam = null; }
    families[name] = fam;
    return fam;
}

/** 选不小于请求值的最小字号，缩小字形通常更好看。没有时用最大字号。 */
function get(name, size, text) {
    // 共用补充图集，避免每个数字字号重复存放字形。
    if (text && /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]/.test(text)) name = 'korean';
    else if (text && /[\u3000-\u9fff\uff00-\uffef]/.test(text)) name = 'cjk';
    else if (text && /[\u0400-\u04ff]/.test(text)) name = family('cyrillic') ? 'cyrillic' : (family('cjk') ? 'cjk' : 'label');
    const fam = family(name) || family('label');
    if (!fam) return null;
    let best = null;
    for (const f of fam) if (f.size >= size && (!best || f.size < best.size)) best = f;
    if (!best) best = fam[fam.length - 1];
    if (!best.alpha) best.alpha = zlib.inflateSync(Buffer.from(best._alpha, 'base64'));
    return best;
}

/*
 * GPU 将所有应用的图集装进共享纹理的两列，每列 1024 × 4096，按请求顺序分配，重启渲染器后释放。
 * 韩文图集高 2976 行，若其他应用在两列各占超过 1120 行，整张图集即无法载入，韩文会空白。按 PIECE_H 切块后可以填入空隙。
 * 每块使用单独的图集标识，同一字体资源在各应用间复用。软件渲染和测量保留完整图集。
 */
const PIECE_H = 512;

function pieces(f) {
    if (f._pieces !== undefined) return f._pieces;
    if (f.split) {
        // kit/tools/bake_german.py 把新增字形放在独立行。第一块和原图集共用标识，第二块只包含新增的行。
        if (!f.alpha) f.alpha = zlib.inflateSync(Buffer.from(f._alpha, 'base64'));
        f._pieceOf = Object.create(null);
        Object.keys(f.glyphs).forEach((k) => { f._pieceOf[k] = f.glyphs[k][1] >= f.split ? 1 : 0; });
        return (f._pieces = [[0, f.split, f.cacheKey || ''], [f.split, f.atlasH, (f.cacheKey || '') + '/de1.']].map((p) => ({
            size: f.size, ascent: f.ascent, descent: f.descent, atlasW: f.atlasW, atlasH: p[1] - p[0],
            glyphs: f.glyphs, alpha: f.alpha.subarray(p[0] * f.atlasW, p[1] * f.atlasW), family: f.family, cacheKey: p[2], y0: p[0],
        })));
    }
    if (!(f.atlasH > PIECE_H)) return (f._pieces = null);
    if (!f.alpha) f.alpha = zlib.inflateSync(Buffer.from(f._alpha, 'base64'));
    const drawn = Object.keys(f.glyphs).filter((k) => f.glyphs[k][2] && f.glyphs[k][3])
        .sort((a, b) => f.glyphs[a][1] - f.glyphs[b][1]);
    const list = [], of = Object.create(null);
    let cur = null;
    for (const k of drawn) {
        const g = f.glyphs[k];
        if (!cur || g[1] + g[3] > cur.y0 + PIECE_H) { cur = { y0: g[1], y1: g[1] + g[3] }; list.push(cur); }
        if (g[1] + g[3] > cur.y1) cur.y1 = g[1] + g[3];
        of[k] = list.length - 1;
    }
    f._pieceOf = of;
    f._pieces = list.map((p, i) => ({
        size: f.size, ascent: f.ascent, descent: f.descent, atlasW: f.atlasW, atlasH: p.y1 - p.y0,
        glyphs: f.glyphs, alpha: f.alpha.subarray(p.y0 * f.atlasW, p.y1 * f.atlasW), family: f.family,
        // 在其他字符前记录索引。atlasId() 使用最低位，末尾为 .0 和 .1 的键保持成对。
        cacheKey: (f.cacheKey || '') + '/piece' + i + 'of' + list.length + 'x' + PIECE_H, y0: p.y0,
    }));
    return f._pieces;
}

/** 返回字体 f 中包含码位 cp 的图集块，短图集直接返回 f。块起始行为 .y0。 */
function piece(f, cp) {
    const p = pieces(f);
    if (!p) return f;
    const i = f._pieceOf[cp];
    return i === undefined ? f : p[i];
}

/** 检查字体家族是否存在。get() 找不到时回退到 label。 */
function has(name) { return !!family(name); }

function measure(f, s) {
    let w = 0;
    for (const ch of s) { const g = f.glyphs[ch.codePointAt(0)] || f.glyphs[63]; if (g) w += g[6]; }
    return w;
}

module.exports = { get, has, measure, piece, PIECE_H };
