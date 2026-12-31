'use strict';
// Run after build.py iconix_sounds --language zh-CN --preview-only
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../../dist/iconix_sounds/source/javascript');
const app = name => require(path.join(root, name));
const { Canvas } = app('kit/canvas');
const fonts = app('kit/fonts');
const ui = app('ui');
const profiles = app('profiles').list;
const spec = app('kit/app-spec.json');
const original = require('../../apps/iconix_sounds/app.json');
const locale = app('kit/locale.json');
assert.strictEqual(locale.language, 'zh-CN');
assert(fonts.has('cjk'));
const atlas = fonts.get('label', 24, '声浪');
for (const value of Object.values(locale.strings)) {
  for (const ch of value) assert(atlas.glyphs[ch.codePointAt(0)], 'Missing glyph ' + ch);
}
spec.settings.forEach((s, i) => {
  const before = original.settings[i];
  assert(/[\u4e00-\u9fff]/.test(s.label));
  assert.strictEqual(s.key, before.key);
  assert.strictEqual(s.default, before.default);
  if (s.options) assert.deepStrictEqual(s.options.map(a => a[0]), before.options.map(a => a[0]));
});
const state = { profiles, profile: 'supra', enabled: true, volume: 0.8, mode: 'sport', sport: true,
  rpm: 3050, gear: 4, output: {now:6000, peak:-18, active:'shift', playing:true,
    samples:[{at:1000,peak:-36},{at:1500,peak:-24},{at:2000,peak:-31},
      {at:2500,peak:-13},{at:3000,peak:-22},{at:3500,peak:-27},{at:4000,peak:-32},
      {at:4500,peak:-15},{at:5000,peak:-28},{at:5500,peak:-20},{at:6000,peak:-18}],
    events:[{at:2500,type:'overrun',peak:-13},{at:5500,type:'shift',peak:-20}]}, load: 0.48, intensity: 0.7, overrunTone:'heavy', overrunPattern:'single', speed: 86, redline: 6500, audio: {ok:true, text:'In der CarPlay-Musik · spielt'} };
const data = { connected: true, ds: {version:'1.4.1',playing:true}, rpm:3050, speed:86, gear:4, enabled:true,
  volume:0.8, route:{label:'In der CarPlay-Musik', mixing:true, compStep:1, compDb:2, vol:15, points:2},
  marks:[{name:'app',text:'AUTOSTART',up:7}] };
function render(name, changes) {
  const canvas = new Canvas(ui.W,ui.H);
  const g = app('graphics')(canvas);
  const labels = [], draw = g.text;
  g.text = (s,...args) => { const label = g.translate(s);
    for (const ch of label) if (/[一-鿿]/.test(ch)) assert(atlas.glyphs[ch.codePointAt(0)], ch);
    labels.push(label); draw(s,...args); };
  ui.draw(g, Object.assign({},state,changes));
  if (process.argv.includes('--preview')) {
    fs.writeFileSync(path.join(root,'../../../',name+'.png'),canvas.png());
    console.log(name, labels.slice(12).join(' | '));
  }
  return labels;
}
for (const wide of [true,false]) {
  const suffix = wide ? '-wide' : '-split';
  const labels = render('sound'+suffix,{wide});
  const menu = render('profiles'+suffix,{wide,menu:true});
  for (const [id,name] of spec.settings.find(s => s.key === 'profile').options) {
    assert(menu.includes(name),name);
    assert.strictEqual(labels.includes(name),id===state.profile);
  }
  for (const label of ['声浪音量','激进程度','切换声浪','48%','回火声音','回火节奏','清脆','厚重','单响','连响']) assert(labels.includes(label),label);
  assert(labels.includes('挡') && labels.includes('4'));
  for (const label of ['声浪输出','-18 dBFS','-15 s','0 s','回火','放炮']) assert.strictEqual(labels.includes(label),wide,label);
  assert(!labels.some(t => /M240i/.test(t)));
  assert(render('silent'+suffix,{wide,enabled:false,mode:null,rpm:null,load:null,speed:null}).includes('取消静音'));
  assert(labels.includes('CarPlay 混音 · 播放中'));
  assert(render('calibration'+suffix,{wide,cal:{vol:15,db:2.5}}).includes('校准'));
  const details = { details:true, page:0, lines:['Status: Overlay-Mix: aus'] };
  assert(render('details'+suffix,{wide,diag:details}).includes('状态: 叠加混音: 关闭'));
  const diag = model => ({model:app('diagnose').build(model)});
  const diagnosis = render('diagnosis'+suffix,{wide,diag:diag(data)});
  assert(diagnosis.includes('音频诊断'));
  assert(diagnosis.some(label => label.includes('4 挡')));
  assert(render('offline'+suffix,{wide,audio:{ok:false,text:'Audio-Dienst: Dienst läuft nicht'},diag:diag(Object.assign({},data,{connected:false,ds:null,why:'Dienst läuft nicht'}))}).includes('服务未运行'));
}
const {Recorder, play, atlasById} = app('kit/record');
for (const label of ['动力四缸', 'Supra 直六', '肌肉 V8', '设置', '音量', '静音 / 取消静音']) {
  const r = new Recorder(ui.W, ui.H, {textScale: 1.164});
  r.text(label, 0, 50, 24, '#ffffff', {literal:true, font:'light'});
  assert(r.atlases.size > 0);
  for (const id of r.atlases) assert.strictEqual(atlasById(id).family, 'cjk', label);
  const fallback = new Recorder(ui.W, ui.H, {textScale: 1.164});
  fallback.text(label.replace(/[一-鿿]/g, '?'), 0, 50, 24, '#ffffff', {literal:true, font:'light'});
  assert.notDeepStrictEqual(r.words(), fallback.words());
}
const setting = key => spec.settings.find(s => s.key === key);
const sheet = app('kit/sheet').listSheet({
  schema: spec.settings,
  get: key => setting(key).default,
  display: key => setting(key).options.find(o => o[0] === setting(key).default)[1]
});
const recorder = new Recorder(ui.W, ui.H);
sheet.draw(recorder, app('kit/themes').theme());
const settingsCanvas = new Canvas(ui.W, ui.H);
settingsCanvas.fillRect(0, 0, ui.W, ui.H, ui.colors.bg);
play(recorder.words(), settingsCanvas);
if (process.argv.includes('--preview')) fs.writeFileSync(path.join(root,'../../../settings.png'), settingsCanvas.png());
console.log('Sound Drive zh-CN OK');
