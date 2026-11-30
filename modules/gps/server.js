// GPS module - ported from DreadMap's GPS. Two sources, one selected as active:
//   - usb:     NMEA-0183 from a USB GPS (serial, 9600 baud). The port is found
//              by USB vendor ID (u-blox 0x1546) unless one is picked by hand
//              ("Find device..."), since COM numbers change between replugs.
//   - network: a TTGO GPS board (TTGOgpsBase) that broadcasts its fix as one
//              UDP JSON packet a second on port 8267.
// Both sources run all the time while the module is running, so switching is
// instant. Only active while the module is running in the Module Manager
// (checks its own state every 3 s): stopped = serial port closed, UDP closed.
//
// Other modules read the position through GET /status (live) and
// GET /last-known (last good fix, kept on disk across restarts).
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { SerialPort, ReadlineParser } = require('serialport');
const activitylog = require('../../activitylog');
const moduleslog = require('../../moduleslog');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const LAST_FIX_PATH = path.join(DATA_DIR, 'last-fix.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const GPS_VENDOR_ID = '1546'; // u-blox AG
const BAUD_RATE = 9600;
const RECONNECT_MS = 5000;
const USB_STALE_MS = 10000;   // no sentence this long -> not connected
const NETWORK_PORT = 8267;
const NETWORK_STALE_MS = 3000; // board sends ~1/s
const LAST_FIX_SAVE_MS = 30000;

// ---------------- settings ----------------
// holdSec: when the selected source loses its fix (or stops sending), keep
// reporting its last good fix for this long, marked held:true, so modules
// reading /status (APRS) ride through dropouts. 0 = off, -1 = until a new fix.
const DEFAULTS = { source: 'usb', manualPort: null, showLocation: true, showLastKnown: false, holdSec: 120 };
const HOLD_CHOICES = [0, 30, 60, 120, 300, 900, -1];
function loadJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

// ---------------- last known fix ----------------
let lastKnownFix = loadJson(LAST_FIX_PATH, null); // {lat, lon, altitude, satellites, source, timestamp}
let lastFixSavedAt = 0;
function saveLastFix() { if (lastKnownFix) { try { fs.writeFileSync(LAST_FIX_PATH, JSON.stringify(lastKnownFix)); } catch (_) {} } }
// Last good fix per source, for "hold last fix" - seeded from the saved
// last-known fix so holding also works right after a restart.
const lastGood = { usb: null, network: null };
if (lastKnownFix && typeof lastKnownFix.lat === 'number') lastGood[lastKnownFix.source === 'usb' ? 'usb' : 'network'] = lastKnownFix;
function recordFix(fix, source) {
  lastKnownFix = { lat: fix.lat, lon: fix.lon, altitude: fix.altitude, satellites: fix.satellites, source, timestamp: Date.now() };
  lastGood[source === 'usb' ? 'usb' : 'network'] = lastKnownFix;
  if (Date.now() - lastFixSavedAt < LAST_FIX_SAVE_MS) return;
  lastFixSavedAt = Date.now();
  saveLastFix();
}

// ---------------- USB (NMEA over serial) ----------------
let running = false;
let usbPort = null, usbPath = null, usbTimer = null, usbError = '';
let usbLastSentenceAt = 0;
let usbFix = { hasFix: false, lat: null, lon: null, altitude: null, satellites: null };
let usbLoggedFix = null; // log lock/lost transitions only, not every sentence

function nmeaToDecimal(raw, dir) {
  if (!raw) return null;
  const degLen = raw.indexOf('.') - 2;
  if (degLen < 1) return null;
  const dec = parseFloat(raw.slice(0, degLen)) + parseFloat(raw.slice(degLen)) / 60;
  return (dir === 'S' || dir === 'W') ? -dec : dec;
}
// NMEA checksum: XOR of everything between '$' and '*'. Lines without one are
// accepted (some receivers omit it); lines with a wrong one are dropped.
function checksumOk(line) {
  const star = line.lastIndexOf('*');
  if (star < 0) return true;
  let x = 0;
  for (let i = 1; i < star; i++) x ^= line.charCodeAt(i);
  return x === parseInt(line.slice(star + 1, star + 3), 16);
}

function parseLine(raw) {
  const line = String(raw).trim();
  if (line[0] !== '$' || !checksumOk(line)) return;
  const f = line.replace(/\*[0-9A-Fa-f]{2}$/, '').split(',');
  const type = f[0].slice(3); // talker-independent: GP, GN, GL, GA, BD...
  if (type === 'GGA') {
    usbLastSentenceAt = Date.now();
    const quality = parseInt(f[6], 10);
    usbFix.hasFix = quality > 0;
    usbFix.satellites = parseInt(f[7], 10) || 0;
    if (usbFix.hasFix) {
      usbFix.lat = nmeaToDecimal(f[2], f[3]);
      usbFix.lon = nmeaToDecimal(f[4], f[5]);
      usbFix.altitude = Number.isFinite(parseFloat(f[9])) ? parseFloat(f[9]) : null;
      if (usbFix.lat !== null && usbFix.lon !== null) recordFix(usbFix, 'usb');
    }
    if (usbFix.hasFix !== usbLoggedFix) {
      usbLoggedFix = usbFix.hasFix;
      activitylog.log('gps', usbFix.hasFix ? 'gps-locked' : 'gps-lost',
        (usbFix.hasFix ? `Lock acquired (${usbFix.satellites} sats)` : 'Lock lost') + ' (USB GPS)');
    }
  } else if (type === 'RMC') {
    usbLastSentenceAt = Date.now();
    // GPS time (for clock sync, e.g. JS8): hhmmss.ss in field 1, ddmmyy in field 9, status A = valid
    const tm = /^(\d{2})(\d{2})(\d{2})(\.\d+)?$/.exec(f[1] || ''), dm = /^(\d{2})(\d{2})(\d{2})$/.exec(f[9] || '');
    if (f[2] === 'A' && tm && dm) {
      const ms = Date.UTC(2000 + +dm[3], +dm[2] - 1, +dm[1], +tm[1], +tm[2], +tm[3], Math.round(parseFloat(tm[4] || '0') * 1000));
      gpsTime.usb = { utcMs: ms, receivedAt: usbLastSentenceAt };
    }
  }
}

// GPS time as last received from each source: { utcMs, receivedAt } (receivedAt = PC clock).
// NMEA sentences arrive a little after the second they describe, so this is good to a few
// hundred ms - fine for setting the clock for JS8 (needs ~1 s), not for precision timing.
const gpsTime = { usb: null, network: null };
function parseNetTime(v, receivedAt) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const s = String(v).trim();
  const hms = /^(\d{1,2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(s);
  if (hms) { // time of day only: take the UTC date that puts it nearest to now
    const d = new Date(receivedAt);
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), +hms[1], +hms[2], +hms[3], Math.round(parseFloat(hms[4] || '0') * 1000));
    if (t - receivedAt > 43200000) t -= 86400000; else if (receivedAt - t > 43200000) t += 86400000;
    return t;
  }
  const p = Date.parse(s.endsWith('Z') || /[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
  return Number.isFinite(p) ? p : null;
}

function scheduleUsb() {
  clearTimeout(usbTimer);
  if (running) usbTimer = setTimeout(connectUsb, RECONNECT_MS);
}
async function connectUsb() {
  if (!running || usbPort) return;
  try {
    let target = settings.manualPort;
    if (!target) {
      const ports = await SerialPort.list();
      const match = ports.find((p) => (p.vendorId || '').toLowerCase() === GPS_VENDOR_ID);
      if (!match) { usbError = 'no USB GPS found'; scheduleUsb(); return; }
      target = match.path;
    }
    if (!running || usbPort) return;
    const port = new SerialPort({ path: target, baudRate: BAUD_RATE, autoOpen: false });
    port.open((err) => {
      if (err) { usbError = `${target}: ${err.message}`; scheduleUsb(); return; }
      usbPort = port; usbPath = target; usbError = '';
      port.pipe(new ReadlineParser({ delimiter: '\n' })).on('data', parseLine);
      moduleslog.log('gps', 'config', `USB GPS opened on ${target}${settings.manualPort ? ' (picked by hand)' : ' (auto-detected)'}`);
    });
    port.on('error', () => {});
    port.on('close', () => {
      if (usbLoggedFix) activitylog.log('gps', 'gps-lost', 'GPS disconnected (USB GPS)');
      usbLoggedFix = null;
      if (usbPort === port) { usbPort = null; usbPath = null; }
      usbFix = { hasFix: false, lat: null, lon: null, altitude: null, satellites: null };
      scheduleUsb();
    });
  } catch (e) {
    usbError = e.message;
    scheduleUsb();
  }
}
function stopUsb() {
  clearTimeout(usbTimer); usbTimer = null;
  if (usbPort) { const p = usbPort; usbPort = null; usbPath = null; try { p.close(); } catch (_) {} }
  usbFix = { hasFix: false, lat: null, lon: null, altitude: null, satellites: null };
  usbLoggedFix = null;
}

// ---------------- network (TTGO GPS board, UDP broadcast) ----------------
let netSocket = null, netError = '';
let netLastSeenAt = 0;
let netFix = { hasFix: false, lat: null, lon: null, altitude: null, satellites: null, name: null, speedMph: null, batteryPercent: null, timeUtc: null };
let netLoggedFix = null;

function startNetwork() {
  if (netSocket) return;
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (e) => { netError = `UDP ${NETWORK_PORT}: ${e.message}`; try { sock.close(); } catch (_) {} if (netSocket === sock) netSocket = null; });
  sock.on('message', (msg) => {
    let d;
    try { d = JSON.parse(msg.toString('utf8')); } catch (_) { return; }
    netLastSeenAt = Date.now();
    netFix = {
      hasFix: !!d.fix,
      lat: d.fix ? d.lat : null,
      lon: d.fix ? d.lon : null,
      altitude: typeof d.alt === 'number' ? d.alt : null,
      satellites: typeof d.sats_used === 'number' ? d.sats_used : null,
      name: d.name || null,
      speedMph: typeof d.speed_mph === 'number' ? d.speed_mph : null,
      batteryPercent: typeof d.battery_percent === 'number' ? d.battery_percent : null,
      timeUtc: d.time_utc || null
    };
    const nt = parseNetTime(d.time_utc, netLastSeenAt);
    if (nt !== null) gpsTime.network = { utcMs: nt, receivedAt: netLastSeenAt };
    if (netFix.hasFix && typeof netFix.lat === 'number' && typeof netFix.lon === 'number') recordFix(netFix, netFix.name || 'network');
    if (netFix.hasFix !== netLoggedFix) {
      netLoggedFix = netFix.hasFix;
      activitylog.log('gps', netFix.hasFix ? 'gps-locked' : 'gps-lost',
        (netFix.hasFix ? `Lock acquired (${netFix.satellites} sats)` : 'Lock lost') + ` (${netFix.name || 'network GPS'})`);
    }
  });
  sock.bind(NETWORK_PORT, () => { netError = ''; });
  netSocket = sock;
}
function stopNetwork() {
  if (netSocket) { try { netSocket.close(); } catch (_) {} netSocket = null; }
  netLoggedFix = null;
}

// ---------------- running state ----------------
async function checkRunning() {
  try {
    const r = await fetch(`${OWN}/api/modules`);
    const mods = await r.json();
    const me = mods.find((x) => x.id === 'gps');
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (running) { connectUsb(); startNetwork(); }
    else { stopUsb(); stopNetwork(); saveLastFix(); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// ---------------- status ----------------
function usbStatus() {
  const active = usbPort !== null && (Date.now() - usbLastSentenceAt < USB_STALE_MS);
  return {
    available: active, active, hasFix: active && usbFix.hasFix,
    lat: usbFix.lat, lon: usbFix.lon, altitude: usbFix.altitude, satellites: usbFix.satellites,
    port: usbPath, portOpen: usbPort !== null, error: usbError
  };
}
function networkStatus() {
  const active = Date.now() - netLastSeenAt < NETWORK_STALE_MS;
  return Object.assign({}, netFix, { available: active, active, hasFix: active && netFix.hasFix, listening: !!netSocket, error: netError });
}

// ---------------- routes ----------------
// The selected source's fix - or, when it has none right now and hold is on,
// its last good fix within the hold time, marked held / heldAgeSec.
function selectedFix() {
  const live = settings.source === 'network' ? networkStatus() : usbStatus();
  if (live.hasFix) return Object.assign({}, live, { held: false });
  const g = lastGood[settings.source];
  const hold = settings.holdSec;
  if (running && hold !== 0 && g) {
    const age = Date.now() - g.timestamp;
    if (hold === -1 || age <= hold * 1000) {
      return Object.assign({}, live, {
        active: true, hasFix: true, held: true, heldAgeSec: Math.round(age / 1000),
        lat: g.lat, lon: g.lon, altitude: g.altitude, satellites: g.satellites, liveActive: live.active
      });
    }
  }
  return Object.assign({}, live, { held: false });
}

router.get('/status', (req, res) => {
  const usb = usbStatus();
  const network = networkStatus();
  res.json(Object.assign({ running, source: settings.source, manualPort: settings.manualPort, holdSec: settings.holdSec, usb, network }, selectedFix(), { source: settings.source }));
});

router.get('/last-known', (req, res) => res.json(lastKnownFix || {}));

// GPS time from the selected source: offsetMs = GPS UTC minus the PC clock
// (positive = PC clock is behind). Only from a sentence received in the last 10 s.
// The GPS times are whole seconds (TTGO) or the start of the second (NMEA), and
// arrive some time after that second began, so each reading says the PC clock
// offset is between (gps - received) and that + 1000 ms. Intersecting the windows
// of the last 30 readings narrows it down; the middle of what's left is used.
const timeObs = { usb: [], network: [] };
function noteTime(source) {
  const t = gpsTime[source];
  if (!t) return;
  const arr = timeObs[source];
  if (arr.length && arr[arr.length - 1].receivedAt === t.receivedAt) return;
  arr.push({ lo: t.utcMs - t.receivedAt, receivedAt: t.receivedAt });
  while (arr.length > 30) arr.shift();
}
setInterval(() => { noteTime('usb'); noteTime('network'); }, 250);
router.get('/time', (req, res) => {
  const t = gpsTime[settings.source];
  if (!running || !t || Date.now() - t.receivedAt > 10000) return res.json({ available: false, source: settings.source });
  noteTime(settings.source);
  const arr = timeObs[settings.source].filter((o) => Date.now() - o.receivedAt < 120000);
  let lo = -Infinity, hi = Infinity;
  for (const o of arr) { lo = Math.max(lo, o.lo); hi = Math.min(hi, o.lo + 1000); }
  const offsetMs = hi >= lo ? Math.round((lo + hi) / 2) : Math.round(lo);
  res.json({ available: true, source: settings.source, utcMs: t.utcMs, receivedAt: t.receivedAt, offsetMs, windowMs: hi >= lo ? Math.round(hi - lo) : null, readings: arr.length });
});

router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  if (b.showLocation !== undefined) settings.showLocation = !!b.showLocation;
  if (b.showLastKnown !== undefined) settings.showLastKnown = !!b.showLastKnown;
  if (b.holdSec !== undefined) {
    const h = parseInt(b.holdSec, 10);
    if (!HOLD_CHOICES.includes(h)) return res.status(400).json({ error: 'holdSec must be one of ' + HOLD_CHOICES.join(', ') });
    if (h !== settings.holdSec) moduleslog.log('gps', 'config', `Hold last fix: ${h === 0 ? 'off' : h === -1 ? 'until a new fix' : h + ' s'}`);
    settings.holdSec = h;
  }
  saveSettings();
  res.json(settings);
});

// Every serial port plugged in, not just u-blox ones - backs "Find device..."
// for when auto-detect misses the real GPS.
router.get('/ports', async (req, res) => {
  try {
    const ports = await SerialPort.list();
    res.json(ports.map((p) => ({
      path: p.path, manufacturer: p.manufacturer || null, vendorId: p.vendorId || null, productId: p.productId || null,
      looksLikeGps: (p.vendorId || '').toLowerCase() === GPS_VENDOR_ID,
      inUseByGps: p.path === usbPath
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pin the USB source to one port, or port:null to go back to auto-detect.
router.post('/port', (req, res) => {
  const port = (req.body || {}).port;
  settings.manualPort = typeof port === 'string' && port ? port : null;
  saveSettings();
  moduleslog.log('gps', 'config', settings.manualPort ? `USB port set by hand to ${settings.manualPort}` : 'USB port back to auto-detect');
  stopUsb();
  connectUsb();
  res.json({ ok: true, manualPort: settings.manualPort });
});

router.post('/source', (req, res) => {
  const source = (req.body || {}).source;
  if (source !== 'usb' && source !== 'network') return res.status(400).json({ error: 'source must be "usb" or "network"' });
  settings.source = source;
  saveSettings();
  moduleslog.log('gps', 'config', `GPS source changed to ${source === 'usb' ? 'USB GPS' : 'TTGO GPS (network)'}`);
  const st = source === 'network' ? networkStatus() : usbStatus();
  activitylog.log('gps', st.hasFix ? 'gps-locked' : 'gps-lost',
    (st.hasFix ? `Lock already present (${st.satellites} sats)` : 'No lock') + ` on newly selected source (${source})`);
  res.json({ ok: true, source });
});

module.exports = router;
