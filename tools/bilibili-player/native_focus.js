'use strict';
/**
 * Minimal BMW ID8 DynamicMediaPlayer audio-focus helper for bilibili-player.
 *
 * The car's root-owned SOME/IP policy allows a root service to talk to mediaapp's
 * DynamicMediaPlayer (0xB0C0, DynamicMediaPlayerMedia = instance 1).  The service
 * grants an audio focus token; the writer (alsa_play.py) may then open and write
 * the SmartX dynamic-media port.  This helper owns only the focus token.
 *
 * Protocol: one JSON object per stdout line.
 *   {"event":"ready","status":"HAS_FOCUS","connection":"CS_CONNECTED"}
 *   {"event":"lost","status":"LOST_FOCUS","connection":"..."}
 *   {"event":"unavailable","error":"...","status":"...","connection":"..."}
 *   {"event":"released","result":"OK"}
 *   {"event":"error","error":"..."}
 * stdin line "release" (or EOF) releases the focus and exits.  SIGTERM/SIGINT
 * also release before exit.  Exit codes: 0 released, 1 startup error,
 * 2 focus lost or release timeout, 3 focus or connection not granted within
 * the wait (another source, normally CarPlay, still holds the speakers).
 *
 * Environment:
 *   BILIPLAY_FOCUS_DESC  optional generated interface JSON (ID8 MainApp21)
 *   BILIPLAY_CLIENT_ID   numeric client id (default 20112)
 *   BILIPLAY_FOCUS_WAIT_MS  how long a pending request may wait for HAS_FOCUS
 *                           before the player asks again (default 15000)
 */
var fs = require('fs');
var someip = require(process.env.BILIPLAY_SOMEIP || '/usr/lib/someip.node');
var CLIENT_ID = process.env.BILIPLAY_CLIENT_ID || '20112';
var DESC = process.env.BILIPLAY_FOCUS_DESC || '/usr/lib/oap-mainapp21/src-gen/someip/de_bmw_infotainment_entertainment_dynamicmediaplayer_DynamicMediaPlayer.json';
var FOCUS_WAIT_MS = Number(process.env.BILIPLAY_FOCUS_WAIT_MS) > 0 ? Number(process.env.BILIPLAY_FOCUS_WAIT_MS) : 15000;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

function fallbackDescriptor() {
  function str(n) { return { n: n, t: 'Utf16D', bo: true }; }
  function named(n, t) { t.n = n; return t; }
  function enumType(names) {
    var e = {};
    names.split(' ').forEach(function (n, i) { e[n] = i; });
    return { t: 'Enum', w: 1, e: e };
  }
  function struct() {
    return { t: 'Struct', e: Array.prototype.slice.call(arguments) };
  }
  var dynError = function () {
    return named('dynMediaPlayerError', enumType('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED TOKEN_NOT_VALID CONNECTION_STATE_NOT_VALID'));
  };
  return {
    name: 'DynamicMediaPlayer',
    serviceId: 0xB0C0,
    version: { major: 1, minor: 0 },
    instances: { DynamicMediaPlayerMedia: 1 },
    methods: {
      getAudioFocus: {
        id: 23,
        schema: struct(str('clientId'), str('clientName'), { n: 'timeOutHeartBeatTimer', t: 'Int32' }),
        retSchema: struct(dynError(), str('token')),
        reliable: true
      },
      releaseAudioFocus: {
        id: 24,
        schema: struct(str('token')),
        retSchema: struct(dynError()),
        reliable: true
      }
    },
    fields: {
      currentAudioFocus: {
        schema: struct(str('token'), str('clientId'), str('clientName'),
          named('status', enumType('HAS_FOCUS LOST_FOCUS PENDING NO_FOCUS'))),
        getter: { id: 2, reliable: true },
        event: { id: 32770, groups: [1], reliable: true }
      },
      connectionState: {
        schema: enumType('CS_DISCONNECTED CS_DISCONNECTING CS_CONNECTING CS_CONNECTED CS_SUSPENDED'),
        getter: { id: 4, reliable: true },
        event: { id: 32772, groups: [1], reliable: true }
      }
    },
    events: {},
    eventGroups: { fields: { 32770: [1], 32772: [1] }, events: {} }
  };
}

function loadDescriptor() {
  try {
    var d = JSON.parse(fs.readFileSync(DESC, 'utf8'));
    if (d && d.serviceId === 0xB0C0 && d.instances && typeof d.instances.DynamicMediaPlayerMedia === 'number') return d;
  } catch (e) { /* fall back to the minimal descriptor */ }
  return fallbackDescriptor();
}

function valueName(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return v;
}

var proxy = null;
var token = '';
var released = false;
var stopping = false;
var monitor = null;

function finish(code) {
  if (stopping) return;
  stopping = true;
  if (monitor) { clearInterval(monitor); monitor = null; }
  function done() {
    try {
      if (proxy && typeof proxy.shutdown === 'function') {
        Promise.resolve(proxy.shutdown()).catch(function () {}).then(function () { process.exit(code); });
      } else {
        process.exit(code);
      }
    } catch (e) { process.exit(code); }
  }
  if (proxy && token && !released) {
    released = true;
    var timer = setTimeout(done, 1800);
    Promise.resolve().then(function () {
      return proxy.callMethod('releaseAudioFocus', { token: token }, 2000);
    }).then(function (r) {
      clearTimeout(timer);
      emit({ event: 'released', result: valueName(r && r.dynMediaPlayerError) });
      done();
    }, function (e) {
      clearTimeout(timer);
      emit({ event: 'released', error: String(e && e.message || e) });
      done();
    });
  } else {
    done();
  }
}

function startMonitor() {
  var bad = 0, checking = false;
  monitor = setInterval(function () {
    if (checking || stopping) return;
    checking = true;
    Promise.all([
      proxy.getValue('currentAudioFocus', 1500),
      proxy.getValue('connectionState', 1500)
    ]).then(function (a) {
      var focus = a[0], conn = valueName(a[1]);
      var status = valueName(focus && focus.status);
      var same = !focus || !focus.token || String(focus.token) === String(token);
      if (same && status === 'HAS_FOCUS' && conn === 'CS_CONNECTED') { bad = 0; }
      else if (++bad >= 2) {
        emit({ event: 'lost', status: status, connection: conn });
        token = '';   // do not try to release a token that was taken away
        finish(2);
      }
    }, function (e) {
      if (++bad >= 3) {
        emit({ event: 'lost', error: String(e && e.message || e) });
        token = '';
        finish(2);
      }
    }).then(function () { checking = false; }, function () { checking = false; });
  }, 1000);
}

async function main() {
  var desc = loadDescriptor();
  proxy = await someip.buildProxy(desc, 'DynamicMediaPlayerMedia');
  await proxy.init();
  var until = Date.now() + 5000;
  while (Date.now() < until) {
    if (proxy.isAvailable()) break;
    await sleep(100);
  }
  if (!proxy.isAvailable()) throw new Error('DynamicMediaPlayerMedia not available');
  var r = await proxy.callMethod('getAudioFocus', {
    clientId: CLIENT_ID, clientName: CLIENT_ID, timeOutHeartBeatTimer: 0
  }, 5000).catch(function (e) {
    emit({ event: 'unavailable', error: 'getAudioFocus call: ' + String(e && e.message || e) });
    finish(3);
    return null;
  });
  if (!r) return;
  var focusError = r && valueName(r.dynMediaPlayerError);
  if (focusError !== 'OK' || !r.token) {
    // Not enough speakers is a normal state while another source owns them;
    // only an argument/firmware error is fatal.  Everything else is retried
    // by the player, which starts its decoder only after a later grant.
    if (focusError === 'BAD_ARGUMENT' || focusError === 'NOT_SUPPORTED') {
      throw new Error('getAudioFocus failed: ' + JSON.stringify(r));
    }
    emit({ event: 'unavailable', error: 'getAudioFocus returned ' + (focusError || 'no token') });
    finish(3);
    return;
  }
  token = r.token;
  until = Date.now() + FOCUS_WAIT_MS;
  var status = '', conn = '';
  while (Date.now() < until) {
    var f = await proxy.getValue('currentAudioFocus', 2000);
    conn = valueName(await proxy.getValue('connectionState', 2000));
    status = valueName(f && f.status);
    if (f && String(f.token) === String(token) && status === 'HAS_FOCUS' && conn === 'CS_CONNECTED') {
      emit({ event: 'ready', status: status, connection: conn });
      startMonitor();
      return;
    }
    await sleep(150);
  }
  emit({ event: 'unavailable', error: 'audio focus not granted', status: status, connection: conn });
  finish(3);
}

function onInputLine(line) {
  if (String(line).trim() === 'release') finish(0);
}
process.stdin.setEncoding('utf8');
var input = '';
process.stdin.on('data', function (chunk) {
  input += chunk;
  var i;
  while ((i = input.indexOf('\n')) >= 0) {
    onInputLine(input.slice(0, i));
    input = input.slice(i + 1);
  }
});
process.stdin.on('end', function () { finish(0); });
process.stdin.on('error', function () { finish(0); });
process.stdin.resume();
process.on('SIGTERM', function () { finish(0); });
process.on('SIGINT', function () { finish(0); });
process.on('uncaughtException', function (e) {
  emit({ event: 'error', error: String(e && e.stack || e) });
  finish(1);
});
process.on('unhandledRejection', function (e) {
  emit({ event: 'error', error: String(e && e.stack || e) });
  finish(1);
});

main().catch(function (e) {
  emit({ event: 'error', error: String(e && e.message || e) });
  finish(1);
});
