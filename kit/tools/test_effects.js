'use strict';
const assert = require('assert');
const Synth = require('../../tools/iconix-audiod/synth');
const Feed = require('../../apps/iconix_sounds/vehicle_feed');
const Demo = require('../../apps/iconix_sounds/demo');
const Clock = require('../../apps/iconix_sounds/clock');

for (const sr of [24000,48000]) {
  const s = new Synth(sr), buf = new Float32Array(sr);
  s.setParams({rpm:2000});
  s.render(buf,sr/2);
  const threshold = s.rpm + 0.9*(s._virtualRpm(3500)-s.rpm);
  s.setParams({rpm:3500});
  let ms = 0;
  while (s.rpm < threshold && ms < 100) { s.render(buf,sr/1000); ms++; }
  console.log(sr,'RPM step t90 (ms)',ms);
  assert(ms <= 31);
}

function drive(sequence, speed=65, loadSource="auto") {
  let now=100000, events=[];
  const original=Clock.now;
  Clock.now=()=>now;
  try {
    const feed=new Feed(null,{info(){},warn(){}},()=>({loadSource,carIdle:800,maxTorque:400}));
    feed.on('sample',p=>{ if(p.effect) events.push(p.effect); });
    for(const [rpm,torque,dt=50,v=speed,gear,pedal] of sequence) {
      now+=dt;
      Object.assign(feed.v,{rpm,torque,torqueAt:now,speed:v,speedAt:now});
      if (pedal !== undefined) Object.assign(feed.v,{pedal,pedalAt:now});
      if (gear !== undefined) feed._gear(gear);
      feed._sample();
    }
    return events;
  } finally { Clock.now=original; }
}
const pull=[[3000,260],[3100,260],[3200,260],[3300,260]];
const lift=pull.concat([[3280,-20],[3240,-20],[3200,-20],[3170,-20],[3140,-20],[3100,-20],[3050,-20]]);
const shift=pull.concat([[3100,-20],[2650,0],[2500,220],[2550,230],[2600,250]]);
assert.deepStrictEqual(drive(lift),['overrun']);
const quickLiftThenShift = lift.slice(0, 9).concat([[3000,70,50,65,4],[2960,75],[2940,85]]);
quickLiftThenShift[0] = [3000,260,50,65,3];
assert.deepStrictEqual(drive(quickLiftThenShift),['overrun','shift']);
const steepLift = [[3200,260,50,65,3],[3400,260],[3500,260],[3600,260],
  [3500,-20],[3380,-20],[3260,-20],[3110,-20],[2980,-20]];
assert.deepStrictEqual(drive(steepLift),['overrun']);
const lightPull = [[2050,75],[2070,75],[2100,75],[2130,75]];
assert.deepStrictEqual(drive(lightPull.concat([[2070,0],[1840,10],[1850,48]])), ['shift']);
assert.deepStrictEqual(drive(lightPull.concat([[2120,4],[2100,6],[2080,4],[2060,6],[2040,4]])), ['overrun']);
assert.deepStrictEqual(drive(shift),['shift']);
assert.deepStrictEqual(drive(shift,0),[]);
assert.deepStrictEqual(drive([[2500,55,50,65,3],[2460,45,50,65,4],[2330,55],[2210,55]]), ['shift']);
assert.deepStrictEqual(drive([[2300,0,50,65,3],[2300,0,50,65,4],[2300,0],[2300,0],[2300,0,220]]), []);
const coastDownshift = [[2300,-10,50,65,5,0],[2410,-4,50,65,4,0],[2680,26,50,65,4,0],
  [2790,20,50,65,4,0],[2750,-10,50,65,4,0]];
assert.deepStrictEqual(drive(coastDownshift), ['downshift']);
assert.deepStrictEqual(drive(coastDownshift.map(([rpm,...rest])=>[rpm-700,...rest])), []);
// 油门信号在降挡事件前或之后都可能表明发生强制降挡。
for (const pedalIndex of [0,1,2,3]) {
  const kickdown = coastDownshift.map((sample,i)=>i===pedalIndex ? sample.slice(0,5).concat(75) : sample);
  assert.deepStrictEqual(drive(kickdown), []);
}
assert.deepStrictEqual(drive(coastDownshift.map(sample=>sample.slice(0,5)),65,'rpm'), []);
assert.deepStrictEqual(drive([[1800,0,50,65,0],[2150,45,50,65,1]]), []);
assert.deepStrictEqual(drive([[2050,55,50,65,3],[2020,45,50,0,4]]), []);
const ramp = [[2700,0],[2800,0],[2900,0]].concat(pull);
assert.deepStrictEqual(drive(ramp.concat(shift.slice(4)),65,'rpm'),['shift']);
assert.deepStrictEqual(drive(ramp.concat(lift.slice(4)),65,'rpm'),['overrun']);
assert.deepStrictEqual(drive(ramp.concat([[2900,0],[2500,0],[2350,0],[2200,0]]),65,'rpm'),[]);
// 较慢的转速回调（600ms）也能识别高负载掉转。
assert.deepStrictEqual(drive(pull.concat([[2400,220,600]])),['shift']);
// 收油后快速掉速不应清掉收油回火候选。
const fastDecel = [[3000,260,50,80],[3100,260,50,80],[3200,260,50,80],[3300,260,50,80],
  [3280,-20,50,77],[3240,-20,50,74],[3200,-20,50,70],[3170,-20,50,66],[3140,-20,50,62]];
assert.deepStrictEqual(drive(fastDecel,80),['overrun']);
assert.deepStrictEqual(drive([[2100,-20],[2700,-10],[2800,-20],[2100,-20]]),[]);
// 实车转速回调可能较慢（400ms）：收油确认和候选保持不能依赖 50ms 的回调频率。
assert.deepStrictEqual(drive([[3000,280,400,70,4],[3200,280,400,70,4],[3400,280,400,70,4],[3600,280,400,70,4],
  [3500,-20,400,70,4],[3450,-20,400,70,4],[3400,-20,400,70,4]]),['overrun']);

const quiet = {info(){},warn(){}};
// 车速和扭矩可能只在变化时上报：长时间匀速后再收油仍应触发回火。
{
  let now=100000; const original=Clock.now; Clock.now=()=>now;
  try {
    const feed=new Feed(null,quiet,()=>({loadSource:'auto',carIdle:800,maxTorque:400}));
    const events=[]; feed.on('sample',p=>{ if(p.effect) events.push(p.effect); });
    feed._gear(4);
    Object.assign(feed.v,{speed:80,speedAt:now,torque:280,torqueAt:now,pedal:70,pedalAt:now});
    for(let i=0;i<90;i++){ now+=100; feed.v.rpm=3000+i*5; feed.v.rpmAt=now; feed._sample(); }
    for(let i=0;i<8;i++){ now+=100; feed.v.rpm=3445-i*40; feed.v.rpmAt=now; feed.v.torque=-20; feed.v.torqueAt=now; feed.v.pedal=0; feed.v.pedalAt=now; feed._sample(); }
    assert.deepStrictEqual(events,['overrun'],'stale speed/torque after steady cruise');
  } finally { Clock.now=original; }
}
// 单独的扭矩/踏板停止刷新（车速仍新鲜）时，auto 不应在 1.5 秒后错误退回转速估算。
{
  let now=100000; const original=Clock.now; Clock.now=()=>now;
  try {
    const feed=new Feed(null,quiet,()=>({loadSource:'auto',carIdle:800,maxTorque:400}));
    const events=[]; feed.on('sample',p=>{ if(p.effect) events.push(p.effect); });
    feed._gear(4);
    Object.assign(feed.v,{speed:70,speedAt:now,torque:280,torqueAt:now,pedal:70,pedalAt:now});
    for(let i=0;i<60;i++){ now+=50; feed.v.speedAt=now; feed.v.rpm=3000+i*5; feed.v.rpmAt=now; feed._sample(); }
    for(let i=0;i<12;i++){ now+=50; feed.v.speedAt=now; feed.v.rpm=3400-i*60; feed.v.rpmAt=now; feed.v.torque=-20; feed.v.torqueAt=now; feed.v.pedal=0; feed.v.pedalAt=now; feed._sample(); }
    assert.deepStrictEqual(events,['overrun'],'stale torque and pedal');
  } finally { Clock.now=original; }
}
// 真实换挡信号可能早于掉转 300ms 以上，也可能晚于掉转；两种时序都应识别。
{
  let now=100000; const original=Clock.now; Clock.now=()=>now;
  try {
    const make=()=>{
      now=100000;
      const feed=new Feed(null,quiet,()=>({loadSource:'auto',carIdle:800,maxTorque:400}));
      const events=[]; feed.on('sample',p=>{ if(p.effect) events.push({effect:p.effect,shiftRpm:p.shiftRpm,shiftDrop:p.shiftDrop}); });
      feed._gear(3);
      const tick=rpm=>{ now+=50; Object.assign(feed.v,{rpm,rpmAt:now,torque:280,torqueAt:now,pedal:70,pedalAt:now,speed:70,speedAt:now}); feed._sample(); };
      return {feed,events,tick};
    };
    // 挡位信号先到，转速 300ms 后才下降。
    let t=make();
    for(let i=0;i<9;i++) t.tick(3000+i*50);
    t.feed._gear(4);
    for(const rpm of [3400,3400,3400,3400,3400,3400,3150,3120]) t.tick(rpm);
    assert(t.events.some(e=>e.effect==='shift' && e.shiftRpm>=3350 && e.shiftDrop>=200),'gear before rpm drop');
    // 转速先下降超过 180ms，挡位信号才到。
    t=make();
    for(let i=0;i<9;i++) t.tick(3000+i*50);
    for(const rpm of [3200,2900,2800,2790,2785,2780,2780]) t.tick(rpm);
    t.feed._gear(4);
    t.tick(2780); t.tick(2780);
    assert(t.events.some(e=>e.effect==='shift' && e.shiftRpm>=3350 && e.shiftDrop>=500),'rpm drop before gear signal');
  } finally { Clock.now=original; }
}

// 通过真实注册的回调覆盖两种 SDK 事件格式。
const gearbox = new Feed({ watch() {} }, console, () => ({ loadSource: 'auto' }));
const handlers = {};
gearbox._watch = (iface, callbacks) => Object.assign(handlers, callbacks);
gearbox.start();
try {
  gearbox.rpmHist.push([Clock.now(),3000]);
  handlers.DataPowerTrain2({statusGearSelectionDrive: 7});
  assert.strictEqual(gearbox.gear, 3);
  handlers.statusGearboxDrive({statusActualGearDrive:'G4'});
  assert.strictEqual(gearbox.gear, 4);
  assert.strictEqual(gearbox.gearChange.up, true);
  handlers.DataPowerTrain2({statusGearSelectionDrive:'_3'});
  assert.strictEqual(gearbox.gear, 4);
  handlers.statusGearboxDrive({statusActualGearDrive:2});
  assert.strictEqual(gearbox.gear, 0);
  assert.strictEqual(gearbox.gearChange, null);
} finally { gearbox.stop(); }

// 500 毫秒的保活不得重复触发一次性音效。
const Link = require('../../apps/iconix_sounds/audio_link');
const link = new Link(console), packets = [];
link.send = packet => packets.push(packet);
const sample = {rpm:2600,load:0.6,speed:70,at:Clock.now()};
link.params(sample);
link.params(Object.assign({effect:'shift', shiftRpm:3800, shiftDrop:620, measuredRpm:2530},sample));
link.lastSend -= 501;
link._tick();
assert.deepStrictEqual(packets.map(p=>p.effect),[undefined,'shift',undefined]);
assert.strictEqual(packets[1].shiftRpm,3800);
assert.strictEqual(packets[1].shiftDrop,620);
assert.strictEqual(packets[1].measuredRpm,2530);
assert.strictEqual(packets[2].shiftRpm,undefined);
link.params(Object.assign({}, sample, {effect:'overrun',overrun:true,liftLoad:0.72}));
link.lastSend -= 501;
link._tick();
assert.strictEqual(packets[3].liftLoad,0.72);
assert.strictEqual(packets[4].liftLoad,undefined);

function render(effect,level,cfg,sr) {
  const s=new Synth(sr), buf=new Float32Array(sr);
  s.configure(Object.assign({[effect === 'shift' ? 'shiftLevel' : 'overrunLevel']:level},cfg));
  const p={rpm:3100,load:0.5,speed:70};
  s.setParams(p); s.render(buf,sr/2);
  s.setParams(Object.assign({effect},p));
  assert(s.render(buf,sr/2)<=0.981);
  return buf;
}
for(const sr of [24000,48000]) for(const effect of ['shift','downshift']) {
  const base=render(effect,0,{},sr);
  assert.deepStrictEqual(base,render(null,0,{},sr));
  let prev=0;
  for(const level of [1,2,3]) {
    const buf=render(effect,level,{},sr);
    const rms=Math.sqrt(buf.reduce((sum,v,i)=>sum+(v-base[i])**2,0)/sr);
    assert(rms>prev+0.001 && rms<0.2);
    prev=rms;
    assert.deepStrictEqual(buf.slice(-100),base.slice(-100));
  }
  for(const cfg of [{enabled:false},{hold:true},{volume:0},{duck:true}])
    assert.deepStrictEqual(render(effect,3,cfg,sr),render(effect,0,cfg,sr));
}
const {Engine,sweepAt} = require('../../tools/iconix-audiod/engine');
const engine = new Engine({log() {}});
engine.wake = () => {};
engine.configure({overrunLevel:2, overrunTone:'heavy', overrunPattern:'single'});
engine.params({effect:'overrun', effectSource:'torque', gear:3, liftLoad:0.72,
  rpm:4100, speed:65, load:0, overrun:true});
assert.deepStrictEqual(engine.status().driveEffects[0], {type:'overrun', source:'torque',
  gear:3, rpm:4100, load:0.72, accepted:true, pulses:0, level:2, tone:'heavy', pattern:'single'});
engine.synth.configure({overrunLevel:0});
engine.params({effect:'downshift', effectSource:'gear', gear:2, rpm:4400, speed:65, load:0});
assert.strictEqual(engine.status().driveEffects[0].accepted,false);
assert.strictEqual(engine.status().driveEffects[1].type,'overrun');
let previous = 0;
const previewEvents = [];
for (let ms = 0; ms < 9000; ms += 17) {
  const elapsed = ms / 1000;
  const sample = sweepAt(elapsed, {}, previous);
  if (sample.effect) previewEvents.push(sample.effect);
  previous = elapsed;
}
assert.deepStrictEqual(previewEvents, ['shift', 'overrun', 'shift', 'overrun']);

// 车机「试听」走脚本化驾驶 -> VehicleFeed 事件识别 -> 普通 params，事件与实车共用同一套判定。
for (const loadSource of ['auto', 'torque', 'pedal', 'rpm']) {
  for (const car of [{carIdle:800,carRedline:4800,maxTorque:400},
    {carIdle:650,carRedline:4200,maxTorque:250}, {carIdle:900,carRedline:7000,maxTorque:700}]) {
    const samples = Demo.samples(Object.assign({loadSource}, car));
    const effects = samples.filter(s => s.effect).map(s => s.effect);
    assert.deepStrictEqual(effects, ['shift', 'overrun', 'downshift', 'shift', 'overrun'],
      loadSource + ' ' + JSON.stringify(car) + ': ' + effects.join(','));
    assert.strictEqual(samples[0].at, 0);
    assert.strictEqual(samples[samples.length - 1].at, Demo.DURATION_MS);
    for (let i = 1; i < samples.length; i++) assert(samples[i].at > samples[i - 1].at);
  }
}
for (const level of [0, 2]) {
  const s = new Synth(24000), buf = new Float32Array(1200);
  s.configure({profile:'supra', overrunLevel:level, shiftLevel:level});
  let lifts = 0, bursts = 0, seenLift = null, seenBurst = null;
  for (const sample of Demo.samples({loadSource:'auto',carIdle:800,carRedline:4800,maxTorque:400})) {
    s.setParams(sample);
    if (s.lift && s.lift !== seenLift) { lifts++; seenLift = s.lift; }
    if (s.burst && s.burst !== seenBurst) { bursts++; seenBurst = s.burst; }
    s.render(buf, 1200);
  }
  assert.strictEqual(lifts, level ? 2 : 0, 'lift level ' + level);
  assert.strictEqual(bursts, level ? 3 : 0, 'burst level ' + level);
}

function attackContrast(profile, level) {
  const s = new Synth(24000), buf = new Float32Array(480);
  s.configure({profile, volume:0.55, shiftLevel:level, overrunLevel:level});
  const windows = [[], []];
  for (let k = 0; k < 430; k++) {
    s.setParams(sweepAt(k / 100, s.cfg, (k - 1) / 100));
    assert(s.render(buf, 240) <= 0.981);
    if (k >= 300 && k < 312) windows[0].push(...buf);
    if (k >= 400) windows[1].push(...buf);
  }
  return windows;
}
for (const profile of ['supra', 'v12']) {
  const base = attackContrast(profile, 0), fx = attackContrast(profile, 2);
  const contrast = fx.map((samples, i) => {
    const difference = samples.reduce((sum, v, j) => sum + (v - base[i][j]) ** 2, 0);
    const engine = base[i].reduce((sum, v) => sum + v ** 2, 0);
    return 10 * Math.log10(difference / engine);
  });
  console.log(profile, 'effect attack relative to engine (dB)', contrast.map(x => x.toFixed(1)));
  assert(contrast[0] > -10 && contrast[1] > -9);
}

function liftSequence(tone, pattern, level, load, reapply) {
  const s = new Synth(24000), buf = new Float32Array(480);
  s.configure({profile:'supra', overrunLevel:level, overrunTone:tone, overrunPattern:pattern});
  s.setParams({rpm:4200, load, speed:65});
  s.render(new Float32Array(24000), 12000);
  s.setParams({rpm:4200, load:0, speed:65, overrun:true, effect:'overrun', liftLoad:load});
  let before = 0;
  const events = [], signal = [];
  for (let i=0;i<120;i++) {
    if (i === 15 && reapply) {
      before = s.liftSerial;
      s.setParams({rpm:4100, load:0.04, overrun:false, liftResume:true, speed:65});
    }
    const count = s.liftSerial;
    assert(s.render(buf, 240) <= 0.981);
    if (s.liftSerial !== count) events.push(i);
    signal.push(...buf);
  }
  return {events, signal, before};
}
const series = liftSequence('crisp','series',2,0.9);
const heavy = liftSequence('heavy','series',2,0.9);
assert(series.events.length > 1);
assert.deepStrictEqual(series.events, heavy.events);
assert.notDeepStrictEqual(series.signal, heavy.signal);
assert.strictEqual(liftSequence('crisp','single',2,0.9).events.length,1);
assert.strictEqual(liftSequence('crisp','series',2,0.19).events.length,0);
assert.strictEqual(liftSequence('crisp','series',0,0.9).events.length,0);
const resumed = liftSequence('crisp','series',2,0.9,true);
assert.strictEqual(resumed.events.length,resumed.before);
const downshift = new Synth(24000);
downshift.configure({overrunLevel:2});
downshift.setParams({rpm:2700, speed:65, overrun:true, effect:'downshift'});
assert(downshift.burst && !downshift.lift);
assert.strictEqual(downshift.burst.duration,0.13);
// 收油回火的首个脉冲不再等待 18～96ms，应在下一次点火时立即发出。
{
  const s = new Synth(48000), pre = new Float32Array(9600), out = new Float32Array(240);
  s.configure({profile:'supra',overrunLevel:2});
  s.setParams({rpm:3500,load:0.7,speed:70}); s.render(pre,4800);
  s.setParams({rpm:3500,load:0,speed:70,overrun:true,effect:'overrun',liftLoad:0.7});
  let ms = 0;
  while (s.liftSerial === 0 && ms < 60) { s.render(out,240); ms += 5; }
  assert(ms > 0 && ms <= 15, 'first lift pulse within 15ms: ' + ms);
}
const upshift = new Synth(24000);
upshift.configure({shiftLevel:2});
upshift.setParams({rpm:3500, speed:65, effect:'shift'});
assert.strictEqual(upshift.burst.duration,0.102);
assert.strictEqual(upshift.burst.center,820);
const shiftGainAt = (shiftRpm, shiftDrop) => {
  upshift.setParams({rpm:shiftRpm-shiftDrop, speed:65, effect:'shift', shiftRpm, shiftDrop});
  return upshift.burst.gain;
};
assert(shiftGainAt(4400,650) > shiftGainAt(2800,650));
assert(shiftGainAt(4400,1000) > shiftGainAt(4400,350));
const liftGainAt = rpm => {
  const s = new Synth(24000);
  s.configure({overrunLevel:2, overrunPattern:'single'});
  s.setParams({rpm, speed:65, effect:'overrun', liftLoad:0.9});
  s.lift.next = 0;
  s._liftRandom = () => 0.1;
  s._scheduleLift(0);
  return s.liftVoices[0].gain;
};
assert(liftGainAt(4500) > liftGainAt(2600));
const liftWithoutMetadata = new Synth(24000);
liftWithoutMetadata.configure({overrunLevel:2});
liftWithoutMetadata.setParams({rpm:3500, speed:65, effect:'overrun'});
assert.strictEqual(liftWithoutMetadata.burst,null);

function brightness(profile, intensity) {
  const synth = new Synth(24000);
  synth.configure({profile, intensity});
  synth.setParams({rpm:3000, load:0.65, speed:60});
  const buf = new Float32Array(48000);
  synth.render(buf, 24000);
  synth.render(buf, 24000);
  let signal = 0, difference = 0;
  for (let i = 2; i < buf.length; i += 2) {
    signal += buf[i] ** 2;
    difference += (buf[i] - buf[i-2]) ** 2;
  }
  return Math.sqrt(difference / signal);
}
for (const profile of ['supra', 'v12']) {
  const soft = brightness(profile, 0.3), strong = brightness(profile, 1);
  assert(strong > soft * 1.15, profile + ' brightness: ' + soft + ' -> ' + strong);
}
console.log('Effects OK');

// 使用车机「试听」同一段脚本化驾驶，经车况输入和合成器执行两次，供离线试听。
if (process.argv.includes('--preview')) {
  const fs = require('fs'), sr = 24000, n = Math.round(sr * Demo.TICK_MS / 1000);
  const frames = [];
  for (const level of [0, 2]) {
    const synth = new Synth(sr), samples = Demo.samples({loadSource:'auto',carIdle:800,carRedline:4800,maxTorque:400});
    synth.configure({profile:'supra',volume:0.55,shiftLevel:level,overrunLevel:level,
      carIdle:800,carRedline:4800,maxTorque:400,startSound:false});
    for (const sample of samples) {
      if (sample.effect) console.log(sample.effect, (frames.length / sr).toFixed(2));
      synth.setParams(sample);
      const buf = new Float32Array(n * 2);
      synth.render(buf, n);
      for (let i = 0; i < n; i++) frames.push(buf[2 * i]);
    }
  }
  const wav=Buffer.alloc(44+2*frames.length);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length-8,4); wav.write('WAVEfmt ',8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(sr,24); wav.writeUInt32LE(2*sr,28); wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34); wav.write('data',36); wav.writeUInt32LE(wav.length-44,40);
  const passFrames = Math.round(sr * Demo.DURATION_MS / 1000) + n;
  frames.forEach((v,i)=>{
    const t=i%passFrames, fade=Math.min(1,t/1200,(passFrames-t)/2400);
    wav.writeInt16LE(Math.round(v*fade*25000),44+2*i);
  });
  fs.mkdirSync('dist',{recursive:true});
  fs.writeFileSync('dist/effects-ab.wav',wav);
}
