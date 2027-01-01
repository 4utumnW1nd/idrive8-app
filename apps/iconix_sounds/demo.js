'use strict';
/*
 * 车机「试听」使用的脚本化驾驶。
 * 与实车相同，原始转速、扭矩、踏板、车速和挡位先经过 vehicle_feed.js 的事件识别，再以普通 params 发给音频服务，
 * 因此试听和实车共用升挡放炮、收油回火、降挡回火的触发条件、冷却时间和响度计算，不再使用音频服务里的固定扫频。
 * 约 9 秒：怠速 -> 加速升挡(3->4) -> 高转收油 -> 滑行降挡(4->3) -> 低转升挡(3->4) -> 低转收油。
 * 转速按设置的怠速和断油转速换算，扭矩和踏板按最大扭矩换算。挡位由脚本在 3/4 挡间切换，不依赖车机真实挡位信号。
 */
const VehicleFeed = require('./vehicle_feed');

const TICK_MS = 50;
const DURATION_MS = 9000;

function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }

function config(cfg) {
  cfg = cfg || {};
  const idle = clamp(Number(cfg.carIdle) || 800, 300, 2000);
  const red = clamp(Number(cfg.carRedline) || 4800, idle + 500, 12000);
  const maxTorque = Math.max(1, Number(cfg.maxTorque) || 400);
  const range = red - idle;
  const lowPre = Math.max(idle + 1200, Math.min(2900, red * 0.70));
  return {
    idle: idle, red: red, range: range, maxTorque: maxTorque,
    loadSource: cfg.loadSource ? String(cfg.loadSource) : 'auto',
    highRpm: idle + 0.85 * range,
    highDrop: Math.max(140, Math.round(range * 0.20)),
    liftRpm: idle + 0.90 * range,
    lowPre: lowPre,
    lowDrop: Math.max(150, Math.round(range * 0.12)),
    lowLift: lowPre + 150,
    downJump: Math.max(300, Math.round(range * 0.16))
  };
}

// 返回某个时刻的原始车况。load 为 0～1 的驾驶员需求，收油阶段为 0。
function rawAt(ms, k) {
  const s = ms / 1000;
  let rpm, load, gear = 3, speed;
  if (s < 0.5) { rpm = k.idle; load = 0; speed = 0; }
  else if (s < 2.3) {
    const x = (s - 0.5) / 1.8;
    rpm = k.idle + (k.highRpm - k.idle) * x; load = 0.7; speed = 20 + 40 * x;
  } else if (s < 3.1) {
    const x = (s - 2.3) / 0.8, post = k.highRpm - k.highDrop;
    rpm = post + (k.liftRpm - post) * x; load = 0.7; speed = 60 + 5 * x; gear = 4;
  } else if (s < 4.2) {
    rpm = k.liftRpm - 400 * (s - 3.1); load = 0; speed = 65 - 5 * (s - 3.1); gear = 4;
  } else if (s < 4.35) {
    rpm = k.liftRpm - 400 * 1.1 + k.downJump - 400 * (s - 4.2); load = 0; speed = 60; gear = 3;
  } else if (s < 4.9) {
    const start = k.liftRpm - 400 * 1.1 + k.downJump - 400 * 0.15, x = (s - 4.35) / 0.55;
    rpm = start + (k.lowPre - start) * x; load = 0; speed = 60 - 8 * x; gear = 3;
  } else if (s < 5.4) {
    const x = (s - 4.9) / 0.5;
    rpm = k.lowPre + 180 * x; load = 0.6; speed = 52 + 4 * x; gear = 3;
  } else if (s < 5.5) {
    rpm = k.lowPre + 180 - k.lowDrop; load = 0.6; speed = 56; gear = 4;
  } else if (s < 6.15) {
    const x = (s - 5.5) / 0.65, post = k.lowPre + 180 - k.lowDrop;
    rpm = post + (k.lowLift - post) * x; load = 0.6; speed = 56 + 4 * x; gear = 4;
  } else {
    rpm = k.lowLift - 400 * (s - 6.15); load = 0; speed = 60 - 4 * (s - 6.15); gear = 4;
  }
  const torque = load > 0 ? load * k.maxTorque : -Math.max(3, Math.round(k.maxTorque * 0.06));
  return { rpm: Math.max(0, rpm), torque: torque, pedal: load * 100, speed: Math.max(0, speed), gear: gear };
}

/** 生成一份试听样本列表，结构与应用收到实车数据后发送给音频服务的 params 相同。at 为相对毫秒。 */
function samples(cfg) {
  const k = config(cfg);
  let now = 0;
  const clock = { now: function () { return now; } };
  const log = { info: function () {}, warn: function () {} };
  const feed = new VehicleFeed(null, log, function () {
    return { loadSource: k.loadSource, maxTorque: k.maxTorque, carIdle: k.idle };
  }, clock);
  const out = [];
  feed.on('sample', function (s) { out.push(s); });
  for (let t = 0; t <= DURATION_MS; t += TICK_MS) {
    now = t;
    const raw = rawAt(t, k);
    feed.v.rpm = raw.rpm; feed.v.rpmAt = t;
    feed.v.speed = raw.speed; feed.v.speedAt = t;
    feed.v.torque = raw.torque; feed.v.torqueAt = t;
    feed.v.pedal = raw.pedal; feed.v.pedalAt = t;
    if (feed.gear !== raw.gear) feed._gear(raw.gear);
    feed._sample();
  }
  return out;
}

module.exports = { samples: samples, rawAt: rawAt, config: config, TICK_MS: TICK_MS, DURATION_MS: DURATION_MS };
