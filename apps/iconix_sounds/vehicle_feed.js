'use strict';
/*
 * Sound Drive – Fahrzeugdaten über SOME/IP (ctx.signals des idrive7-apps-Kits)
 *
 * Signale und Skalierung laut idrive7-apps (live_data/signals.js, README Abschnitt 7):
 *   Drehzahl  CDS.statusEngineSpeed2.actualValueRPMEngineCrankshaft      * 0.25      (65535 = ungültig)
 *   Tempo     Vehicle2.statusCarSpeed2.speedVehicleCentreOfGravity        * 0.015625  (65535 = ungültig)
 *   Moment    FES.statusActualValueTorque2.actualValueTorqueCrankshaft    * 0.5 - 1023.5 Nm (4095 = ungültig)
 *   Gaspedal  AcceleratorPedal.AngleAcceleratorPedal.actualValueAngleAcceleratorPedal * 0.025 % (UNBESTÄTIGT)
 *
 * Abgeglichen mit idrive7-apps: kit/runtime/signals.js (watch ist async, liefert das Struct mit Rohwerten,
 * abonniert die Felder – kein Polling nötig) und kit/runtime/car.js (Faktoren, ungültige Rohwerte).
 * Die ersten Rohwerte werden geloggt (data/iconix_sounds.log).
 */
const EventEmitter = require('events');
const Clock = require('./clock');

const IF = {
  CDS: 'de.bmw.infotainment.vehicle.CDS',
  V2: 'de.bmw.infotainment.vehicle.Vehicle2',
  FES: 'de.bmw.infotainment.drivingexcitement.FES',
  PEDAL: 'de.bmw.powertrain.AcceleratorPedal',
  GEAR: 'de.bmw.infrastructure.VehicleInformation'
};
const FRESH_MS = 1500;
// Das Tempo kommt nur bei Änderung: länger gültig, sonst stünde bei gleichmäßiger Fahrt 0 km/h da
const SPEED_FRESH_MS = 8000;
// Gear and RPM arrive in different callbacks. Retain the candidate long enough
// to see the RPM response, while using a short history to find the pre-shift RPM.
const SHIFT_WINDOW_MS = 300, SHIFT_LOOKBACK_MS = 180, UPSHIFT_SETTLE_MS = 80;
// Conservative starting points for the car test, expressed in measured RPM.
const UPSHIFT_MIN_DROP = 120, DOWNSHIFT_MIN_RISE = 200;
const DOWNSHIFT_MIN_BEFORE = 2100, DOWNSHIFT_MIN_AFTER = 2500, CLOSED_THROTTLE_MS = 150;
// Beim Autostart (Head Unit fährt noch hoch) kann ein Fahrzeugdienst fehlen. Das Kit versucht ein Abo nur einmal – darum
// hier wiederholen, sonst bliebe es still, bis die App neu startet. Abstände in ms, der letzte gilt danach weiter.
const RETRY_MS = [3000, 5000, 10000, 20000, 60000];
// Abo steht, aber es kam noch nie eine Drehzahl: nach so langer Zeit neu abonnieren (danach immer seltener)
const SILENT_MS = [30000, 60000, 120000, 300000];
// Vorhersage: die Drehzahl um so viel voraus schätzen (Steigung der letzten ~250 ms), wie Ton im Puffer steht –
// so wirkt der Sound weniger verzögert. Begrenzt, damit Schaltknicke nicht überschießen.
const PREDICT_S = 0.04, PREDICT_MAX = 250;

function pick(v, member) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v[member] === 'number') return v[member];
  return null;
}
function clamp(x, a, b) { return x < a ? a : (x > b ? b : x); }

/**
 * Fahrerlebnisschalter (FES.statusFESVehicleDynamicSwitchHMI.actualValueModeDrivingExperience) -> Fahrmodus.
 * Zahlen wie im Kit-Projekt (apps/redline/hud.js): 1-3, 15, 16, 23, 28 Sport/Boost; 4-6, 10 Comfort/Adaptiv;
 * 7-9 Eco Pro; 17-22 Hybrid/Elektro (wie Comfort). Texte: SPORT_PLUS -> sportplus.
 */
function driveModeOf(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!isNaN(n)) return (n >= 1 && n <= 3) || n === 15 || n === 16 || n === 23 || n === 28 ? 'sport'
    : (n >= 7 && n <= 9) ? 'eco' : (n >= 4 && n <= 6) || n === 10 || (n >= 17 && n <= 22) ? 'comfort' : null;
  const w = String(raw).toUpperCase();
  return /SPORT.?PLUS|SPORT\+|BOOST/.test(w) ? 'sportplus' : /SPORT/.test(w) ? 'sport' : /ECO/.test(w) ? 'eco'
    : /COMFORT|ADAPTIV|HYBRID|ELECTRIC|TRAFFIC/.test(w) ? 'comfort' : null;
}

class VehicleFeed extends EventEmitter {
  /**
   * @param signals  ctx.signals (Kit)
   * @param log      ctx.log
   * @param getCfg   () => { loadSource, maxTorque, carIdle }
   */
  constructor(signals, log, getCfg) {
    super();
    this.signals = signals;
    this.log = log;
    this.getCfg = getCfg;
    this.v = { rpm: 0, rpmAt: 0, speed: 0, speedAt: 0, torque: 0, torqueAt: 0, pedal: 0, pedalAt: 0 };
    this.rpmHist = [];
    this.load = 0;
    this.watches = [];
    this.logged = {};
    this.mode = null;
  }

  start() {
    if (!this.signals || typeof this.signals.watch !== 'function') {
      this.log.warn('iconix: ctx.signals.watch nicht verfügbar – keine Fahrzeugdaten');
      return;
    }
    this._watch(IF.CDS, {
      statusEngineSpeed2: v => {
        const raw = pick(v, 'actualValueRPMEngineCrankshaft');
        this._first('rpm', v);
        if (raw === null || raw === 65535) return;
        this.v.rpm = raw * 0.25; this.v.rpmAt = Clock.now();
        this._sample();
      }
    });
    this._watch(IF.V2, {
      statusCarSpeed2: v => {
        const raw = pick(v, 'speedVehicleCentreOfGravity');
        this._first('speed', v);
        if (raw === null || raw === 65535) return;
        this.v.speed = raw * 0.015625; this.v.speedAt = Clock.now();
      }
    });
    this._watch(IF.FES, {
      statusFESVehicleDynamicSwitchHMI: v => {
        const raw = v && typeof v === 'object' ? v.actualValueModeDrivingExperience : v;
        this._first('mode', v);
        const m = driveModeOf(raw);
        if (m && m !== this.mode) { this.mode = m; this.emit('mode', m); }
      },
      statusActualValueTorque2: v => {
        const raw = pick(v, 'actualValueTorqueCrankshaft');
        this._first('torque', v);
        if (raw === null || raw >= 4095) return; // 12 Bit, 4095 = kein Wert (car.js)
        this.v.torque = raw * 0.5 - 1023.5; this.v.torqueAt = Clock.now();
      }
    });
    this._watch(IF.GEAR, {
      statusGearboxDrive: v => {
        const raw = v && v.statusActualGearDrive;
        const gear = typeof raw === 'number' ? raw - 2 :
          raw === 'R' ? -1 : raw === 'N_OR_P' ? 0 : /^G(?:10|[1-9])$/.test(raw) ? Number(raw.slice(1)) : NaN;
        if (!Number.isInteger(gear) || gear < -1 || gear > 10) return;
        this.hasActualGear = true;
        this._gear(gear);
      },
      DataPowerTrain2: v => {
        if (this.hasActualGear) return;
        const raw = v && v.statusGearSelectionDrive;
        if (Number.isInteger(raw) && raw >= 1 && raw <= 13) this._gear(raw === 2 ? -1 : Math.max(0, raw - 4));
        else if (/^_[1-9]$/.test(raw)) this._gear(Number(raw.slice(1)));
        else if (raw === 'R') this._gear(-1);
        else if (raw === 'P' || raw === 'N' || raw === 'NP') this._gear(0);
      }
    });
    this.startAt = Clock.now();
    this._watchSilent(0);
    // Pedal position distinguishes a kickdown from a closed-throttle rev match,
    // even when torque remains the preferred source for the engine sound.
    this._watchPedal();
  }

  _watchPedal() {
    if (this.pedalOn) return;
    this.pedalOn = true;
    this.log.info('iconix: Gaspedal wird als Lastquelle abonniert');
    this._watch(IF.PEDAL, {
      AngleAcceleratorPedal: v => {
        const raw = pick(v, 'actualValueAngleAcceleratorPedal');
        this._first('pedal', v);
        if (raw === null) return;
        const pct = raw * 0.025;
        if (pct < -2 || pct > 102) return;
        this.v.pedal = clamp(pct, 0, 100); this.v.pedalAt = Clock.now();
        // Keep short presses even when they fall between two RPM callbacks.
        if (this.v.pedal > 3) this.demandAt = this.v.pedalAt;
      }
    });
  }

  stop() {
    this.stopped = true;
    if (this.silentTimer) clearTimeout(this.silentTimer);
    this.watches.forEach(w => { try { if (w && w.shutdown) w.shutdown(); } catch (e) { /* egal */ } });
    this.watches = [];
  }

  // signals.watch ist async und liefert { iface, available, proxy, error, shutdown }
  _watch(iface, handlers, attempt) {
    const n = attempt || 0;
    const again = () => {
      if (this.stopped) return;
      const t = setTimeout(() => { if (!this.stopped) this._watch(iface, handlers, n + 1); }, RETRY_MS[Math.min(n, RETRY_MS.length - 1)]);
      if (t.unref) t.unref();
    };
    // dauerhaft nicht da (Auto/Vorschau ohne diese Schnittstelle): nicht wiederholen
    const never = e => /no SOME\/IP config|native module not available|^preview$/.test(String(e));
    if (iface === IF.CDS) this.cds = handlers;
    let p;
    try { p = this.signals.watch(iface, '1', handlers, this.log); } catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(w => {
      if (!w) return;
      if (w.error) {
        if (n < 3 || n % 10 === 0) this.log.warn('iconix: ' + iface + ' nicht verfügbar' + (n ? ' (Versuch ' + (n + 1) + ')' : '') + ': ' + w.error);
        try { if (w.shutdown) w.shutdown(); } catch (e) { /* egal */ }   // halb eingerichtetes Abo nicht stehen lassen
        if (!never(w.error)) again();
        return;
      }
      if (this.stopped) { try { if (w.shutdown) w.shutdown(); } catch (e) { /* egal */ } return; }
      this.watches.push(w);
      if (iface === IF.CDS) this.cdsWatch = w;
      this.log.info('iconix: ' + iface + ' abonniert' + (n ? ' (Versuch ' + (n + 1) + ')' : ''));
    }).catch(e => { this.log.warn('iconix: watch ' + iface + ' fehlgeschlagen: ' + (e && e.message)); again(); });
  }

  // Abo der Drehzahl steht, liefert aber nie etwas (Dienst beim Abonnieren noch nicht bereit): neu abonnieren
  _watchSilent(n) {
    this.silentTimer = setTimeout(() => {
      if (this.stopped || this.v.rpmAt) return;
      const old = this.cdsWatch;
      if (old) {
        this.log.warn('iconix: noch keine Drehzahl – abonniere neu (' + (n + 1) + ')');
        this.cdsWatch = null;
        this.watches = this.watches.filter(w => w !== old);
        try { if (old.shutdown) old.shutdown(); } catch (e) { /* egal */ }
        this._watch(IF.CDS, this.cds);
      }
      this._watchSilent(n + 1);
    }, SILENT_MS[Math.min(n, SILENT_MS.length - 1)]);
    if (this.silentTimer.unref) this.silentTimer.unref();
  }

  // die ersten Rohwerte ins Log schreiben (zur Kontrolle der Skalierung)
  _first(name, v) {
    const n = this.logged[name] || 0;
    if (n < 3) {
      this.logged[name] = n + 1;
      try { this.log.info('iconix: raw ' + name + ' = ' + JSON.stringify(v)); } catch (e) { /* egal */ }
    }
  }

  fresh(key) { return Clock.now() - this.v[key + 'At'] < FRESH_MS; }

  /** Tempo jetzt (km/h) – unabhängig von der Drehzahl: beim Segeln (Motor aus) kommen keine Drehzahl-Meldungen. */
  speedAvailable() { return !!this.v.speedAt && Clock.now() - this.v.speedAt < SPEED_FRESH_MS; }
  speed() { return this.speedAvailable() ? this.v.speed : 0; }

  _gear(gear) {
    const previous = this.gear;
    this.gear = gear;
    if (gear <= 0 || !(previous > 0)) this.gearChange = null;
    else if (gear !== previous) {
      const at = Clock.now(), up = gear > previous;
      const recent = this.rpmHist.filter(point => at - point[0] <= SHIFT_LOOKBACK_MS);
      if (!recent.length) { this.gearChange = null; return; }
      const rpmBefore = recent.reduce((rpm, point) => up ? Math.max(rpm, point[1]) : Math.min(rpm, point[1]), recent[0][1]);
      this.gearChange = { at, up, rpmBefore };
    }
  }

  _confirmGearEffect(now, rpm, idle, throttleClosed) {
    const change = this.gearChange;
    const age = now - change.at;
    if (age > SHIFT_WINDOW_MS || (!change.up && !throttleClosed)) {
      this.gearChange = null;
      return;
    }
    // Collect the initial RPM change for an upshift. For a downshift, wait
    // longer to catch throttle demand that arrives just after the gear event.
    if (age < (change.up ? UPSHIFT_SETTLE_MS : CLOSED_THROTTLE_MS)) return;
    const drop = change.rpmBefore - rpm;
    if (change.up) {
      if (change.rpmBefore < idle + 700 || drop < UPSHIFT_MIN_DROP) return;
    } else if (change.rpmBefore < DOWNSHIFT_MIN_BEFORE || rpm < DOWNSHIFT_MIN_AFTER ||
        drop > -DOWNSHIFT_MIN_RISE) return;
    this.gearChange = null;
    this.effectFromGear = true;
    if (change.up) {
      this.shiftRpm = change.rpmBefore;
      this.shiftDrop = drop;
    }
    return change.up ? 'shift' : 'downshift';
  }

  // Use measured RPM and unsmoothed load, before the synthetic downshift blip.
  _effect(now, rpm, load, coast, idle, inferred, throttleClosed) {
    const speed = this.speed(), prev = this.effectAt;
    this.effectAt = now;
    if (!prev || now - prev > 300 || speed < 10 || now - this.v.speedAt > 3000 ||
        rpm < idle + 400) {
      this.gearChange = null;
      this.pull = null;
      return;
    }
    if (this.gearChange) {
      this.pull = null;
      // Suppress RPM-based effects while classifying a real gear change.
      this.effectCooldown = Math.max(this.effectCooldown || 0, this.gearChange.at + 400);
      return this._confirmGearEffect(now, rpm, idle, throttleClosed);
    }
    if (this.gear <= 0 || now < this.effectCooldown) {
      this.pull = null;
      return;
    }
    let p = this.pull;
    if (p && (now - p.at > 500 || speed < p.speed - 3)) this.pull = p = null;
    if (!p) {
      if (load >= 0.16 && !coast && rpm >= idle + 850)
        this.pull = { at:now, start:now, rpm, speed, load };
      return;
    }
    if (load >= 0.16 && !coast && rpm >= p.rpm - 100) {
      p.rpm = rpm; p.at = now; p.speed = speed; p.load = load; p.lift = 0;
      return;
    }
    if (p.at - p.start < 50) return;
    // A torque cut can precede a shift. Wait briefly before committing to a lift.
    if (coast && !p.lift) p.lift = now;
    if (!coast) p.lift = 0;
    const drop = p.rpm - rpm;
    let event;
    if (this.gear === undefined && drop >= Math.max(260, p.rpm * 0.09) && drop < p.rpm * 0.48 &&
        drop >= (now - p.at) * 1.05 && load >= (inferred ? 0.18 : 0.10) && !coast) event = 'shift';
    else if (p.lift && now - p.lift >= 200 && drop >= -30 &&
        drop < Math.max(260, p.rpm * (this.gear > 0 ? 0.24 : 0.13))) event = 'overrun';
    if (event) {
      if (event === 'overrun') this.liftLoad = p.load;
      else {
        // The fallback captures the same before-RPM and drop as a real gear event.
        this.shiftRpm = p.rpm;
        this.shiftDrop = drop;
      }
      this.pull = null;
      this.effectCooldown = now + 400;
    }
    return event;
  }

  _sample() {
    const cfg = this.getCfg();
    const now = Clock.now();
    const rpm = this.v.rpm;
    let load = 0, overrun = false, inferred = false, src = cfg.loadSource;
    if (src === 'auto') src = this.fresh('torque') ? 'torque' : (this.fresh('pedal') ? 'pedal' : 'rpm');
    // Drehzahlanstieg der letzten ~250 ms (U/min pro s) – für alle Lastquellen
    this.rpmHist.push([now, rpm]);
    while (this.rpmHist.length > 2 && now - this.rpmHist[0][0] > 250) this.rpmHist.shift();
    const h0 = this.rpmHist[0];
    const dt = (now - h0[0]) / 1000;
    const slope = dt > 0.05 ? (rpm - h0[1]) / dt : 0;

    if (src === 'torque' && this.fresh('torque')) {
      load = clamp(this.v.torque / (cfg.maxTorque || 400), 0, 1);
      overrun = this.v.torque < -3 && rpm > cfg.carIdle + 300;
    } else if (src === 'pedal' && this.fresh('pedal')) {
      load = this.v.pedal / 100;
      overrun = this.v.pedal < 1 && rpm > cfg.carIdle + 400;
    } else {
      inferred = true;
      // Ersatz: Drehzahlanstieg
      load = clamp(slope / 1500, 0, 1);
      overrun = slope < -300 && rpm > cfg.carIdle + 400;
    }
    const prev = this.rpmHist[this.rpmHist.length - 2];
    // With RPM-only load the 250 ms slope still shows deceleration after a shift.
    // Require a measured rebound before firing. A continued rapid fall is ambiguous.
    const recent = prev && now > prev[0] ? (rpm - prev[1]) * 1000 / (now - prev[0]) : 0;
    const useRecent = inferred && this.pull;
    // Some torque feeds report near-zero instead of negative torque on lift.
    const coasting = useRecent ? recent < -220 :
      overrun || (!inferred && load <= 0.025 && recent <= 100);
    // Use driver demand, before blip compensation and smoothing, to end a lift.
    // Prefer actual pedal demand. Torque is a conservative fallback because
    // an automatic rev match can raise torque without the driver pressing.
    const pedalKnown = this.fresh('pedal');
    const liftResume = pedalKnown ? this.v.pedal > 3 : inferred ? recent > 300 : !overrun && load > 0.08;
    const demandKnown = pedalKnown || !inferred;
    const pedalOpen = pedalKnown ? this.v.pedal > 3 : !inferred && load > 0.06;
    if (pedalOpen) this.demandAt = now;
    const throttleClosed = demandKnown && !pedalOpen &&
      (this.demandAt === undefined || now - this.demandAt >= CLOSED_THROTTLE_MS);
    this.liftLoad = undefined;
    this.shiftRpm = this.shiftDrop = undefined;
    this.effectFromGear = false;
    const effect = this._effect(now, rpm, useRecent ? clamp(recent / 1500, 0, 1) : load,
      coasting, cfg.carIdle, inferred, throttleClosed);
    // Runterschalten: Das Getriebe gibt Zwischengas, die Drehzahl springt hoch, das Moment bleibt aber klein oder
    // negativ (Schub). Ohne Ausgleich klang das wie Schub. Schneller Drehzahlanstieg = Gasstoß -> Last und kein Schub.
    if (slope > 900 && rpm > cfg.carIdle + 200) {
      // laufender Gasstoß: den stärkeren Wert halten; ein abgelaufener zählt nicht mehr (vor dem Verlängern prüfen)
      const prev = this.blipUntil > now ? this.blip || 0 : 0;
      this.blipUntil = now + 250;
      this.blip = Math.max(prev, clamp((slope - 900) / 2500, 0.25, 0.75));
    }
    if (this.blipUntil > now) { load = Math.max(load, this.blip); overrun = false; } else this.blip = 0;
    // leicht glätten, damit Lastsprünge nicht knacken (steigend schneller als fallend)
    this.load += (load - this.load) * (load > this.load ? 0.6 : 0.4);

    // Stop projecting the old trend on a reversal, stall or data gap.
    const ahead = prev && now - prev[0] <= 220 && rpm > 300 && prev[1] > 300 &&
      (rpm - prev[1]) * slope > 0 ? clamp(slope * PREDICT_S, -PREDICT_MAX, PREDICT_MAX) : 0;
    this.emit('sample', {
      rpm: Math.max(0, rpm + ahead),
      measuredRpm: rpm,
      load: this.load,
      speed: this.speed(),
      overrun: overrun, effect: effect, liftLoad: this.liftLoad,
      liftResume: liftResume, effectFromGear: this.effectFromGear,
      shiftRpm: this.shiftRpm, shiftDrop: this.shiftDrop,
      src: src, gear: this.gear,
      at: now
    });
  }
}

module.exports = VehicleFeed;
module.exports.IF = IF;
module.exports.RETRY_MS = RETRY_MS;
module.exports.SILENT_MS = SILENT_MS;
module.exports.driveModeOf = driveModeOf;
