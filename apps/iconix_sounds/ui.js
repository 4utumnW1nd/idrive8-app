(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IconixUI = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 1600 × 520. The top 38 pixels belong to the kit, split view ends at x=1140.
  const W = 1600, H = 520, OUTPUT_WINDOW_MS = 15000;
  const C = {
    bg:'#060e19', bg2:'#0a1320', panel:'#101e30', edge:'#27394e', text:'#f4f8fc',
    dim:'#a2b5cd', faint:'#8297b2', accent:'#357fd2', accent2:'#5abaff',
    ok:'#4ddac6', crit:'#ff5468', warn:'#ffb020'
  };
  const X1_NARROW = 1132, X1_WIDE = 1572, X0 = 488;
  let X1 = X1_NARROW;
  function setWide(wide) { X1 = wide ? X1_WIDE : X1_NARROW; }
  const levels = [30, 50, 70, 90, 100];
  const tone = ['柔和','自然','运动','激进','极致'];
  const effectLabels = { crisp:'清脆', heavy:'厚重', single:'单响', series:'连响' };
  const modeNames = { eco:'节能', comfort:'舒适', sport:'运动', sportplus:'运动+' };
  const kinds = { turbo4:'I4', supra:'I6', boxer:'F4', boxer6:'F6', turbo5:'I5', v8:'V8', v10:'V10', v12:'V12' };

  function box(key, act, arg, x, y, w, h) { return { key, act, arg, x, y, w, h, r: 9 }; }

  // Home drawing, controller targets and the drag track use the same coordinates.
  function homeBounds(place) {
    if (!place || !place.id8 || !place.full || !(place.scale > 0)) return null;
    // Coordinates are relative to the existing logical origin, also used for touch.
    const min = Math.ceil((32 - place.ox) / place.scale);
    const max = Math.floor((place.w - 32 - place.ox) / place.scale);
    return max - min >= 1900 ? { min, max } : null;
  }

  function geometry(wide, bounds) {
    const origin = bounds ? bounds.min : 32;
    const width = bounds ? bounds.max - origin : 0;
    const firstEdge = origin + Math.round(width * 0.35);
    const secondEdge = origin + Math.round(width * 0.65);
    const end = bounds ? secondEdge - 15 : wide ? 1180 : 1120;
    const left = bounds ? firstEdge - 15 : wide ? 550 : 506;
    const outputLeft = bounds ? secondEdge + 15 : end + 30;
    const outputRight = bounds ? bounds.max : 1568;
    const x = bounds ? firstEdge + 15 : wide ? 584 : 548;
    const start = x + (wide ? 124 : 112);
    const home = [
      box('menu','menu',null,left-(wide ? 200 : 183),110,wide ? 200 : 183,91),
      box('mute','mute',null,end-204,48,204,76),
      box('vol-','vol',-1,start,141,78,82),
      box('vol+','vol',1,end-166,141,78,82)
    ];
    function row(y, options, act) {
      const step = (end-start+10)/options.length;
      return options.map((arg,i) => box(act+':'+arg,act,arg,start+step*i,y,step-10,82));
    }
    const intensity = row(233, levels, 'intensity');
    const voice = row(325,['crisp','heavy'],'overrunTone'), pattern = row(417,['single','series'],'overrunPattern');
    return { end, left, x, origin, outputLeft, outputRight, home:home.concat(intensity,voice,pattern), intensity,
      track:{ a:start+94, b:end-182 }, effectRows:[voice,pattern] };
  }
  const layouts = [geometry(false), geometry(true)];
  function layout(wide, bounds) { return wide && bounds ? geometry(true, bounds) : layouts[wide ? 1 : 0]; }
  function hits(profiles, wide, menu, bounds) {
    if (!menu) return layout(wide, bounds).home;
    const end = wide ? 1568 : 1120;
    const step = (end-32+16)/4;
    const list = [box('back','back',null,end-230,52,230,80)];
    profiles.forEach((p,i) => list.push(box('profile:'+p.id,'profile',p.id,
      32+(i%4)*step,151+Math.floor(i/4)*179,step-16,161)));
    return list;
  }
  function volAt(x,y,wide,clamp,bounds) {
    const l = layout(wide,bounds), minus = l.home[2], plus = l.home[3];
    if (!clamp && (x<=minus.x+minus.w || x>=plus.x || y<minus.y || y>minus.y+minus.h)) return -1;
    return Math.max(0,Math.min(1,(x-l.track.a)/(l.track.b-l.track.a)));
  }
  function hitAt(profiles,x,y,diag,wide,menu,bounds) {
    const list = diag ? hitsDiag(wide,diag.details) : hits(profiles,wide,menu,bounds);
    return list.find(h => x>=h.x && x<=h.x+h.w && y>=h.y && y<=h.y+h.h) || null;
  }

  function button(g,h,label,selected,size,disabled) {
    tile(g,h.x,h.y,h.w,h.h,h.r,disabled?'#0c1725':selected?'#11375b':C.panel,
      disabled?'#1b293a':selected?'#296398':C.edge);
    if (selected) g.rect(h.x+2,h.y+14,5,h.h-28,C.accent2);
    if (label) g.text(label,h.x+h.w/2,h.y+h.h/2+size*.35,size,
      disabled?'#718198':selected?C.text:'#d4e2f4','center');
  }
  function drawMenu(g,s) {
    const list = hits(s.profiles,s.wide,true);
    g.text('选择声浪',32,103,35,C.text);
    button(g,list[0],'返回',false,26);
    s.profiles.forEach((p,i) => {
      const h = list[i+1], on = p.id===s.profile;
      button(g,h,null,on);
      g.text(kinds[p.id] || '',h.x+24,h.y+51,27,on?C.accent2:C.dim,'left',true);
      if (on) g.text('已选',h.x+h.w-24,h.y+48,21,C.accent2,'right');
      g.text(p.name,h.x+24,h.y+121,s.wide?35:28,C.text);
    });
  }
  function drawInfo(g,s,right,l) {
    const x = s.diag ? 32 : l.origin;
    const compact = right-x<568, blue=C.accent2, dim=C.dim;
    const mode = '驾驶模式   ' + (modeNames[s.mode] || '--');
    g.text(mode,x,85,compact?19:23,blue,'left',true);
    const audio = s.audio || { ok:false, text:'Audio-Dienst nicht verbunden' };
    const status = s.parked?'停车时静音':!s.enabled?'已静音':translated(g,audio.text);
    const color = !s.enabled ? C.warn : audio.ok ? C.ok : C.crit;
    const statusSize = compact?18:22, maxWidth=right-x+32-(compact?198:238);
    const text = g.width ? fit(g,status,statusSize,maxWidth) : cut(status,22);
    const length = g.width ? g.width(text,statusSize) : text.length*statusSize/2;
    g.rrect(right-length-24,69,12,12,6,color);
    g.text(text,right,84,statusSize,s.enabled?dim:C.warn,'right','light');
    const current = s.profiles.find(p => p.id===s.profile);
    g.text(current?current.name:'--',x,176,compact?36:53,C.text,'left',true);
    if (!s.diag) {
      const menu=l.home[0];
      button(g,menu,'切换声浪',false,compact?23:27);
      g.line(right-29,146,right-19,156,3,blue);
      g.line(right-19,156,right-29,166,3,blue);
    }
    g.line(x,222,right,222,1,C.edge);
    g.text('转速',x,263,22,dim);
    g.text('rpm',x+60,263,18,dim);
    g.text('车速',right,263,22,dim,'right');
    g.text('km/h',right-59,263,18,dim,'right');
    const number = v => v==null?'--':String(Math.round(v));
    g.text(number(s.rpm),x-2,345,60,C.text,'left',true);
    g.text(number(s.speed),right,345,60,C.text,'right',true);
    if (!s.diag) {
      const center = (x + right) / 2;
      const gear = s.gear > 0 ? String(s.gear) : s.gear === -1 ? 'R' : s.gear === 0 ? 'N/P' : '--';
      g.text('挡',center,263,22,dim,'center');
      g.text(gear,center,344,gear.length > 2 ? 40 : 60,blue,'center',true);
    }

    const limit = s.redline || 4800, top = Math.ceil(limit/1000)*1000;
    const count = compact?35:56, step = (right-x)/count;
    for(let i=0;i<count;i++) {
      const high = i/count*top >= limit-500;
      const lit = i/count*top < (s.rpm || 0);
      g.rect(x+i*step,367,step-3,30,lit?(high?C.crit:blue):(high?'#653041':'#22374e'));
    }
    for(let n=0;n<=top;n+=1000) {
      const align = n===0?'left':n===top?'right':'center';
      g.text(String(n),x+(right-x)*n/top,424,compact?16:20,n>=limit-500?C.crit:dim,align);
    }
    const load = Math.max(0,Math.min(1,s.load||0)), width=right-x-256;
    g.text('发动机负载',x,487,compact?20:23,dim);
    g.rrect(x+138,470,width,11,5,C.edge);
    if (load>0) g.rect(x+138,470,width*load,11,C.ok);
    g.text(s.load==null?'--':Math.round(load*100)+'%',right,488,compact?28:34,C.ok,'right',true);
  }
  function drawControls(g,s,l) {
    const size = s.wide?25:21;
    g.line((l.x+l.left)/2,55,(l.x+l.left)/2,496,1,C.edge);
    g.text('声浪调节',l.x,100,31,C.text);
    const muted = !s.enabled && !s.parked;
    button(g,l.home[1],muted?'取消静音':'静音',muted,26);
    g.text(s.cal?'校准':'声浪音量',l.x,193,size,C.dim);
    for (const h of [l.home[2],l.home[3]]) {
      button(g,h,null,false);
      const cx=h.x+h.w/2;
      g.line(cx-14,182,cx+14,182,3,C.text);
      if(h.arg>0) g.line(cx,168,cx,196,3,C.text);
    }
    const a=l.track.a,b=l.track.b;
    if(s.cal) {
      const k=s.cal;
      const msg=k.off?'补偿已关闭':k.vol==null?'等待读取车机音量':'车机音量 '+k.vol+'   '+(k.db>0?'+':'')+Math.round(k.db*2)/2+' dB';
      g.text(msg,(a+b)/2,190,s.wide?22:16,C.warn,'center');
    } else {
      const v=Math.max(0,Math.min(1,s.volume)), pos=a+(b-a)*v;
      g.rrect(a,178,b-a,8,4,C.edge);
      if(v>0) g.rect(a,178,pos-a,8,C.accent2);
      g.rrect(pos-9,164,18,36,7,C.text);
      g.text(Math.round(v*100)+'%',l.end,193,28,C.text,'right',true);
    }
    g.text('激进程度',l.x,285,size,C.dim);
    l.intensity.forEach((h,i)=>button(g,h,tone[i],h.arg===Math.round(s.intensity*100),s.wide?23:20));
    l.effectRows.forEach((row,i)=>{
      g.text(i?'回火节奏':'回火声音',l.x,row[0].y+52,size,C.dim);
      row.forEach(h=>button(g,h,effectLabels[h.arg],h.arg===s[h.act],22));
    });
  }
  function drawOutput(g,s,l) {
    const x = l.outputLeft, w = l.outputRight - x;
    tile(g,x,55,w,444,12,C.bg2,C.edge);
    const left = x + 24, right = x + w - 24;
    const out = s.output || {};
    const muted = !s.enabled || s.parked;
    const state = muted ? '已静音' : out.ducked ? '音量已降低' : out.opening ? '等待播放' :
      out.playing ? '播放中' : '无输出';
    const peak = !muted && Number.isFinite(out.peak) ? out.peak : null;
    g.text('声浪输出',left,106,28,C.text);
    g.text(state,left,156,22,out.playing && !muted ? C.ok : C.dim);
    g.line(left,184,right,184,1,C.edge);
    g.text(peak === null ? '-- dBFS' : peak + ' dBFS',right,156,22,C.dim,'right',true);
    const plotLeft = left + 39, top = 217, bottom = 348;
    const xAt = at => plotLeft + (right - plotLeft) * (1 - (out.now - at) / OUTPUT_WINDOW_MS);
    const yAt = db => top + (bottom - top) * Math.max(0, Math.min(1, -db / 60));
    for (const db of [0,-15,-30,-45,-60]) {
      const y = yAt(db);
      g.text(String(db),plotLeft-8,y+5,16,C.dim,'right');
      g.line(plotLeft,y,right,y,1,C.edge);
    }
    let prev = null;
    for (const point of out.samples || []) {
      if (point.peak === null) { prev = null; continue; }
      if (prev && point.at - prev.at <= 600)
        g.line(xAt(prev.at),yAt(prev.peak),xAt(point.at),yAt(point.peak),3,C.accent2);
      prev = point;
    }
    for (const event of out.events || []) {
      const ex = Math.max(plotLeft+6,Math.min(right-6,xAt(event.at)));
      const ey = Math.max(top+6,Math.min(bottom-6,yAt(event.peak === null ? -60 : event.peak)));
      outputMarker(g,event.type,ex,ey,event.type === 'overrun' ? C.warn : C.accent2);
    }
    for (let i=0;i<=5;i++) {
      const seconds = (i / 5 - 1) * OUTPUT_WINDOW_MS / 1000;
      const tick = plotLeft + (right - plotLeft) * i / 5;
      g.text(Math.round(seconds) + ' s',tick,378,17,C.dim,i===0?'left':i===5?'right':'center');
    }
    g.line(left,398,right,398,1,C.edge);
    const half = (right - left - 12) / 2;
    for (const [i,type,label,onColor] of [[0,'overrun','回火',C.warn],[1,'shift','放炮',C.accent2]]) {
      const bx = left + i*(half+12), active = !muted && out.active === type;
      tile(g,bx,423,half,50,8,C.panel,active ? onColor : C.edge);
      outputMarker(g,type,bx+21,448,active ? onColor : C.faint);
      g.text(label,bx+38,456,22,active ? C.text : C.dim);
    }
  }

  function outputMarker(g,type,x,y,color) {
    if (type === 'overrun') {
      g.line(x,y-6,x+6,y,3,color);
      g.line(x+6,y,x,y+6,3,color);
      g.line(x,y+6,x-6,y,3,color);
      g.line(x-6,y,x,y-6,3,color);
    } else {
      g.rrect(x-5,y-5,10,10,5,color);
    }
  }
  function draw(g,s) {
    setWide(s.wide);
    g.rect(0,0,W,H,C.bg);
    const l=layout(s.wide,s.bounds);
    if(s.menu && !s.diag) return drawMenu(g,s);
    drawInfo(g,s,s.diag?436:l.left,l);
    if(s.diag) drawDiag(g,s);
    else {
      drawControls(g,s,l);
      if (s.wide) drawOutput(g,s,l);
    }
  }

  var DIAG_LINES = 12;   // 126 + 11 * 27 = 423: über den Knöpfen (458)
  function hitsDiag(wide, details) {
    if (wide !== undefined) setWide(wide);
    var out = [{ key: 'diag-mode', act: 'diagMode', arg: null, x: X0, y: 458, w: 220, h: 46, r: 6 }];
    if (details) out.push({ key: 'diag-next', act: 'diagNext', arg: null, x: X1 - 408, y: 458, w: 190, h: 46, r: 6 });
    out.push({ key: 'diag-close', act: 'diagClose', arg: null, x: X1 - 206, y: 458, w: 206, h: 46, r: 6 });
    return out;
  }
  function tile(g, x, y, w, h, r, fill, edge) {
    g.rrect(x, y, w, h, r, edge);
    g.rrect(x + 1.5, y + 1.5, w - 3, h - 3, Math.max(0, r - 1.5), fill);
  }

  function fit(g, text, size, width) {
    if (!g.width || g.width(text, size) <= width) return text;
    while (text && g.width(text + '…', size) > width) text = text.slice(0, -1);
    return text + '…';
  }
  function translated(g, text) { return g.translate ? g.translate(text) : text; }
  var LIGHT = { ok: C.ok, wait: C.warn, bad: C.crit };

  // s.diag = { model: diagnose.build(...), details: bool, lines: [...], page: 0 }
  function drawDiag(g, s) {
    var d = s.diag, b = hitsDiag(undefined, d.details), i;
    tile(g, X0 - 20, 46, X1 - X0 + 40, 468, 8, C.panel, C.edge);
    g.text('Audio-Diagnose', X0, 84, 28, C.text, 'left', 'light');
    g.line(X0, 98, X1, 98, 1.5, C.edge);
    g.line(X0, 98, X0 + 96, 98, 3, C.accent);
    if (d.details) drawDiagLines(g, s, d); else drawDiagCards(g, s, d.model);
    for (i = 0; i < b.length; i++) {
      var q = b[i], label = q.act === 'diagMode' ? (d.details ? 'Zur Übersicht' : 'Technische Details') : q.act === 'diagNext' ? 'Weiter' : 'Schließen';
      if (q.act === 'diagClose') g.rrect(q.x, q.y, q.w, q.h, q.r, C.accent); else tile(g, q.x, q.y, q.w, q.h, q.r, C.bg2, C.edge);
      g.text(label, q.x + q.w / 2, q.y + 32, 21, q.act === 'diagClose' ? '#ffffff' : C.text, 'center', q.act === 'diagClose' ? false : 'light');
    }
  }

  // Übersicht: ein Satz zum Gesamtzustand, darunter sechs Karten (Ampelpunkt, Titel, Zustand, Tipp)
  function drawDiagCards(g, s, m) {
    var w = (X1 - X0 - 16) / 2, h = 92, y0 = 154, max = s.wide ? 50 : 28, i;
    g.rrect(X0, 110, X1 - X0, 36, 6, LIGHT[m.state]);
    g.rrect(X0 + 1.5, 111.5, X1 - X0 - 3, 33, 5, C.bg2);
    g.rrect(X0 + 14, 122, 12, 12, 6, LIGHT[m.state]);
    g.text(fit(g, cut(translated(g, m.text), s.wide ? 103 : 60), 20, X1 - X0 - 46), X0 + 38, 135, 20, C.text, 'left', 'light');
    for (i = 0; i < m.cards.length; i++) {
      var c = m.cards[i], x = X0 + (i % 2) * (w + 16), y = y0 + Math.floor(i / 2) * (h + 8);
      tile(g, x, y, w, h, 8, C.bg2, C.edge);
      g.rrect(x, y + 12, 4, h - 24, 2, LIGHT[c.state]);
      g.text(c.title, x + 18, y + 26, 17, C.dim, 'left', 'light');
      var value = translated(g, c.value), hint = translated(g, c.hint);
      var v = wrapWords(value, max), tip = wrapWords(hint, s.wide ? 62 : 35);
      if (g.width && g.width(value, 20) > w - 28) {
        var line = fit(g, value, 20, w - 28).slice(0, -1);
        v = [line, fit(g, value.slice(line.length).trim(), 20, w - 28)];
      }
      g.text(v[0] || '', x + 18, y + 52, 20, C.text, 'left', 'light');
      if (v[1]) g.text(cut(v.slice(1).join(' '), max), x + 18, y + 76, 20, C.text, 'left', 'light');
      else if (tip[0]) g.text(fit(g, cut(tip.join(' '), s.wide ? 62 : 35), 16, w - 28), x + 18, y + 76, 16, c.state === 'ok' ? C.faint : LIGHT[c.state], 'left', 'light');
    }
  }

  function drawDiagLines(g, s, d) {
    var pages = Math.max(1, Math.ceil(d.lines.length / DIAG_LINES));
    var page = ((d.page || 0) % pages + pages) % pages;
    g.text('Seite ' + (page + 1) + '/' + pages, X1, 84, 20, C.dim, 'right', 'light');
    var ls = d.lines.slice(page * DIAG_LINES, page * DIAG_LINES + DIAG_LINES), maxL = s.wide ? 102 : 66;   // passend zum Umbruch in main.js
    for (var i = 0; i < ls.length; i++) g.text(fit(g, cut(translated(g, ls[i]), maxL), 19, X1 - X0), X0, 126 + i * 27, 19, C.dim, 'left', 'light');
  }

  function cut(t, n) { t = String(t || ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; }
  function wrapWords(t, n) {
    var out = [], line = '';
    String(t || '').split(' ').forEach(function (w) {
      if (line && line.length + 1 + w.length > n) { out.push(line); line = w; } else line = line ? line + ' ' + w : w;
    });
    if (line) out.push(line);
    return out;
  }

  return { W: W, H: H, OUTPUT_WINDOW_MS, homeBounds, colors: C, draw: draw, hits: hits, hitsDiag: hitsDiag, hitAt: hitAt, volAt: volAt, DIAG_LINES: DIAG_LINES, X1_NARROW: X1_NARROW, X1_WIDE: X1_WIDE };
});
