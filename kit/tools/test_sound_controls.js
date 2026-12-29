'use strict';
// Run against the staged app after build.py --preview-only. No car or audio device.
const assert = require('assert');
const path = require('path');
const root = path.resolve(__dirname, '../../dist/iconix_sounds/source/javascript');
const load = name => require(path.join(root,name));
const { Recorder } = load('kit/record');
const cv = new Recorder(1600,520,{textScale:1.164});
cv.own = true;
let app, draw, tap, touch, now=100000;
const spec = load('kit/app-spec.json');
const values = Object.fromEntries(spec.settings.map(s => [s.key,s.default]));
const clicks = {};
const ctx = {
  spec, log:{info(){},warn(){}}, ui:{onClick:(k,fn)=>{clicks[k]=fn;},image:(_,c)=>c},
  settings:{get:k=>values[k],set:(k,v)=>{values[k]=v;}},
  canvas:()=>cv.reset(), loop:(_,fps,fn)=>{draw=fn;},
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
  click('shiftLevel:2'); click('overrunLevel:1');
  assert.strictEqual(values.shiftLevel,2); assert.strictEqual(values.overrunLevel,1);
  click('vol-');assert.strictEqual(values.volume,75);
  assert(touch(1,1100,180));assert(touch(3,1233,180));
  assert.strictEqual(values.volume,50);
  tap(670,149);frame();assert(cv.targets.some(t=>t.key==='back'));
  tap(1390,100);frame();assert(cv.targets.some(t=>t.key==='menu'));
  console.log('Home, profile picker, controller, mute, intensity and touch OK');
  process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
