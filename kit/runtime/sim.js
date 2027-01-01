'use strict';
/**
 * 用于虚拟机和台架演示的驾驶模拟。
 * 每轮 46 秒，依次怠速、全油门升至四挡、收油、从约 140 km/h 急刹、约 0.9 g 过弯，再回到怠速。发动机从冷机起步，约 4 分钟完成暖机。单位为 rpm、km/h、g、摄氏度。
 */
const RATIOS = [0, 4.7, 3.1, 2.1, 1.67, 1.29, 1.0];   // 变速箱齿比。
const FINAL = 3.15, WHEEL_M = 0.335 * 2 * Math.PI;     // 主减速比和轮胎周长。
const rpmFor = (kmh, g) => (kmh / 3.6) / WHEEL_M * 60 * RATIOS[g] * FINAL;

class Sim {
    constructor() {
        this.t0 = Date.now(); this.last = null;
        this.v = 0; this.gear = 1; this.oil = 18; this.coolant = 20; this.lat = 0;
        this.red = 7000;
    }

    /** 演示发动机断油转速。汽油演示默认 7000 rpm，柴油更低。 */
    setRedline(rpm) { this.red = rpm; this.shiftRpm = 0; }

    sample(now) {
        now = now || Date.now();
        const dt = this.last ? Math.min(0.2, (now - this.last) / 1000) : 0.05;
        this.last = now;
        const t = ((now - this.t0) / 1000) % 46;
        let accel = 0, lat = 0, throttle = 0;
        if (t < 4) { accel = -this.v / 3.6 * 0.5; }                         // 滑行至停车并怠速。
        else if (t < 17) {                                                  // 全油门加速。
            throttle = 1;
            const shifting = this.shiftUntil && now < this.shiftUntil;
            const pwr = 255000 * (0.3 + 0.7 * Math.sin(Math.min(1, (this.rpm || 3000) / this.red) * Math.PI * 0.6));
            accel = shifting ? 0.2 : Math.min(9.5, pwr * 0.85 / 1750 / Math.max(3, this.v / 3.6)) - 0.39 * Math.pow(this.v / 3.6, 2) / 1750 - 0.13;
        } else if (t < 19) { accel = -0.6; }                                // 收油。
        else if (t < 25) { accel = this.v > 0.3 ? -10.2 : 0; }              // 急刹。
        else if (t < 29) { throttle = 0.5; accel = this.v < 70 ? 4.5 : 0; } // 恢复车速。
        else if (t < 43) {                                                  // 过弯。
            throttle = 0.4; accel = this.v < 75 ? 1.5 : -0.3;
            lat = 0.92 * Math.sin((t - 29) / 14 * Math.PI * 4) * 9.81;
        } else { accel = -2.5; }
        this.v = Math.max(0, this.v + accel * dt * 3.6);
        if (this.v === 0 && accel < 0) accel = 0;

        // 加速时在距红线约 550～0 rpm 时升挡，红线 7000 时约为 6450～7010 rpm。低于 1400 rpm 降挡。
        if (this.v < 3) this.gear = 1;
        let rpm = Math.max(850, rpmFor(this.v, this.gear));
        if (!this.shiftRpm) this.shiftRpm = this.red - 250;
        if (throttle > 0.9 && rpm > this.shiftRpm && this.gear < 6) { this.gear++; this.shiftRpm = this.red - 550 + Math.random() * 560; this.shiftUntil = now + 180; rpm = rpmFor(this.v, this.gear); }
        if (throttle <= 0.9 && rpm > 3000 && this.gear < 6) { this.gear++; rpm = rpmFor(this.v, this.gear); }
        if (rpm < 1400 && this.gear > 1) { this.gear--; rpm = rpmFor(this.v, this.gear); }
        if (this.v < 3) rpm = throttle > 0.9 ? 3200 : 850 + Math.random() * 20;
        rpm = Math.min(rpm, this.red + 20 + Math.random() * 30);      // 断油限转。
        this.rpm = rpm;

        // 暖机过程中油温上升慢于冷却液。
        this.coolant = Math.min(92, this.coolant + dt * (0.35 + throttle * 0.5));
        this.oil = Math.min(104, this.oil + dt * (0.22 + throttle * 0.55) * (this.coolant > 70 ? 1.2 : 1));
        this.lat += (lat - this.lat) * Math.min(1, dt * 8);
        return {
            rpm, speed: this.v, gear: this.v < 0.5 && throttle < 0.9 ? 0 : this.gear,
            gLong: accel / 9.81 + (Math.random() - 0.5) * 0.02, gLat: this.lat / 9.81 + (Math.random() - 0.5) * 0.02,
            coolant: this.coolant, oil: this.oil, torque: throttle > 0.9 ? 380 + 200 * Math.sin(Math.min(1, rpm / this.red) * Math.PI) : 40,
            throttle,
        };
    }
}

module.exports = Sim;
