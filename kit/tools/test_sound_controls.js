'use strict';
// 先用 build.py --preview-only 生成应用再测试，无需车辆和音频设备。
const assert = require('assert');
const path = require('path');
const root = path.resolve(__dirname, '../../dist/iconix_sounds/source/javascript');
const load = name => require(path.join(root,name));
const { Recorder } = load('kit/record');
const cv = new Recorder(1600,520,{textScale:1.164});
cv.own = true;
let app, draw, tap, touch, place, settingsChanged, now=100000;
const spec = load('kit/app-spec.json');
const values = Object.fromEntries(spec.settings.map(s => [s.key,s.default]));
const clicks = {};
const ctx = {
  spec, log:{info(){},warn(){}}, ui:{onClick:(k,fn)=>{clicks[k]=fn;},image:(_,c)=>c},
  settings:{get:k=>values[k],set:(k,v)=>{values[k]=v; if(settingsChanged)settingsChanged(k);},
    onChange:fn=>{settingsChanged=fn;}},
  canvas:()=>{ cv.reset(); cv.place = place; return cv; }, loop:(_,fps,fn)=>{draw=fn;},
  onTap:fn=>{tap=fn;}, onTouch:fn=>{touch=fn;}
};
require.cache[require.resolve(path.join(root,'kit/mgu'))]={loaded:true,exports:{run:impl=>{app=impl;}}};
load('audio_link').prototype.connect = function(){};
load('car_route').prototype.start = function(){};
load('clock').now = () => now;
load('app');
function frame() {
  now+=60;
  const next=draw();
  assert(next,'expected a new frame');
  return next.targets;
}
function click(key) {
  const button=cv.targets.find(h=>h.key===key);
  assert(button,key);
  button.run();
  return frame();
}
(async()=>{
  await app.start(ctx);
  frame();
  for(const p of load('profiles').list) {
    const list=click('menu');
    assert.strictEqual(list.length,9);
    assert.strictEqual(touch(1,1200,180),false);
    click('profile:'+p.id);
    assert.strictEqual(values.profile,p.id);
    assert(cv.targets.some(t=>t.key==='menu'));
  }
  click('menu'); click('back');
  assert.strictEqual(values.profile,'v12');
  click('intensity:90');assert.strictEqual(values.intensity,90);
  click('mute');assert.strictEqual(values.enabled,false);
  click('mute');assert.strictEqual(values.enabled,true);
  click('overrunTone:heavy'); click('overrunPattern:single');
  assert.strictEqual(values.overrunTone,'heavy'); assert.strictEqual(values.overrunPattern,'single');
  click('vol-');assert.strictEqual(values.volume,75);
  const minus = cv.targets.find(t=>t.key==='vol-');
  const plus = cv.targets.find(t=>t.key==='vol+');
  const mid = (minus.x + minus.w + plus.x) / 2;
  assert(touch(1,mid - 6,180));assert(touch(3,mid,180));
  assert.strictEqual(values.volume,50);
  const tapTarget = key => {
    const h = cv.targets.find(t=>t.key===key);
    tap(h.x+h.w/2,h.y+h.h/2);
    frame();
  };
  tapTarget('menu'); assert(cv.targets.some(t=>t.key==='back'));
  tapTarget('back'); assert(cv.targets.some(t=>t.key==='menu'));

  place = { id8:true, full:true, w:2880, scale:1.319, ox:384 };
  now += 1000;
  frame();
  const expanded = cv.targets.find(t=>t.key==='menu');
  assert(expanded.x !== 350 && expanded.x * place.scale + place.ox > 32);
  const intensity = cv.targets.filter(t=>t.key.startsWith('intensity:'));
  assert(intensity.every(t=>t.w >= 75));
  assert(intensity.at(-1).x * place.scale + place.ox < 2880 * 0.65);
  tapTarget('intensity:50');
  assert.strictEqual(values.intensity,50);
  const wideMinus = cv.targets.find(t=>t.key==='vol-');
  const widePlus = cv.targets.find(t=>t.key==='vol+');
  const wideMid = (wideMinus.x + wideMinus.w + widePlus.x) / 2;
  assert(touch(1,wideMid - 6,180)); assert(touch(3,wideMid,180));
  assert.strictEqual(values.volume,50);
  ctx.settings.set('narrow',true);
  now += 1000;
  frame();
  assert.strictEqual(cv.targets.find(t=>t.key==='menu').x,323);
  // 「试听」必须回放经过实车事件识别的脚本化驾驶样本，而不是直接调用音频服务的固定扫频。
  const sent=[];
  load('audio_link').prototype.params=function(s){sent.push(s);};
  load('car_route').prototype.audible=function(){return true;};
  clicks.BTN_TEST();
  await new Promise(ok=>setTimeout(ok,180));
  assert(sent.length>=2,'试听回放应发送多个试听样本');
  assert.strictEqual(sent[0].speed,0);
  assert.strictEqual(sent[0].gear,3);
  assert.strictEqual(values.enabled,true,'试听不修改已保存的声音开关');
  console.log('Home, profile picker, controller, mute, intensity and touch OK');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
