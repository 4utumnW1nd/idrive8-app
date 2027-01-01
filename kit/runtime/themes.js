'use strict';
/**
 * Kit 自绘页面的配色方案。根据应用的 theme 设置选择，未知值回退到 M Tricolour。
 * oil 为油温颜色，M Tricolour 用红色区别蓝色水温。bar 为仪表填充色，hang 为峰值保留色，默认与 bar 一致。sel 为选中标签颜色，selText 为文字颜色，默认与 sel 一致。marker 为条形图末端或曲线标记。
 * ramp 为仪表从低值到高值的色阶，hotRamp 为表盘从主题色过渡到红色极限的弧线色阶。
 */
const THEMES = {
    bmw: {
        name: 'BMW Blue',
        // iDrive 7 主题为略带蓝色的深底、细边框和 BMW 蓝色强调色。
        bg: '#06090e', panelTop: '#111925', panelBottom: '#0a0f17', panelEdge: '#233041',
        tab: '#e6eaf0', track: '#1b2430', tick: '#4d5a6b', text: '#f2f5f8', dim: '#8d99aa',
        accent: '#5fa3ff', accent2: '#8cc0ff', ok: '#5fa3ff', warn: '#ffb020', crit: '#e8332f', cold: '#7fd1ff',
        glow: '#1c69d455', stripes: ['#1c69d4'], oil: '#e8332f', bar: '#1c69d4', hang: '#5fa3ff', sel: '#1c69d4', selText: '#ffffff', marker: '#ffffff',
        ramp: ['#16447e', '#1c69d4', '#8cc0ff'],
        hotRamp: ['#16447e', '#1c69d4', '#3d8bff', '#c04cdc', '#e8332f'],
    },
    m_red: {
        name: 'M Red',
        bg: '#050506', panelTop: '#17181c', panelBottom: '#0d0d10', panelEdge: '#2a2b31',
        tab: '#e6e6e6', track: '#222329', tick: '#5a5c64', text: '#ffffff', dim: '#8e9199',
        accent: '#e1001a', accent2: '#ff5a5f', ok: '#e1001a', warn: '#ffb31a', crit: '#ff1f1f', cold: '#3d8bff',
        glow: '#e1001a55', stripes: ['#e1001a'], oil: '#e1001a', bar: '#d7001a', sel: '#e1001a', marker: '#ffffff', ramp: ['#7a0010', '#e1001a', '#ff5a64'],
        hotRamp: ['#7a0010', '#b00016', '#e1001a', '#ff2030', '#ff5a64'],
    },
    m_tricolour: {
        name: 'M Tricolour',
        bg: '#04060a', panelTop: '#141a24', panelBottom: '#0a0d13', panelEdge: '#242c39',
        tab: '#e6e6e6', track: '#1b212b', tick: '#4c5666', text: '#f4f7fb', dim: '#8a95a6',
        accent: '#f4f7fb', accent2: '#81c4ff', ok: '#f4f7fb', warn: '#ffb020', crit: '#ef2b2d', cold: '#7fd1ff',
        glow: '#ffffff40', stripes: ['#81c4ff', '#16588e', '#e7222e'], oil: '#ef2b2d', ramp: ['#7d8694', '#c9d0da', '#ffffff'],
        bar: '#a8101c', hang: '#ef2b2d', sel: '#ef2b2d', selText: '#ffffff', marker: '#ef2b2d',
        hotRamp: ['#1f5fd0', '#3d9bff', '#3d9bff', '#c04cdc', '#ef2b2d'],
    },
    ice: {
        name: 'Ice White',
        bg: '#050607', panelTop: '#1a1c20', panelBottom: '#0d0e10', panelEdge: '#2e3138',
        tab: '#ffffff', track: '#24262b', tick: '#62666e', text: '#ffffff', dim: '#9aa0a8',
        accent: '#e9f2ff', accent2: '#ffffff', ok: '#e9f2ff', warn: '#ffc94d', crit: '#ff4040', cold: '#8fd3ff',
        glow: '#e9f2ff40', stripes: ['#e9f2ff'], oil: '#e9f2ff', bar: '#c9d3df', sel: '#ffffff', marker: '#ffffff', ramp: ['#6d7785', '#c9d6e6', '#ffffff'],
        hotRamp: ['#6d7785', '#c9d6e6', '#e9f2ff', '#ff9a9a', '#ff4040'],
    },
    amber: {
        name: 'Night Amber',
        bg: '#060504', panelTop: '#1a1815', panelBottom: '#0d0c0a', panelEdge: '#2e2a24',
        tab: '#ffb000', track: '#25221d', tick: '#655d50', text: '#ffe2b0', dim: '#9a8a70',
        accent: '#ff9d00', accent2: '#ffc65c', ok: '#ff9d00', warn: '#ffd000', crit: '#ff3b1f', cold: '#7fb7ff',
        glow: '#ff9d0050', stripes: ['#ff9d00'], oil: '#ff9d00', bar: '#ff9d00', sel: '#ff9d00', marker: '#ffe2b0', ramp: ['#8a4b00', '#ff9d00', '#ffd27a'],
        hotRamp: ['#8a4b00', '#ff9d00', '#ff9d00', '#ff6a1f', '#ff3b1f'],
    },
    bilibili: {
        name: 'Bilibili Pink',
        // 哔哩哔哩应用：深色底、品牌粉强调色、天蓝辅助色。
        bg: '#080b12', panelTop: '#171d2c', panelBottom: '#101421', panelEdge: '#2a3347',
        tab: '#f5f7fb', track: '#1b2232', tick: '#4d5a6b', text: '#f5f7fb', dim: '#94a0b8',
        accent: '#fb7299', accent2: '#00aeec', ok: '#00aeec', warn: '#ffbf5a', crit: '#ff4d6a', cold: '#7fd1ff',
        glow: '#fb729955', stripes: ['#fb7299'], oil: '#ff4d6a', bar: '#fb7299', hang: '#ff8fb3',
        sel: '#fb7299', selText: '#ffffff', marker: '#ffffff',
        ramp: ['#7a2f52', '#fb7299', '#ffb3c9'],
        hotRamp: ['#7a2f52', '#fb7299', '#ff8fb3', '#ffbf5a', '#ffffff'],
    },
};

function theme(id) { return THEMES[id] || THEMES.m_tricolour; }
const ids = () => Object.keys(THEMES);

module.exports = { THEMES, theme, ids };
