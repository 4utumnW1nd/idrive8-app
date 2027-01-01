'use strict';
/**
 * 检测典型工况下的异常短促爆音。运行 node kit/tools/iconix_popscan.js [音色 ...] [--quiet]。
 * 工况含怠速、起步升挡、高转速收油、滑行、再加速和匀速。对约 700 Hz 以上的高通结果逐个分析 5 毫秒窗口。峰值需既超过前后 150 毫秒中较高的中值乘以 SPIKE，也超过附近点火峰值（90% 分位数）乘以 PULSE。
 * 怠速时每 6～8 窗才有一次点火，中值偏低，正常点火在五缸或直六上可达中值的 3～3.5 倍，但只有周边点火峰值的约 1.2 倍。插入约局部电平 5 倍的尖峰仍能识别。
 * 打印各音色爆音数、时间和工况，找到时返回退出码 1。
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const Synth = require(path.join(ROOT, 'tools/iconix-audiod/synth.js'));
const Profiles = require(path.join(ROOT, 'tools/iconix-audiod/profiles.js'));

const args = process.argv.slice(2).filter((a) => a !== '--quiet');
const quiet = process.argv.indexOf('--quiet') >= 0;
const ids = args.length ? args : Profiles.ids;
const SR = 24000, SPIKE = 3.2, PULSE = 1.5;

// 模拟换挡与负载变化，换挡时负载 0.25 保持 0.22 秒。
function scenario(t) {
  if (t < 2) return [{ rpm: 800, load: 0.04, speed: 0, overrun: false }, 'Leerlauf'];
  if (t < 9) {
    const u = t - 2, gear = Math.floor(u / 1.75), g = u - gear * 1.75;
    const shifting = g < 0.22 && gear > 0;
    const rpm = shifting ? 3800 - 1200 * (g / 0.22) : 1500 + 2300 * (g / 1.75);
    return [{ rpm, load: shifting ? 0.25 : 1, speed: 20 + 15 * u, overrun: false }, shifting ? 'Schalten' : 'Vollgas'];
  }
  if (t < 12) return [{ rpm: 4300 - 2000 * (t - 9) / 3, load: 0, speed: 120, overrun: true }, 'Schub'];
  if (t < 14) return [{ rpm: 2300 + 600 * (t - 12) / 2, load: 0.9, speed: 120, overrun: false }, 'Gasgeben'];
  if (t < 15) return [{ rpm: 2900, load: 0.05, speed: 120, overrun: false }, 'Gas weg'];
  return [{ rpm: 2000, load: 0.3, speed: 100, overrun: false }, 'Konstant'];
}

let total = 0;
for (const id of ids) {
  const s = new Synth(SR);
  s.configure({ profile: id, volume: 1, intensity: 0.7 });
  s._setProfile(id); s.pending = null; s._reset();
  const blk = 120, f = new Float32Array(blk * 2), secs = 18, n = SR * secs, x = new Float32Array(n), phase = [];
  for (let pos = 0; pos < n; pos += blk) {
    const [p, name] = scenario(pos / SR);
    s.setParams(p); s.render(f, blk);
    for (let i = 0; i < blk; i++) x[pos + i] = f[i * 2];
    phase.push(name);
  }
  // 在约 700 Hz 以上用二阶高通突出爆音。
  const hp = new Synth.Biquad().set('hp', 700, 0.7, SR), y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = hp.run(x[i]);
  const W = SR * 0.005, pk = [];
  for (let w = 0; w + W <= n; w += W) { let m = 0; for (let i = w; i < w + W; i++) m = Math.max(m, Math.abs(y[i])); pk.push(m); }
  const hits = [];
  const R = 30; // 检查周围 ±150 毫秒。
  for (let i = R; i < pk.length - R; i++) {
    // 取前后两个中值中更大的值作为参考，避免把正常踩油门当成爆音。
    const before = pk.slice(i - R, i).sort((a, b) => a - b), after = pk.slice(i + 1, i + R + 1).sort((a, b) => a - b);
    const med = Math.max(before[R >> 1], after[R >> 1]);
    // 还要高于附近正常点火峰值。
    const around = before.concat(after).sort((a, b) => a - b), pulses = around[Math.floor(around.length * 0.9)];
    if (pk[i] > 0.004 && pk[i] > SPIKE * med && pk[i] > PULSE * pulses) hits.push([(i * 0.005).toFixed(2), phase[Math.floor(i * W / blk)], (pk[i] / med).toFixed(1)]);
  }
  total += hits.length;
  console.log(id.padEnd(7) + ' ' + hits.length + ' Pops' + (quiet || !hits.length ? '' : ': ' + hits.slice(0, 12).map((h) => h[0] + ' s ' + h[1] + ' x' + h[2]).join(', ')));
}
process.exitCode = total ? 1 : 0;
