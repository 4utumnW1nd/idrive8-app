/*
 * 应用和音频服务共用的 ES2017 声浪预设。
 * layout 是 720° 周期的点火角和缸列。displacement 单位为升，idleRpm 和 maxRpm 用于映射虚拟转速。
 * blowdown 是决定脉冲宽度的提前排气角，flowExp 控制转速增益。
 * headerM、headerRatio、headerSpread 分别表示歧管长度、缸列比例和各缸差异。
 * pipeM、pipeFb、pipeLp 分别表示主管长度、反射和低通。chamberM 和 chamberFb 描述消声腔。
 * mufflerHz 和 mufflerQ 控制随负载变化的消声滤波，rasp、unev、variance 控制噪声、各缸差异和循环波动。
 * cabinHz、boomHz、boomDb、midDb 控制车厢滤波，drive 为软饱和。
 * exhaust、bark、vib、vibHz 控制排气、起音和车身振动，topDb 和 levelDb 分别控制高转中低频提升与预设增益。
 * 预设 id 已写入配置，修改显示名时保留。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IconixProfiles = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 点火顺序，数组记录 720° 周期的曲轴角和所属歧管组。
  var I6 = [[0, 0], [120, 1], [240, 0], [360, 1], [480, 0], [600, 1]];            // 点火顺序 1-5-3-6-2-4；歧管按 1–3 和 4–6 分组。
  var I4 = [[0, 0], [180, 1], [360, 0], [540, 1]];                                // 点火顺序 1-3-4-2；采用 4-2-1 歧管。
  var V8X = [[0, 0], [90, 1], [180, 1], [270, 0], [360, 1], [450, 0], [540, 0], [630, 1]]; // 十字曲轴，点火顺序 1-8-4-3-6-5-7-2。
  var V10 = [[0, 0], [72, 1], [144, 0], [216, 1], [288, 0], [360, 1], [432, 0], [504, 1], [576, 0], [648, 1]];

  var I5 = [[0, 0], [144, 1], [288, 0], [432, 1], [576, 0]];                    // 点火顺序 1-2-4-5-3；间隔 144°。
  var F6 = [[0, 0], [120, 1], [240, 0], [360, 1], [480, 0], [600, 1]];            // 水平对置，点火顺序 1-6-2-4-3-5，缸列交替。
  var V12 = [0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600, 660].map(function (w, i) { return [w, i % 2]; }); // 点火顺序 1-12-5-8-3-10-6-7-2-11-4-9。
  var B4 = [[0, 0], [180, 1], [360, 1], [540, 0]];                                // 水平对置，点火顺序 1-3-2-4；两侧使用不等长歧管。

  var LIST = [
    {
      // 四缸针对柴油机较窄的转速带调校，靠不等长歧管、各缸差异、排量和车身振动增强高转厚度。
      id: 'turbo4', name: 'Power Four', desc: 'Kräftiger Vierzylinder, oben satt statt dünn',
      layout: I4, displacement: 2.6, idleRpm: 800, maxRpm: 5600, blowdown: 64, flowExp: 0.8,
      headerM: 0.9, headerRatio: 1.5, headerSpread: 0.22,
      pipeM: 2.6, pipeLp: 2100, chamberM: 0.4, mufflerHz: 1120, mufflerQ: 0.8,
      unev: 0.55, variance: 0.65, idleRip: 0.7,
      boomHz: 80, drive: 1.6, rasp: 0.012, pipeFb: 0.26, chamberFb: 0.24, cabinHz: 1550, boomDb: 5.5, midDb: -2.5, exhaust: 0.8, bark: 0.52, vib: 0.65, vibHz: 125, topDb: 6, levelDb: 2
    },
    {
      // 直六平顺、略带沙哑，升转舒展。
      id: 'supra', name: 'Supra', desc: 'Reihensechser: seidig, rauchig, dreht frei hoch',
      layout: I6, displacement: 3.0, idleRpm: 800, maxRpm: 6500, blowdown: 64, flowExp: 0.6,
      headerM: 0.68, headerRatio: 1.04, headerSpread: 0.05,
      pipeM: 2.9, pipeLp: 2500, chamberM: 0.33, mufflerHz: 1600, mufflerQ: 0.85,
      unev: 0.16, variance: 0.7,
      boomHz: 85, drive: 1.6, rasp: 0.013, pipeFb: 0.25, chamberFb: 0.18, cabinHz: 1950, boomDb: 4.5, midDb: -2, exhaust: 0.85, bark: 0.75, vib: 0.5, vibHz: 140
    },
    {
      // 水平对置四缸的不等长歧管让低频节律更明显。
      id: 'boxer', name: 'Flat Four', desc: 'Grummelnd, ungleiche Krümmer',
      layout: B4, displacement: 2.2, idleRpm: 800, maxRpm: 6200, blowdown: 62, flowExp: 0.55,
      headerM: 0.7, headerRatio: 1.35, headerSpread: 0.15,
      pipeM: 3.0, pipeLp: 2200, chamberM: 0.36, mufflerHz: 1150, mufflerQ: 0.8,
      unev: 0.36, variance: 0.9,
      boomHz: 75, drive: 1.5, rasp: 0.015, pipeFb: 0.24, chamberFb: 0.24, cabinHz: 1600, boomDb: 5.5, midDb: -2.5, exhaust: 0.75, bark: 0.5, vib: 0.6, vibHz: 120
    },
    {
      // 水平对置六缸每列间隔 240°、两侧歧管不同；短排气带来低沉而略沙哑的听感。
      id: 'boxer6', name: 'Flat Six', desc: 'Sechszylinder-Boxer: kehlig, sonor, dreht frei hoch',
      layout: F6, displacement: 3.6, idleRpm: 750, maxRpm: 6500, blowdown: 62, flowExp: 0.55,
      headerM: 0.62, headerRatio: 1.3, headerSpread: 0.13,
      pipeM: 2.3, pipeLp: 2300, chamberM: 0.34, mufflerHz: 1250, mufflerQ: 0.85,
      unev: 0.36, variance: 0.8,
      boomHz: 80, drive: 1.55, rasp: 0.014, pipeFb: 0.26, chamberFb: 0.22, cabinHz: 1700, boomDb: 5, midDb: -2.5, exhaust: 0.8, bark: 0.6, vib: 0.6, vibHz: 130
    },
    {
      // 五缸的 144° 点火节奏产生粗犷的颤音。
      id: 'turbo5', name: 'Rally Five', desc: 'Fünfzylinder: trällernd, rau und kehlig',
      layout: I5, displacement: 2.5, idleRpm: 800, maxRpm: 6500, blowdown: 64, flowExp: 0.6,
      headerM: 0.66, headerRatio: 1.12, headerSpread: 0.14,
      pipeM: 2.8, pipeLp: 2400, chamberM: 0.34, mufflerHz: 1400, mufflerQ: 0.85,
      unev: 0.32, variance: 0.9,
      boomHz: 85, drive: 1.65, rasp: 0.015, pipeFb: 0.26, chamberFb: 0.18, cabinHz: 1850, boomDb: 5, midDb: -2, exhaust: 0.85, bark: 0.75, vib: 0.55, vibHz: 135
    },
    {
      // 十字曲轴 V8 每列的脉冲间隔不均，产生低沉的排气节律。
      id: 'v8', name: 'Muscle V8', desc: 'Tiefes Blubbern, Bariton',
      layout: V8X, displacement: 4.4, idleRpm: 650, maxRpm: 5800, blowdown: 62, flowExp: 0.5,
      headerM: 0.8, headerRatio: 1.08, headerSpread: 0.12,
      pipeM: 2.8, pipeLp: 1800, chamberM: 0.42, mufflerHz: 1100, mufflerQ: 0.8,
      unev: 0.3, variance: 1.0,
      boomHz: 70, drive: 1.6, rasp: 0.015, pipeFb: 0.25, chamberFb: 0.24, cabinHz: 1500, boomDb: 6, midDb: -3, exhaust: 0.8, bark: 0.6, vib: 0.7, vibHz: 110
    },
    {
      // V10 通过缸列差异增加半阶成分，使音色饱满，并限制虚拟转速范围。
      id: 'v10', name: 'Track V10', desc: 'Voll und dicht, Rennsound',
      layout: V10, displacement: 5.0, idleRpm: 900, maxRpm: 6800, blowdown: 64, flowExp: 0.5,
      headerM: 0.65, headerRatio: 1.1, headerSpread: 0.1,
      pipeM: 2.6, pipeLp: 2600, chamberM: 0.34, mufflerHz: 1800, mufflerQ: 0.8,
      unev: 0.35, variance: 0.8,
      boomHz: 90, drive: 1.5, rasp: 0.012, pipeFb: 0.26, chamberFb: 0.16, cabinHz: 1900, boomDb: 4, midDb: -3, exhaust: 0.8, bark: 0.7, vib: 0.55, vibHz: 150
    },
    {
      // V12 等间隔 60° 点火。两缸列差异突出三阶成分，并限制虚拟转速范围。
      id: 'v12', name: 'Grand V12', desc: 'Seidig und mächtig, singt oben heraus',
      layout: V12, displacement: 6.0, idleRpm: 700, maxRpm: 6000, blowdown: 64, flowExp: 0.5,
      headerM: 0.7, headerRatio: 1.16, headerSpread: 0.1,
      pipeM: 2.8, pipeLp: 2400, chamberM: 0.36, mufflerHz: 1500, mufflerQ: 0.85,
      unev: 0.4, variance: 0.7,
      boomHz: 80, drive: 1.5, rasp: 0.01, pipeFb: 0.26, chamberFb: 0.2, cabinHz: 1750, boomDb: 5, midDb: -2.5, exhaust: 0.8, bark: 0.6, vib: 0.65, vibHz: 135
    }
  ];

  var BY_ID = {};
  LIST.forEach(function (p, i) { p.index = i; BY_ID[p.id] = p; });

  return {
    DEFAULT: 'turbo4',
    list: LIST,
    ids: LIST.map(function (p) { return p.id; }),
    get: function (id) { return BY_ID[id] || BY_ID.turbo4; },
    next: function (id, step) {
      var i = (BY_ID[id] ? BY_ID[id].index : 0) + (step || 1);
      i = ((i % LIST.length) + LIST.length) % LIST.length;
      return LIST[i].id;
    }
  };
});
