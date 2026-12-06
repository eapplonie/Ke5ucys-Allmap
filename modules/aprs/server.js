// APRS module - our own 1200 baud AFSK modem (lib/afsk-demod.js,
// lib/afsk-mod.js), no Dire Wolf or other external TNC.
//
//   receive:  sound card (bin/aprsaudio.exe capture) -> demodulator -> AX.25
//             -> APRS parser -> stations / packet monitor / messages / log
//   online:   APRS-IS (lib/aprsis.js) - off while Ke5ucy's Allmap is in offline mode
//   transmit: AX.25 UI frame -> AFSK audio -> PTT on through Radio Control's
//             HTTP API -> play on the chosen sound card -> PTT off.
//             Nothing is ever sent unless "Transmit enabled" is on.
//
// The module only does anything while it is running in the Module Manager
// (it checks its own state every few seconds); stopped = no audio, no
// APRS-IS, no beacons, no transmit.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const ax25 = require('./lib/ax25');
const aprs = require('./lib/aprs-parse');
const { Demodulator } = require('./lib/afsk-demod');
const { modulate } = require('./lib/afsk-mod');
const audio = require('./lib/audio');
const { AprsIs } = require('./lib/aprsis');
const { isOffline } = require('../../offlinecheck');
const moduleslog = require('../../moduleslog');
const activitylog = require('../../activitylog');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const MESSAGES_PATH = path.join(DATA_DIR, 'messages.json');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const RATE = 48000;
const TOCALL = 'APZALM'; // APZxxx = experimental software, per the APRS tocall registry
const SOFTWARE = 'Ke5ucys-Allmap-APRS';
const VERSION = '0.1';

// ---------------- settings ----------------
const DEFAULTS = {
  callsign: '', ssid: 0, symbol: '/-', path: 'WIDE1-1,WIDE2-1',
  position: { lat: null, lon: null }, positionSource: 'manual', // manual (typed / map center) | gps (GPS module)
  audioIn: '', audioOut: '', rxEnabled: false,
  audioInVolume: null, // Windows recording level (0-100) for audioIn, put back whenever receive starts; null = leave Windows' level alone
  pttRadioId: '', frequencyMhz: 144.39, txEnabled: false, txDelayMs: 300, txLevel: 50,
  beacon: { enabled: false, intervalMin: 30, comment: '', via: 'rf' },
  messaging: { autoAck: true, via: 'rf' },
  aprsIs: { enabled: false, server: 'rotate.aprs2.net', port: 14580, rangeKm: 100 },
  display: { show: true, labels: true, iconStyle: 'aprs', monoColor: '#44e07a', staleMin: 60, tracks: true, showRf: true, showIs: true, packetView: 'decoded', routes: true, rfRing: false, rfRingColor: '#6effb0', heardMeRing: false, heardMeRingColor: '#ff9a3c', windArrows: false, weatherOnly: false, tempLabels: false }, // packetView: decoded | raw; routes: draw a clicked station's packet path; rfRing: ring around stations heard on the radio
  logging: true,
  ui: {} // panel section open/closed state
};
function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(over || {})) {
    const v = over[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] !== null ? merge(base[k], v) : v;
  }
  return out;
}
function loadJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } }
let settings = merge(DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

function myCall() {
  const c = String(settings.callsign || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{3,6}$/.test(c)) return '';
  const ssid = parseInt(settings.ssid, 10) || 0;
  return ssid ? `${c}-${ssid}` : c;
}

// ---------------- runtime state ----------------
const stations = new Map(); // id -> station
const packets = []; let pktSeq = 0;
const msgStore = loadJson(MESSAGES_PATH, { nextId: 1, list: [] });
function saveMessages() { fs.writeFileSync(MESSAGES_PATH, JSON.stringify(msgStore, null, 2)); }

let running = false;
let rx = null, rxDevice = '', rxError = '', demod = null, rxFrames = 0;
let tx = { busy: false, last: null, error: '' };
let is = null, isKey = '', isStatus = { connected: false, verified: false, server: '', error: '' };
let beaconTimer = null, beaconKey = '', lastBeacon = null;

// ---------------- helpers ----------------
async function getJson(url, opts) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
async function radioControlPrefix() {
  const mods = await getJson(`${OWN}/api/modules`);
  const m = mods.find((x) => x.id === 'radioControl');
  if (!m || !m.running) throw new Error('Radio Control is not running');
  return m.routePrefix || '/api/modules/radioControl';
}

function logCsv(source, text) {
  if (!settings.logging) return;
  const d = new Date();
  const file = path.join(LOG_DIR, `aprs-${d.toISOString().slice(0, 10)}.csv`);
  const line = `${d.toISOString()},${source},"${String(text).replace(/"/g, '""').replace(/[\r\n]+/g, ' ')}"\n`;
  fs.appendFile(file, (fs.existsSync(file) ? '' : 'time,source,packet\n') + line, () => {});
}

// Plain-language one-liner for the packet monitor's "Decoded" view, e.g.
// "K0RAP-9: position 39.7941, -104.7777 · Car · 25 mph heading 270° · 5384 ft · 147.210MHz C100 +060"
const SYMBOL_NAMES = loadJson(path.join(__dirname, 'public', 'symbols.json'), {});
function summarize(p) {
  if (!p) return null;
  const who = p.objectName ? `${p.objectName} (${p.type} by ${p.src})` : p.src;
  const parts = [];
  const sym = p.symTable && p.symCode ? SYMBOL_NAMES[(p.symTable === '/' ? '/' : '\\') + p.symCode] : null;
  const w = p.weather;
  switch (p.type) {
    case 'position': case 'object': case 'item': case 'weather':
      if (p.lat !== undefined && p.lon !== undefined) parts.push(`${p.type === 'weather' ? 'weather at' : 'position'} ${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}`);
      else if (p.type === 'weather') parts.push('weather');
      if (sym && p.type !== 'weather') parts.push(sym);
      if ((p.type === 'object' || p.type === 'item') && p.alive === false) parts.push('removed');
      if (p.speedKnots) parts.push(`${Math.round(p.speedKnots * 1.15078)} mph` + (p.course !== undefined ? ` heading ${p.course}°` : ''));
      else if (p.course !== undefined) parts.push(`heading ${p.course}°`);
      if (p.altitudeFt !== undefined) parts.push(`${p.altitudeFt} ft`);
      if (w) {
        if (w.tempF !== undefined) parts.push(`${w.tempF}°F`);
        if (w.windMph !== undefined) parts.push(`wind ${w.windDir !== undefined ? w.windDir + '° ' : ''}${w.windMph} mph` + (w.gustMph !== undefined ? ` gust ${w.gustMph}` : ''));
        if (w.humidity !== undefined) parts.push(`${w.humidity}% humidity`);
        if (w.pressureMb !== undefined) parts.push(`${w.pressureMb} mb`);
        if (w.rain24hIn) parts.push(`rain 24h ${w.rain24hIn}"`);
      }
      if (p.phg) parts.push(`${p.phg.powerW} W, ${p.phg.heightFt} ft, ${p.phg.gainDb} dBi`);
      if (p.micE && p.micE.message && p.micE.message !== 'Off Duty') parts.push(p.micE.message);
      if (p.comment) parts.push(p.comment);
      if (p.device) parts.push(p.device);
      break;
    case 'message': {
      const m = p.message || {};
      if (m.ack) parts.push(`ack #${m.ack} to ${m.to}`);
      else if (m.rej) parts.push(`rejected #${m.rej} to ${m.to}`);
      else if (m.bulletin) parts.push(`bulletin ${m.to}: ${m.text}`);
      else parts.push(`message to ${m.to}: ${m.text}` + (m.id ? ` (#${m.id})` : ''));
      break;
    }
    case 'telemetry-def': parts.push(`telemetry labels for ${(p.message || {}).to}: ${(p.message || {}).text}`); break;
    case 'telemetry': parts.push(`telemetry ${p.telemetry}`); break;
    case 'status': parts.push(`status: ${p.status}`); break;
    case 'capabilities': parts.push('station capabilities'); break;
    case 'query': parts.push('query'); break;
    default: parts.push(p.type ? `${p.type} packet` : 'packet (not decoded)');
  }
  return `${who}: ${parts.join(' · ')}`;
}

function pushPacket(source, text, p) {
  let summary = null;
  try { summary = summarize(p || aprs.parseTnc2(text)); } catch (_) { /* raw only */ }
  const entry = { seq: ++pktSeq, t: Date.now(), source, text, summary, type: p ? p.type : 'tx', from: p ? (p.objectName || p.src) : myCall() };
  packets.push(entry);
  if (packets.length > 500) packets.splice(0, packets.length - 500);
  logCsv(source, text);
}

// ---------------- packet route ----------------
// How a packet got to us, worked out from its path: a list of hops after the
// sender, each { call, leg } where leg is how it got to that hop ('rf' or 'is').
// call null = a digipeater repeated it without putting its callsign in the path.
// The last hop is { call: null, me: true }.
const CALL_RE = /^[A-Z0-9]{1,3}\d[A-Z]{1,4}(-\d{1,2})?$/;
const Q_RE = /^qA[A-Za-z]$/;
function rfHops(path) {
  // TNC2 marks the last digipeater that repeated it with "*"; every entry before it was used too.
  const list = (path || []).map((x) => String(x));
  let last = -1;
  list.forEach((x, i) => { if (x.endsWith('*')) last = i; });
  const hops = [];
  for (let i = 0; i <= last; i++) {
    const c = list[i].replace(/\*$/, '').toUpperCase();
    if (CALL_RE.test(c)) hops.push({ call: c, leg: 'rf' });
    else if (!(i > 0 && CALL_RE.test(list[i - 1].replace(/\*$/, '').toUpperCase()))) hops.push({ call: null, leg: 'rf' });
  }
  return hops;
}
function packetRoute(p, source) {
  if (source === 'rf') {
    if (p.thirdParty) {
      // Came from the internet and was put on the air by an IGate.
      const hops = [{ call: String(p.thirdParty.via).toUpperCase(), leg: 'is', igate: true }];
      return hops.concat(rfHops(p.thirdParty.path), [{ call: null, me: true, leg: 'rf' }]);
    }
    return rfHops(p.path).concat([{ call: null, me: true, leg: 'rf' }]);
  }
  const path = (p.path || []).map((x) => String(x));
  const qi = path.findIndex((x) => Q_RE.test(x));
  const before = qi >= 0 ? path.slice(0, qi) : path;
  const q = qi >= 0 ? path[qi] : '';
  const gate = qi >= 0 && path[qi + 1] ? path[qi + 1].replace(/\*$/, '').toUpperCase() : null;
  if (/^qA[RrOo]$/.test(q) && gate) {
    // Heard on the air by an IGate, which put it on the internet.
    return rfHops(before).concat([{ call: gate, leg: 'rf', igate: true }, { call: null, me: true, leg: 'is' }]);
  }
  return [{ call: null, me: true, leg: 'is' }]; // sent straight to the internet
}

// ---------------- stations ----------------
function updateStation(p, source) {
  const isObj = p.type === 'object' || p.type === 'item';
  const id = isObj ? `obj:${p.objectName}` : p.src;
  let s = stations.get(id);
  if (!s && p.lat === undefined) return; // no position yet - nothing to put on the map
  const now = Date.now();
  if (!s) {
    s = { id, label: isObj ? p.objectName : p.src, first: now, packets: 0, track: [], isObject: isObj };
    if (!isObj && heardMe.has(String(id).toUpperCase())) s.heardMe = heardMe.get(String(id).toUpperCase());
    stations.set(id, s);
  }
  if (p.lat !== undefined) {
    const last = s.track[s.track.length - 1];
    if (!last || Math.abs(last[0] - p.lon) > 0.0001 || Math.abs(last[1] - p.lat) > 0.0001) {
      s.track.push([p.lon, p.lat, now]);
      if (s.track.length > 200) s.track.shift();
    }
    s.lat = p.lat; s.lon = p.lon;
  }
  if (p.symTable && p.symCode) { s.symTable = p.symTable; s.symCode = p.symCode; }
  for (const k of ['course', 'speedKnots', 'altitudeFt', 'phg', 'weather', 'micE', 'device']) if (p[k] !== undefined) s[k] = p[k];
  if (p.comment !== undefined) s.comment = p.comment;
  if (p.type === 'status') s.status = p.status;
  if (isObj) { s.owner = p.src; s.killed = !p.alive; }
  s.path = p.path; s.lastHeard = now; s.updated = now; s.packets++;
  const route = packetRoute(p, source);
  if (source === 'rf') s.rfRoute = route; else s.isRoute = route;
  if (source === 'rf') s.lastRf = now; else s.lastIs = now;
  s.source = s.lastRf && now - s.lastRf < 30 * 60000 ? 'rf' : 'is';
  if (p.thirdParty) s.thirdParty = true;
}
setInterval(() => {
  const cutoff = Date.now() - 24 * 3600000;
  for (const [id, s] of stations) if (s.lastHeard < cutoff) stations.delete(id);
}, 60000);

// ---------------- who heard me ----------------
// Stations that handled something I sent: digipeaters that repeated me (my
// packet heard back on the radio, or in an APRS-IS copy's path), IGates that
// put me on the internet (qAR/qAO + their call), and stations that acked my
// messages. call -> { digi: t, igate: t, ack: t } (last time for each).
const heardMe = new Map();
function markHeardMe(call, how) {
  const c = String(call || '').toUpperCase();
  if (!c || c === myCall()) return;
  const now = Date.now();
  const h = heardMe.get(c) || {};
  h[how] = now;
  heardMe.set(c, h);
  const s = stations.get(c);
  if (s) { s.heardMe = h; s.updated = now; }
}
function noteHeardMe(p, source) {
  const me = myCall();
  if (!me || p.thirdParty || String(p.src).toUpperCase() !== me) return;
  for (const h of packetRoute(p, source)) if (h.call && !h.me) markHeardMe(h.call, h.igate ? 'igate' : 'digi');
}
setInterval(() => {
  const cutoff = Date.now() - 24 * 3600000;
  for (const [c, h] of heardMe) if (Math.max(...Object.values(h)) < cutoff) heardMe.delete(c);
}, 60000);

// ---------------- messages ----------------
function addMessage(m) {
  msgStore.list.push(m);
  if (msgStore.list.length > 300) msgStore.list.splice(0, msgStore.list.length - 300);
  saveMessages();
}
function handleMessage(p, source) {
  if (p.type !== 'message' || !p.message) return;
  const me = myCall();
  if (!me) return;
  const m = p.message;
  const to = m.to.toUpperCase();
  if (to !== me && !(to === me.split('-')[0] && !me.includes('-'))) return;
  if (m.ack || m.rej) {
    const o = msgStore.list.find((x) => x.dir === 'out' && x.msgId === (m.ack || m.rej) && x.to.toUpperCase() === p.src.toUpperCase());
    if (o && o.status !== 'acked') { o.status = m.ack ? 'acked' : 'rejected'; saveMessages(); }
    if (o) markHeardMe(p.src, 'ack');
    return;
  }
  if (m.replyAck) {
    const o = msgStore.list.find((x) => x.dir === 'out' && x.msgId === m.replyAck && x.to.toUpperCase() === p.src.toUpperCase());
    if (o) { o.status = 'acked'; markHeardMe(p.src, 'ack'); }
  }
  const dup = msgStore.list.find((x) => x.dir === 'in' && x.from === p.src && x.text === m.text && (m.id ? x.msgId === m.id : true) && Date.now() - x.t < 30 * 60000);
  if (!dup) {
    addMessage({ dir: 'in', from: p.src, to: me, text: m.text, msgId: m.id || null, t: Date.now(), via: source, read: false });
    activitylog.log('aprs', 'rx', `Message from ${p.src}: ${m.text}`);
  }
  if (m.id && settings.messaging.autoAck) {
    sendInfo(`:${p.src.padEnd(9, ' ')}:ack${m.id}`, source === 'rf' ? 'rf' : 'is').catch(() => {});
  }
}

// ---------------- receive ----------------
function onRf(frameBytes) {
  const u = ax25.decodeUi(frameBytes);
  if (!u) return;
  rxFrames++;
  const text = ax25.toTnc2(u);
  const p = aprs.parseTnc2(text);
  pushPacket('rf', text, p);
  if (p) { updateStation(p, 'rf'); handleMessage(p, 'rf'); noteHeardMe(p, 'rf'); }
}
// Raw input measurement, once a second: what the sound card actually hands
// us - peak and RMS (% of full scale) and the share of samples that are
// exactly 0. Exact zeros = the audio stream itself is dead (driver/USB/
// Windows); very low but non-zero = the stream works but little sound is
// reaching the input.
let rawAcc = null, rawStats = null;
// Live input level for the Receive bar, per 0.1 s of audio as it arrives (no hold):
// level = loudness (RMS) and peak = highest point, both % of full scale.
const LIVE_N = Math.round(RATE * 0.1);
let live = { n: 0, peak: 0, sumSq: 0 }, liveLevel = { level: 0, peak: 0, at: 0 };
function measureRaw(buf) {
  const a = rawAcc; if (!a) return;
  const s = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
  for (let i = 0; i < s.length; i++) {
    const v = s[i];
    if (v === 0) a.zeros++;
    const av = v < 0 ? -v : v;
    if (av > a.peak) a.peak = av;
    a.sumSq += v * v;
    if (av > live.peak) live.peak = av;
    live.sumSq += v * v;
    if (++live.n === LIVE_N) {
      liveLevel = { level: Math.round(Math.sqrt(live.sumSq / LIVE_N) / 327.68), peak: Math.round(live.peak / 327.68), at: Date.now() };
      live = { n: 0, peak: 0, sumSq: 0 };
    }
  }
  a.n += s.length;
  if (a.n >= RATE) {
    rawStats = {
      at: Date.now(), samples: a.n,
      peakPct: +(a.peak / 327.68).toFixed(2),
      rmsPct: +(Math.sqrt(a.sumSq / a.n) / 327.68).toFixed(3),
      zeroPct: +(a.zeros / a.n * 100).toFixed(1)
    };
    rawAcc = { n: 0, zeros: 0, peak: 0, sumSq: 0, started: Date.now() };
  }
}
// Windows numbers a USB sound card's name by the USB port it is on ("Microphone (4- USB PnP
// Sound De"); plugged back in elsewhere the same card comes back as "3- ...". When the saved
// name is gone and exactly one card has the same name apart from that number, it is that card:
// the saved name follows it.
const unnumbered = (n) => String(n || '').replace(/\(\d+- /, '(');
async function findDevice(dir, name) {
  if (!name) return name;
  let list; try { list = await audio.listDevices(); } catch (_) { return name; }
  const names = (list[dir] || []).map((d) => d.name);
  if (names.includes(name)) return name;
  const same = names.filter((n) => unnumbered(n) === unnumbered(name));
  return same.length === 1 ? same[0] : name;
}
async function followRenamedCards() {
  const inN = await findDevice('in', settings.audioIn), outN = await findDevice('out', settings.audioOut);
  if (inN === settings.audioIn && outN === settings.audioOut) return;
  moduleslog.log('aprs', 'config', `Windows renamed the sound card - now "${inN}" / "${outN}"`);
  settings.audioIn = inN; settings.audioOut = outN; saveSettings();
}
let rxStarting = null;
function startRx() {
  if (rxStarting) return rxStarting;
  rxStarting = followRenamedCards().catch(() => {}).then(() => { rxStarting = null; if (running && settings.rxEnabled && settings.audioIn) startRxNow(); });
  return rxStarting;
}
function startRxNow() {
  stopRx();
  rxDevice = settings.audioIn;
  if (Number.isFinite(settings.audioInVolume)) {
    audio.deviceVolume('in', rxDevice, settings.audioInVolume)
      .catch((e) => moduleslog.log('aprs', 'error', `Setting input volume on "${rxDevice}": ${e.message}`));
  }
  demod = new Demodulator({ rate: RATE, onFrame: onRf });
  rxError = '';
  rawAcc = { n: 0, zeros: 0, peak: 0, sumSq: 0, started: Date.now() }; rawStats = null;
  rx = audio.capture(rxDevice, RATE, (buf) => { measureRaw(buf); if (!tx.busy) demod.process(buf); }, (err) => {
    rx = null;
    rxError = err;
    moduleslog.log('aprs', 'error', `Audio input "${rxDevice}": ${err}`);
    setTimeout(() => { if (running && settings.rxEnabled && !rx) startRx(); }, 5000);
  });
  moduleslog.log('aprs', 'config', `Receiving on "${rxDevice}"`);
}
function stopRx() { if (rx) { rx.stop(); rx = null; } }

// ---------------- position (manual or GPS module) ----------------
// GPS: the GPS module's live fix, read over its HTTP API (found through
// /api/modules, like Radio Control) every 3 s. No live fix = no position, so
// a beacon is never sent from a stale spot.
const GPS_FRESH_MS = 15000;
let gps = { state: 'not checked', lat: null, lon: null, altitude: null, satellites: null, at: 0 };
async function pollGps() {
  if (settings.positionSource !== 'gps') return;
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const m = mods.find((x) => x.id === 'gps');
    if (!m || !m.running) { gps = Object.assign({}, gps, { state: 'GPS module not running' }); return; }
    const s = await getJson(`${OWN}${m.routePrefix || '/api/modules/gps'}/status`);
    if (!s.active) gps = Object.assign({}, gps, { state: 'GPS not connected' });
    else if (!s.hasFix || typeof s.lat !== 'number' || typeof s.lon !== 'number') gps = Object.assign({}, gps, { state: `no GPS fix (${s.satellites || 0} sats)` });
    // s.held: the GPS module is bridging a dropout with its last good fix
    // (its "Hold last fix" option) - still used, shown as held.
    else gps = { state: 'fix', held: !!s.held, heldAgeSec: s.heldAgeSec || 0, lat: s.lat, lon: s.lon, altitude: s.altitude, satellites: s.satellites, at: Date.now() };
  } catch (e) { gps = Object.assign({}, gps, { state: `GPS: ${e.message}` }); }
}
function currentPosition() {
  if (settings.positionSource === 'gps') {
    return gps.state === 'fix' && Date.now() - gps.at < GPS_FRESH_MS ? { lat: gps.lat, lon: gps.lon } : { lat: null, lon: null };
  }
  return settings.position || { lat: null, lon: null };
}

// ---------------- APRS-IS ----------------
function isFilter() {
  const parts = [];
  const { lat, lon } = currentPosition();
  // 2 decimals (~1 km) so a moving GPS position doesn't resend the filter every few seconds
  if (lat != null && lon != null) parts.push(`r/${Number(lat).toFixed(2)}/${Number(lon).toFixed(2)}/${Math.max(1, parseInt(settings.aprsIs.rangeKm, 10) || 100)}`);
  const me = myCall();
  if (me) parts.push(`g/${me}`, `b/${me}`); // messages to me; my own packets as IGates put them online (who heard me)
  return parts.join(' ');
}
// APRS-IS login: my base call with an SSID I don't transmit with. Every APRS-IS
// server drops packets from a logged-in callsign that arrive over any other
// connection (loop protection), so logging in as exactly my call would hide the
// copies of my packets that IGates put online. Same passcode (it only uses the
// base call); packets I send still carry my real call.
function isLogin(me) {
  if (!me) return '';
  const [base, ssid] = me.split('-');
  return `${base}-${ssid === '15' ? 14 : 15}`;
}
function applyIs() {
  const want = running && settings.aprsIs.enabled && !isOffline();
  const me = myCall();
  const login = isLogin(me);
  const key = [settings.aprsIs.server, settings.aprsIs.port, login].join('|');
  if (!want) {
    if (is) { is.stop(); is = null; isKey = ''; }
    isStatus = { connected: false, verified: false, server: '', error: settings.aprsIs.enabled && isOffline() ? 'offline mode' : '' };
    return;
  }
  if (is && key !== isKey) { is.stop(); is = null; }
  if (!is) {
    isKey = key;
    is = new AprsIs({
      host: settings.aprsIs.server, port: parseInt(settings.aprsIs.port, 10) || 14580,
      call: login || 'N0CALL', passcode: login ? aprs.passcode(login) : -1, filter: isFilter(),
      software: SOFTWARE, version: VERSION,
      onPacket: (line) => {
        const p = aprs.parseTnc2(line);
        pushPacket('is', line, p);
        if (p) { updateStation(p, 'is'); handleMessage(p, 'is'); noteHeardMe(p, 'is'); }
      },
      onStatus: (s) => { isStatus = s; }
    });
    is.start();
    moduleslog.log('aprs', 'config', `APRS-IS: connecting to ${settings.aprsIs.server} as ${login ? `${login} (sending as ${me})` : 'N0CALL (receive only)'}`);
  } else {
    const f = isFilter();
    if (f !== is.o.filter) is.setFilter(f);
  }
}

// ---------------- transmit ----------------
function lat2aprs(lat) {
  const a = Math.abs(lat);
  let d = Math.floor(a), m = Math.round((a - d) * 6000) / 100;
  if (m >= 60) { d += 1; m = 0; }
  return String(d).padStart(2, '0') + m.toFixed(2).padStart(5, '0') + (lat >= 0 ? 'N' : 'S');
}
function lon2aprs(lon) {
  const a = Math.abs(lon);
  let d = Math.floor(a), m = Math.round((a - d) * 6000) / 100;
  if (m >= 60) { d += 1; m = 0; }
  return String(d).padStart(3, '0') + m.toFixed(2).padStart(5, '0') + (lon >= 0 ? 'E' : 'W');
}

async function ptt(on) {
  if (!settings.pttRadioId) return; // VOX / no PTT line
  const prefix = await radioControlPrefix();
  await getJson(`${OWN}${prefix}/radios/${encodeURIComponent(settings.pttRadioId)}/ptt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !!on })
  });
}

let txChain = Promise.resolve();
function txFrame(frame, text) {
  const job = txChain.then(async () => {
    if (!running) throw new Error('APRS module is stopped');
    if (!settings.txEnabled) throw new Error('transmit is disabled');
    await followRenamedCards().catch(() => {});
    if (!settings.audioOut) throw new Error('no output sound card selected');
    // wait (up to 5 s) for the channel to be clear of other packets
    for (let i = 0; i < 50 && demod && demod.busy(); i++) await new Promise((r) => setTimeout(r, 100));
    const pcm = modulate(frame, { rate: RATE, txDelayMs: settings.txDelayMs, amplitude: Math.max(1, Math.min(100, settings.txLevel)) / 100 });
    const secs = pcm.length / 2 / RATE;
    tx.busy = true;
    try {
      await ptt(true);
      await audio.play(settings.audioOut, RATE, pcm, secs * 1000 + 5000);
    } finally {
      try { await ptt(false); } catch (e) {
        try { await ptt(false); } catch (e2) { moduleslog.log('aprs', 'error', `PTT OFF failed: ${e2.message}`); }
      }
      tx.busy = false;
    }
    tx.last = Date.now(); tx.error = '';
    pushPacket('tx', text, null);
  });
  txChain = job.catch((e) => { tx.error = e.message; });
  return job;
}

// Sends an info field from our own callsign over RF, APRS-IS, or both.
async function sendInfo(info, via) {
  const me = myCall();
  if (!me) throw new Error('set your callsign first');
  const results = [];
  if (via === 'rf' || via === 'both') {
    const digis = String(settings.path || '').split(',').map((s) => s.trim()).filter(Boolean);
    const frame = ax25.encodeUi({ src: me, dest: TOCALL, path: digis, info });
    const text = `${me}>${TOCALL}${digis.length ? ',' + digis.join(',') : ''}:${info}`;
    await txFrame(frame, text);
    results.push('rf');
  }
  if (via === 'is' || via === 'both') {
    if (!is || !isStatus.verified) throw new Error('APRS-IS is not connected with a verified login');
    const line = `${me}>${TOCALL},TCPIP*:${info}`;
    if (!is.send(line)) throw new Error('APRS-IS send failed');
    pushPacket('tx', line, null);
    results.push('is');
  }
  return results;
}

function beaconInfo() {
  const { lat, lon } = currentPosition();
  if (lat == null || lon == null) throw new Error(settings.positionSource === 'gps' ? `no position from GPS (${gps.state})` : 'set your position first');
  const sym = settings.symbol || '/-';
  return `=${lat2aprs(lat)}${sym[0]}${lon2aprs(lon)}${sym[1]}${(settings.beacon.comment || '').slice(0, 43)}`;
}
async function sendBeacon() {
  const via = settings.beacon.via || 'rf';
  const r = await sendInfo(beaconInfo(), via);
  lastBeacon = Date.now();
  activitylog.log('aprs', 'tx', `Beacon sent (${r.join(' + ').toUpperCase()})`);
  return r;
}
function applyBeacon() {
  const want = running && settings.beacon.enabled;
  const mins = Math.max(1, parseInt(settings.beacon.intervalMin, 10) || 30);
  const key = want ? String(mins) : '';
  if (key === beaconKey) return;
  clearInterval(beaconTimer); clearTimeout(beaconTimer); beaconTimer = null;
  beaconKey = key;
  if (!want) return;
  const fire = () => sendBeacon().catch((e) => moduleslog.log('aprs', 'error', `Beacon: ${e.message}`));
  beaconTimer = setTimeout(() => { fire(); beaconTimer = setInterval(fire, mins * 60000); }, 30000);
}

// Unacknowledged messages are re-sent after 30 s, 60 s and 120 s; two
// minutes after the last try with no ack they're marked "no ack".
const RETRY_S = [30, 60, 120];
function scheduleRetry(m) {
  const wait = RETRY_S[m.tries - 1];
  if (wait === undefined) {
    setTimeout(() => { if (m.status === 'pending') { m.status = 'no ack'; saveMessages(); } }, 120000);
    return;
  }
  setTimeout(async () => {
    if (m.status !== 'pending') return;
    try { await sendInfo(m.info, m.via); } catch (e) { m.error = e.message; }
    m.tries++;
    saveMessages();
    scheduleRetry(m);
  }, wait * 1000);
}

// ---------------- lifecycle ----------------
function applyAll() {
  if (running && settings.rxEnabled && settings.audioIn) {
    if (!rx || rxDevice !== settings.audioIn) startRx();
  } else stopRx();
  applyIs();
  applyBeacon();
}
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === 'aprs');
    const now = !!(me && me.running);
    if (running || now) await pollGps();
    if (now !== running) { running = now; applyAll(); }
    else if (running) applyIs(); // follows offline-mode and GPS position changes
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// ---------------- routes ----------------
router.get('/settings', (req, res) => res.json(settings));

router.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = merge(settings, b);
  next.callsign = String(next.callsign || '').trim().toUpperCase().slice(0, 6);
  next.ssid = Math.max(0, Math.min(15, parseInt(next.ssid, 10) || 0));
  next.txDelayMs = Math.max(50, Math.min(1000, parseInt(next.txDelayMs, 10) || 300));
  next.txLevel = Math.max(1, Math.min(100, parseInt(next.txLevel, 10) || 50));
  next.positionSource = next.positionSource === 'gps' ? 'gps' : 'manual';
  if (b.audioIn !== undefined && b.audioIn !== settings.audioIn) next.audioInVolume = null; // a saved level belongs to the old sound card
  const mhz = Number(next.frequencyMhz);
  next.frequencyMhz = Number.isFinite(mhz) && mhz >= 1 && mhz <= 10000 ? Math.round(mhz * 1e6) / 1e6 : settings.frequencyMhz;
  if (next.position) {
    const lat = next.position.lat === null || next.position.lat === '' ? null : Number(next.position.lat);
    const lon = next.position.lon === null || next.position.lon === '' ? null : Number(next.position.lon);
    next.position = { lat: Number.isFinite(lat) && Math.abs(lat) <= 90 ? lat : null, lon: Number.isFinite(lon) && Math.abs(lon) <= 180 ? lon : null };
  }
  if (next.path && !String(next.path).split(',').filter(Boolean).every((x) => ax25.parseCall(x.trim()))) {
    return res.status(400).json({ error: `bad path "${next.path}"` });
  }
  const changed = Object.keys(b).filter((k) => k !== 'ui');
  settings = next;
  saveSettings();
  if (changed.length) moduleslog.log('aprs', 'config', `Settings changed: ${changed.join(', ')}`);
  if (b.positionSource !== undefined) pollGps().then(applyIs);
  applyAll();
  res.json(settings);
});

// Windows recording level of the selected input sound card. GET reads it
// live; PUT {volume} sets it now and saves it (put back on every receive start).
router.get('/input-volume', async (req, res) => {
  if (!settings.audioIn) return res.json({ volume: null, saved: settings.audioInVolume });
  try { res.json(Object.assign(await audio.deviceVolume('in', settings.audioIn), { saved: settings.audioInVolume })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.put('/input-volume', async (req, res) => {
  const v = parseInt((req.body || {}).volume, 10);
  if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({ error: 'volume must be 0-100' });
  if (!settings.audioIn) return res.status(400).json({ error: 'pick an input sound card first' });
  try {
    const r = await audio.deviceVolume('in', settings.audioIn, v);
    if (settings.audioInVolume !== v) {
      settings.audioInVolume = v; saveSettings();
      moduleslog.log('aprs', 'config', `Input volume on "${settings.audioIn}" set to ${v}%`);
    }
    res.json(Object.assign(r, { saved: v }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/devices', async (req, res) => {
  try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/radios', async (req, res) => {
  try {
    const prefix = await radioControlPrefix();
    const list = await getJson(`${OWN}${prefix}/radios`);
    res.json(list.filter((r) => r.type === 'serial' || r.type === 'digirig').map((r) => ({ id: r.id, name: r.name, connected: r.connected, pttMethod: r.pttMethod })));
  } catch (e) { res.json([]); }
});

// Tune the selected Radio Control radio to the APRS frequency: frequency, FM,
// and - where the radio's CAT profile supports them - simplex and tone off, so
// a leftover repeater setup can't put packets on the wrong frequency. What a
// radio can do comes from its CAT profile (same keys Map Auto Tune uses); no
// radio model is named here. Never keys PTT.
function hasSet(cc, cmd) { return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']); }
function roleKey(cc, cmd, role) {
  const roles = cc[cmd + 'Roles'], vals = cc[cmd + 'Values'];
  const key = roles && roles[role];
  return key && vals && vals[key] !== undefined ? key : null;
}
router.post('/tune', async (req, res) => {
  try {
    if (tx.busy) throw new Error('transmitting - try again in a moment');
    if (!settings.pttRadioId) throw new Error('pick a Radio Control radio first');
    const hz = Math.round(Number(settings.frequencyMhz) * 1e6);
    if (!(hz > 0)) throw new Error('no APRS frequency set');
    const prefix = await radioControlPrefix();
    const [radios, profiles] = await Promise.all([getJson(`${OWN}${prefix}/radios`), getJson(`${OWN}${prefix}/catProfiles`)]);
    const radio = radios.find((r) => r.id === settings.pttRadioId);
    if (!radio) throw new Error('that radio is no longer in Radio Control');
    if (!radio.connected) throw new Error(`${radio.name} is not connected in Radio Control`);
    const prof = profiles.find((p) => p.id === radio.catProfile);
    const cc = prof && prof.catCommands;
    if (!cc || !hasSet(cc, 'setFrequency')) throw new Error(`${radio.name} has no CAT frequency control`);
    const r = cc.setFrequencyRange;
    if (Array.isArray(r) && (hz < r[0] || hz > r[1])) throw new Error(`${radio.name} can't tune ${(hz / 1e6).toFixed(3)} MHz`);
    // Mode: the profile's packet mode (modeRoles.packet) when it has one -
    // some radios only take DATA-jack audio on transmit in that mode (FT-857:
    // PKT; in FM it transmits the mic) - otherwise plain FM.
    const pk = cc.modeRoles && cc.modeRoles.packet;
    const mode = pk && cc.modeValues && cc.modeValues[pk] !== undefined ? pk : 'FM';
    if (!hasSet(cc, 'setMode') || !cc.modeValues || cc.modeValues[mode] === undefined) throw new Error(`${radio.name} has no CAT FM mode`);
    // Shift/tone are set while in FM (where repeater settings apply), then
    // the packet mode last.
    const hasFm = cc.modeValues.FM !== undefined;
    const steps = [['setFrequency', hz]];
    if (hasFm) steps.push(['setMode', 'FM']);
    const parts = [`${(hz / 1e6).toFixed(3)} MHz ${mode}`];
    const simplex = hasSet(cc, 'setRptShift') && roleKey(cc, 'setRptShift', 'simplex');
    if (simplex) { steps.push(['setRptShift', simplex]); parts.push('simplex'); }
    const toneOff = hasSet(cc, 'setToneMode') && roleKey(cc, 'setToneMode', 'off');
    if (toneOff) { steps.push(['setToneMode', toneOff]); parts.push('no tone'); }
    if (mode !== 'FM' || !hasFm) steps.push(['setMode', mode]);
    for (const [command, value] of steps) {
      await getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/cat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value })
      }).catch((e) => { throw new Error(`${command}: ${e.message}`); });
    }
    // Radio menu settings 1200 baud packet needs (profile eeprom.packetSetup,
    // e.g. FT-857 PKT rate 1200). Read first; written only when different.
    const ep = prof.eeprom;
    const setup = (ep && Array.isArray(ep.packetSetup)) ? ep.packetSetup : [];
    if (setup.length) {
      const base = `${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/eeprom/settings`;
      const cur = await getJson(base).catch((e) => { throw new Error(`reading radio menu settings: ${e.message}`); });
      for (const item of setup) {
        const def = (ep.settings || []).find((x) => x.id === item.setting);
        const label = def ? def.label : item.setting;
        const now = cur.settings && cur.settings[item.setting];
        if (now && now.available && String(now.value) === String(item.value)) { parts.push(`${label} ${item.value}`); continue; }
        await getJson(`${base}/${encodeURIComponent(item.setting)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: item.value })
        }).catch((e) => { throw new Error(`${label}: ${e.message}`); });
        parts.push(`${label} set to ${item.value}`);
      }
    }
    const summary = `${radio.name} tuned: ${parts.join(', ')}`;
    moduleslog.log('aprs', 'config', summary);
    res.json({ ok: true, summary });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/status', (req, res) => {
  const me = myCall();
  res.json({
    running, myCall: me, passcode: me ? aprs.passcode(me) : null, offline: isOffline(),
    // no samples for 3 s (sound card unplugged / stream stalled): level 0 and noAudio - never the last reading
    rx: (() => { const noAudio = !!rx && !(rawStats && Date.now() - rawStats.at < 3000) && !(rawAcc && rawAcc.n > 0 && Date.now() - rawAcc.started < 3000);
      return { on: !!rx, device: rxDevice, error: rxError, noAudio, level: !noAudio && Date.now() - liveLevel.at < 1000 ? liveLevel.level : 0, frames: rxFrames, busy: demod && !noAudio ? demod.busy() : false, raw: rx ? rawStats : null }; })(),
    tx: { busy: tx.busy, last: tx.last, error: tx.error, enabled: settings.txEnabled },
    is: isStatus, lastBeacon,
    position: Object.assign({ source: settings.positionSource }, currentPosition(),
      settings.positionSource === 'gps' ? { gps: gps.state, held: !!gps.held, heldAgeSec: gps.heldAgeSec || 0, satellites: gps.satellites, altitude: gps.altitude } : {}),
    stations: stations.size,
    unread: msgStore.list.filter((m) => m.dir === 'in' && !m.read).length
  });
});

// Receive bar, polled several times a second by the panel
router.get('/level', (req, res) => {
  const noAudio = !!rx && !(rawStats && Date.now() - rawStats.at < 3000) && !(rawAcc && rawAcc.n > 0 && Date.now() - rawAcc.started < 3000);
  const fresh = rx && !noAudio && Date.now() - liveLevel.at < 1000;
  res.json({ on: !!rx, noAudio, level: fresh ? liveLevel.level : 0, peak: fresh ? liveLevel.peak : 0 });
});

router.get('/stations', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  const out = [];
  for (const s of stations.values()) if (s.updated > since) out.push(s);
  res.json({ now: Date.now(), stations: out });
});
router.delete('/stations', (req, res) => { stations.clear(); heardMe.clear(); res.json({ ok: true }); });
router.delete('/packets', (req, res) => { packets.length = 0; res.json({ ok: true, seq: pktSeq }); });

router.get('/packets', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: pktSeq, packets: packets.filter((p) => p.seq > since).slice(-200) });
});

router.get('/messages', (req, res) => res.json(msgStore.list.slice(-100)));
router.post('/messages/read', (req, res) => {
  msgStore.list.forEach((m) => { if (m.dir === 'in') m.read = true; });
  saveMessages();
  res.json({ ok: true });
});
router.delete('/messages', (req, res) => {
  // Cleared messages still waiting for an ack stop being re-sent.
  msgStore.list.forEach((m) => { if (m.status === 'pending') m.status = 'cleared'; });
  msgStore.list = [];
  saveMessages();
  activitylog.log('aprs', 'info', 'Messages cleared');
  res.json({ ok: true });
});
router.post('/messages', async (req, res) => {
  const to = String((req.body || {}).to || '').trim().toUpperCase();
  const text = String((req.body || {}).text || '').replace(/[|~{]/g, '').slice(0, 67);
  const via = ['rf', 'is', 'both'].includes((req.body || {}).via) ? req.body.via : settings.messaging.via;
  if (!ax25.parseCall(to)) return res.status(400).json({ error: 'enter a valid callsign to send to' });
  if (!text) return res.status(400).json({ error: 'message is empty' });
  const id = String(msgStore.nextId);
  msgStore.nextId = msgStore.nextId >= 99999 ? 1 : msgStore.nextId + 1;
  const info = `:${to.padEnd(9, ' ')}:${text}{${id}`;
  const m = { dir: 'out', from: myCall(), to, text, msgId: id, t: Date.now(), via, status: 'pending', tries: 0, info };
  try {
    await sendInfo(info, via);
    m.tries = 1;
    addMessage(m);
    activitylog.log('aprs', 'tx', `Message to ${to}: ${text}`);
    scheduleRetry(m);
    res.json(m);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/beacon', async (req, res) => {
  try { res.json({ ok: true, via: await sendBeacon() }); } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
