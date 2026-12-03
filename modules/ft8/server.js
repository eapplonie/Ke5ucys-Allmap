// FT8 module - our own FT8 (no WSJT-X needed): receive and decode the whole
// passband every 15 s slot, WSJT-X-style QSO sequencing (Tx1-Tx6, Auto Seq,
// Call 1st, even/odd periods, Tx watchdog, log prompt), transmit through Radio
// Control, ADIF log, map data (stations at their grid, lines between stations
// working each other, CQ glow, heard-me ring).
//
//   receive:  sound card (bin/aprsaudio.exe capture, 48 kHz) -> 12 kHz ->
//             UTC-aligned 15 s slots -> decoder worker thread
//             (lib/ft8-modem.js) -> lib/ft8-message.js (77-bit messages)
//   transmit: message text -> 77 bits -> 79 tones -> GFSK audio in our own
//             even/odd slots; PTT through Radio Control's HTTP API. Only while
//             "Transmit allowed" is on AND Enable Tx is on.
//
// Only active while the module is running in the Module Manager.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const audio = require('./lib/audio');
const M = require('./lib/ft8-modem');
const X = require('./lib/ft8-message');
const { fft } = require('./lib/fft');
const { isOffline } = require('../../offlinecheck');
const moduleslog = require('../../moduleslog');
const activitylog = require('../../activitylog');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const GRIDS_PATH = path.join(DATA_DIR, 'known-grids.json');
const HEARD_PATH = path.join(DATA_DIR, 'heard.json');   // heard stations + heard me, kept across restarts
const HASH_PATH = path.join(DATA_DIR, 'hashes.json');   // callsign hash table, so <...> resolves after a restart
const ADIF_PATH = path.join(DATA_DIR, 'ft8.adi');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const CAP_RATE = 48000, RATE = 12000, DECIM = 4;
const VERSION = '0.1';
const P = 15000;                 // slot length (ms)
const TX_TAIL_MS = 5000;         // map lines / glow stay this long after a transmission ends
const MAX_LATE_MS = 2000;        // how late a transmission may start (waiting for a decode to answer)
const md = M.FT8;

// WSJT-X default FT8 dial frequencies (USB).
const FREQUENCIES = [
  { band: '160m', hz: 1840000 }, { band: '80m', hz: 3573000 }, { band: '60m', hz: 5357000 }, { band: '40m', hz: 7074000 },
  { band: '30m', hz: 10136000 }, { band: '20m', hz: 14074000 }, { band: '17m', hz: 18100000 }, { band: '15m', hz: 21074000 },
  { band: '12m', hz: 24915000 }, { band: '10m', hz: 28074000 }, { band: '6m', hz: 50313000 }, { band: '2m', hz: 144174000 }
];

const DEFAULTS = {
  callsign: '', gridManual: '', gridFromGps: true,
  radioId: '', audioIn: '', audioOut: '', txLevel: 50, txEnabled: false, rxEnabled: true, txTimingMs: 0,
  dialHz: 14074000, rxHz: 1500, txHz: 1500, holdTxFreq: false,
  autoSeq: true, callFirst: true, txFirst: false, skipTx1: false, rr73: true, disableAfter73: true,
  cqMod: '', watchdogMin: 6, autoLog: false,
  decodeLo: 200, decodeHi: 3000,
  clock: { driftMs: 0, autoSync: false, gpsSync: false },
  schedule: { enabled: false, entries: [] }, // { time: 'HH:MM' (UTC), dialHz }
  lookupGrids: true,
  logging: { all: true, adif: true },
  alerts: { myCall: true, cq: false, newCall: false, sound: true },
  display: { show: true, labels: true, qsoLines: true, txGlow: true, heardMeRing: true, heardMeColor: '#ff9a3c',
    gridOverlay: false, snrColors: true, stationAgeMin: 60 },
  highlight: { myCall: true, myColor: '#ff5050', stations: [] },
  ui: {}
};
// Band activity highlights: { myCall, myColor, stations: [{ call, color }] }.
function cleanHighlight(h) {
  const color = (c, d) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? String(c).toLowerCase() : d);
  h = h && typeof h === 'object' ? h : {};
  const seen = new Set();
  return {
    myCall: h.myCall !== false,
    myColor: color(h.myColor, '#ff5050'),
    stations: (Array.isArray(h.stations) ? h.stations : [])
      .map((s) => ({ call: String((s && s.call) || '').toUpperCase().replace(/[^A-Z0-9/]/g, ''), color: color(s && s.color, '#66ccff') }))
      .filter((s) => s.call && !seen.has(s.call) && seen.add(s.call))
      .slice(0, 50)
  };
}
function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(over || {})) {
    const v = over[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}
function loadJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fallback; } }
let settings = merge(DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

const myCall = () => String(settings.callsign || '').toUpperCase().trim();
const baseCall = (c) => String(c || '').replace(/^<|>$/g, '').split('/').reduce((best, p) => (p.length > best.length ? p : best), '');
const plain = (c) => String(c || '').replace(/^<|>$/g, '');
const isMe = (c) => { const me = myCall(); return !!me && !!c && (plain(c) === me || (plain(c) !== '...' && baseCall(c) === baseCall(me) && plain(c).includes('/'))); };

// ---------------------------------------------------------------- helpers
async function getJson(url, opts) {
  const r = await fetch(url, opts);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
async function modulePrefix(id) {
  const mods = await getJson(`${OWN}/api/modules`);
  const m = mods.find((x) => x.id === id);
  if (!m || !m.running) throw new Error(`${id === 'radioControl' ? 'Radio Control' : id} is not running`);
  return m.routePrefix || `/api/modules/${id}`;
}
function writeLine(file, line) { if (settings.logging.all) fs.appendFile(path.join(LOG_DIR, file), line + '\n', () => {}); }
const dayStamp = () => new Date().toISOString().slice(0, 10);
const nowC = () => Date.now() + (settings.clock.driftMs || 0);       // corrected UTC (ms)
const slotOf = (t) => Math.floor(t / P) * P;                          // slot start for a corrected time
const parityOf = (slot) => Math.round(slot / P) % 2;                  // 0 = even (:00/:30), 1 = odd (:15/:45)
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19).replace(/:/g, '');
const fmtRpt = (n) => (n < 0 ? '-' : '+') + String(Math.min(49, Math.abs(Math.round(n)))).padStart(2, '0');

// Maidenhead (east-positive longitude)
function toGrid(lat, lon, len = 6) {
  const x = lon + 180, y = lat + 90, A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let g = A[Math.floor(x / 20)] + A[Math.floor(y / 10)] + Math.floor((x % 20) / 2) + Math.floor(y % 10);
  if (len >= 6) g += A[Math.floor((x % 2) * 12)].toLowerCase() + A[Math.floor((y % 1) * 24)].toLowerCase();
  return g.toUpperCase();
}
function gridCenter(g) {
  g = String(g || '').toUpperCase();
  if (!/^[A-R]{2}[0-9]{2}/.test(g)) return null;
  let lon = (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2, lat = (g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]);
  if (/^[A-R]{2}[0-9]{2}[A-X]{2}/.test(g)) { lon += (g.charCodeAt(4) - 65) * (2 / 24) + 1 / 24; lat += (g.charCodeAt(5) - 65) * (1 / 24) + 0.5 / 24; }
  else { lon += 1; lat += 0.5; }
  return { lat, lon };
}

// ---------------------------------------------------------------- GPS (grid + time)
let gps = { lat: null, lon: null, ok: false, timeOffsetMs: null, timeAt: 0 };
async function pollGps() {
  try {
    const prefix = await modulePrefix('gps');
    const s = await getJson(`${OWN}${prefix}/status`);
    gps.ok = !!(s.hasFix && typeof s.lat === 'number');
    if (gps.ok) { gps.lat = s.lat; gps.lon = s.lon; }
    if (settings.clock.gpsSync) {
      const t = await getJson(`${OWN}${prefix}/time`).catch(() => null);
      if (t && t.available) {
        gps.timeOffsetMs = t.offsetMs; gps.timeAt = Date.now();
        if (Math.abs((settings.clock.driftMs || 0) - t.offsetMs) > 50) { settings.clock.driftMs = Math.round(t.offsetMs); saveSettings(); }
      }
    }
  } catch (_) { gps.ok = false; }
}
function myGrid() {
  if (settings.gridFromGps && gps.ok) return toGrid(gps.lat, gps.lon, 6);
  return String(settings.gridManual || '').toUpperCase().trim();
}

// ---------------------------------------------------------------- known grids (offline store) + callsign hashes
const knownGrids = loadJson(GRIDS_PATH, {}); // call -> { grid, source, t }
let gridsDirty = false;
function rememberGrid(call, grid, source) {
  call = plain(call).toUpperCase(); grid = String(grid || '').trim().toUpperCase();
  if (!call || call === '...' || !/^[A-R]{2}[0-9]{2}([A-X]{2}([0-9]{2})?)?$/.test(grid)) return;
  const old = knownGrids[call];
  if (old && old.grid === grid) { old.t = Date.now(); return; }
  if (old && old.source === 'heard' && source === 'lookup') return;
  if (old && old.grid.length > grid.length && old.grid.startsWith(grid) && source !== 'lookup') return; // keep the finer one
  knownGrids[call] = { grid, source: source || 'heard', t: Date.now() };
  gridsDirty = true;
}
setInterval(() => { if (gridsDirty) { gridsDirty = false; fs.writeFile(GRIDS_PATH, JSON.stringify(knownGrids), () => {}); } }, 10000);
const lookupQueue = new Set(), lookupDone = new Map();
async function lookupLoop() {
  if (!settings.lookupGrids || isOffline() || !running) return;
  const call = lookupQueue.values().next().value;
  if (!call) return;
  lookupQueue.delete(call);
  if (knownGrids[call] || (lookupDone.has(call) && Date.now() - lookupDone.get(call) < 6 * 3600000)) return;
  lookupDone.set(call, Date.now());
  try {
    const r = await fetch(`https://api.hamdb.org/${encodeURIComponent(baseCall(call))}/json/Ke5ucys-Allmap`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return;
    const d = await r.json();
    const g = d && d.hamdb && d.hamdb.callsign && d.hamdb.callsign.grid;
    if (g && g !== 'NOT_FOUND') rememberGrid(call, g, 'lookup');
  } catch (_) {}
}
setInterval(lookupLoop, 3000);
const hashes = new X.Hashes();
hashes.load(loadJson(HASH_PATH, []));
let hashCount = hashes.map.size;
setInterval(() => { if (hashes.map.size !== hashCount) { hashCount = hashes.map.size; fs.writeFile(HASH_PATH, JSON.stringify(hashes.toJSON()), () => {}); } }, 15000);

// ---------------------------------------------------------------- alerts
const alerts = []; let alertSeq = 0;
function notify(type, detail) {
  if (!settings.alerts[type]) return;
  alerts.push({ seq: ++alertSeq, t: Date.now(), type, detail });
  if (alerts.length > 50) alerts.shift();
}

// ---------------------------------------------------------------- heard stations (saved)
const heard = new Map();   // call -> { call, grid, snr, utc, freq, dt, period, text, cq, heardMe, toMe }
let heardDirty = false;
(() => {
  const h = loadJson(HEARD_PATH, null);
  if (h && Array.isArray(h.calls)) for (const c of h.calls) if (c && c.call) heard.set(c.call, c);
})();
function saveHeard() {
  heardDirty = false;
  const calls = [...heard.values()].sort((a, b) => b.utc - a.utc).slice(0, 3000);
  fs.writeFile(HEARD_PATH, JSON.stringify({ calls }), () => {});
}
setInterval(() => { if (heardDirty) saveHeard(); }, 10000);

// ---------------------------------------------------------------- on the air now (map lines / CQ glow)
// An FT8 message is one 12.6 s transmission; it can only be read once its slot
// is over, so a line appears at the decode and stays until TX_TAIL_MS after
// the transmission ended.
const onAir = new Map(); let onAirSeq = 0; // key -> { from, to, glow, until }
function trackOnAir(e) {
  if (!e.from || plain(e.from) === '...') return;
  const end = e.slot + md.txDuration * 1000 + e.dt * 1000 - (settings.clock.driftMs || 0);
  const key = plain(e.from);
  onAir.set(key, { id: ++onAirSeq, from: plain(e.from), to: e.to && plain(e.to) !== '...' ? plain(e.to) : null, glow: !!e.cq, until: end + TX_TAIL_MS });
}
function onAirNow() {
  const now = Date.now(), out = [];
  for (const [k, a] of onAir) { if (a.until <= now) { onAir.delete(k); continue; } out.push({ id: a.id, from: a.from, to: a.to, glow: a.glow, leftMs: a.until - now }); }
  return out;
}

// ---------------------------------------------------------------- decodes (band activity / Rx frequency) + my transmissions
const decodes = []; let decSeq = 0;
const clockObs = [];
function addLine(e) {
  e.seq = ++decSeq;
  decodes.push(e);
  if (decodes.length > 1500) decodes.splice(0, decodes.length - 1500);
}

// ---------------------------------------------------------------- receive audio
const RING = RATE * 120;
const ring = new Float32Array(RING);
let sampleCount = 0;
const t0Obs = [];
let t0 = null;
let rx = null, rxDevice = '', rxError = '', rxLevel = 0, rxPeak = 0;
const FIR = (() => { // low-pass for 48k -> 12k (cutoff 4.8 kHz, 63 taps, Hamming)
  const n = 63, fc = 4800 / CAP_RATE, h = new Float32Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const m = i - (n - 1) / 2;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    h[i] = sinc * (0.54 - 0.46 * Math.cos(2 * Math.PI * i / (n - 1)));
    s += h[i];
  }
  for (let i = 0; i < n; i++) h[i] /= s;
  return h;
})();
const firBuf = new Float32Array(FIR.length);
let firPos = 0, decimPhase = 0;
const wfBlock = new Float32Array(2048); let wfFill = 0;
function onAudio(buf) {
  const s = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1);
  let sumSq = 0, pk = 0;
  for (let i = 0; i < s.length; i++) {
    const x = s[i];
    firBuf[firPos] = x;
    firPos = (firPos + 1) % FIR.length;
    if (++decimPhase === DECIM) {
      decimPhase = 0;
      let acc = 0, k = firPos;
      for (let j = 0; j < FIR.length; j++) { acc += FIR[j] * firBuf[k]; k = (k + 1) % FIR.length; }
      ring[sampleCount % RING] = acc;
      sampleCount++;
      wfBlock[wfFill++] = acc;
      if (wfFill === wfBlock.length) { waterfallRow(wfBlock); wfFill = wfBlock.length / 2; wfBlock.copyWithin(0, wfBlock.length / 2); }
    }
    sumSq += x * x; const ax = x < 0 ? -x : x; if (ax > pk) pk = ax;
  }
  rxLevel = Math.sqrt(sumSq / Math.max(1, s.length)) / 327.68;
  rxPeak = pk / 327.68;
  const now = Date.now();
  t0Obs.push({ at: now, t0: now - sampleCount * 1000 / RATE });
  while (t0Obs.length && now - t0Obs[0].at > 10000) t0Obs.shift();
  let m = Infinity; for (const o of t0Obs) if (o.t0 < m) m = o.t0;
  t0 = m;
}
function startRx() {
  stopRx();
  if (!settings.audioIn) return;
  rxDevice = settings.audioIn; rxError = '';
  sampleCount = 0; t0Obs.length = 0; t0 = null; firPos = 0; decimPhase = 0; firBuf.fill(0); wfFill = 0;
  lastDecodedSlot = 0;
  rx = audio.capture(rxDevice, CAP_RATE, onAudio, (err) => {
    rx = null; rxError = err;
    moduleslog.log('ft8', 'error', `Audio input "${rxDevice}": ${err}`);
    setTimeout(() => { if (running && settings.rxEnabled && !rx) startRx(); }, 5000);
  });
  moduleslog.log('ft8', 'config', `Receiving on "${rxDevice}"`);
}
function stopRx() { if (rx) { rx.stop(); rx = null; } }

const WF_BINS = 512;
const wfRows = []; let wfSeq = 0;
const hann = Float64Array.from({ length: 2048 }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / 2047));
const wfIn = new Float64Array(4096), wfOut = new Float64Array(4096);
function waterfallRow(block) {
  for (let i = 0; i < 2048; i++) { wfIn[2 * i] = block[i] * hann[i]; wfIn[2 * i + 1] = 0; }
  fft(wfIn, wfOut, 2048, false);
  const row = Buffer.alloc(WF_BINS);
  for (let i = 0; i < WF_BINS; i++) {
    const p = wfOut[2 * i] * wfOut[2 * i] + wfOut[2 * i + 1] * wfOut[2 * i + 1];
    row[i] = Math.max(0, Math.min(255, Math.round((10 * Math.log10(p + 1e-9) - 60) * 3.2)));
  }
  wfRows.push({ seq: ++wfSeq, t: Date.now(), row });
  if (wfRows.length > 600) wfRows.shift();
}

// ---------------------------------------------------------------- decoding (one job per slot)
const worker = new Worker(path.join(__dirname, 'lib', 'decoder-worker.js'));
let jobId = 0; const jobs = new Map(); const jobQueue = []; let workerBusy = false;
let lastDecodedSlot = 0;
const finishedSlots = new Set();
const decodeStats = { lastAt: 0, lastMs: 0, count: 0 };
worker.on('message', (r) => {
  workerBusy = false;
  const job = jobs.get(r.id); jobs.delete(r.id);
  decodeStats.lastAt = Date.now(); decodeStats.lastMs = r.ms;
  if (r.error) moduleslog.log('ft8', 'error', `Decoder: ${r.error}`);
  const list = [];
  for (const d of r.decodes) {
    decodeStats.count++;
    clockObs.push({ t: Date.now(), dt: d.dt });
    const e = handleDecode(d, job);
    if (e) list.push(e);
  }
  while (clockObs.length > 200) clockObs.shift();
  if (r.decodes.length && settings.clock.autoSync && !settings.clock.gpsSync) autoSync(r.decodes);
  if (job) { finishedSlots.add(job.slot); for (const s of finishedSlots) if (s < job.slot - 10 * P) finishedSlots.delete(s); }
  for (const e of list) qsoOnDecode(e);
  runWorker();
});
worker.on('error', (e) => moduleslog.log('ft8', 'error', `Decoder thread: ${e.message}`));
function runWorker() {
  if (workerBusy || !jobQueue.length) return;
  const job = jobQueue.shift();
  workerBusy = true;
  jobs.set(job.id, job);
  worker.postMessage({ id: job.id, samples: job.samples, nfa: settings.decodeLo, nfb: settings.decodeHi, nfqso: settings.rxHz }, [job.samples.buffer]);
}
let driftMma = null, driftN = 0;
function autoSync(list) { // like JS8Call/WSJT-X averaging of decode DTs
  for (const d of list) {
    const obs = (settings.clock.driftMs || 0) - d.dt * 1000;
    if (driftMma === null) { driftMma = obs; driftN = 1; continue; }
    driftMma = ((driftN - 1) * driftMma + obs) / driftN;
    if (driftN < 60) driftN++;
  }
  settings.clock.driftMs = Math.round(driftMma);
  saveSettings();
}
function decodePending(slot) { // is a decode of this slot still to come?
  if (finishedSlots.has(slot)) return false;
  if (txSlots.has(slot)) return false;                         // we transmitted then, nothing to decode
  if (!rx) return false;
  for (const j of jobQueue) if (j.slot === slot) return true;
  for (const j of jobs.values()) if (j.slot === slot) return true;
  return lastDecodedSlot < slot;                               // not even started yet
}
function cycleTick() {
  if (!running || !rx || t0 === null) return;
  const now = nowC();
  const cs = slotOf(now);
  if (cs <= lastDecodedSlot) return;
  if (now < cs + md.framesNeeded * 1000 / RATE + 250) return;
  lastDecodedSlot = cs;
  if (txSlots.has(cs)) return; // we were transmitting
  const startIdx = Math.round((cs - (settings.clock.driftMs || 0) - t0) * RATE / 1000);
  const n = md.framesNeeded;
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const idx = startIdx + i;
    if (idx < 0 || idx >= sampleCount || idx < sampleCount - RING) continue;
    samples[i] = ring[idx % RING];
  }
  jobQueue.push({ id: ++jobId, samples, dial: settings.dialHz, slot: cs });
  if (jobQueue.length > 4) jobQueue.shift();
  runWorker();
}
setInterval(cycleTick, 100);

function handleDecode(d, job) {
  const payload = Buffer.from(d.payload, 'hex');
  const msg = X.decode(payload, hashes);
  if (!msg) return null;
  const slot = job ? job.slot : slotOf(nowC());
  const freq = Math.round(d.freq);
  const e = {
    t: Date.now(), slot, utc: hhmmss(slot), period: parityOf(slot), snr: d.snr, dt: Math.round(d.dt * 10) / 10, freq,
    dial: job ? job.dial : settings.dialHz, text: msg.text, type: msg.type, from: msg.from ? plain(msg.from) : null,
    to: msg.to || null, grid: msg.grid, report: msg.report, token: msg.token, cq: msg.cq, cqMod: msg.cqMod,
    toMe: !!(msg.to && isMe(msg.to)), fromMe: !!(msg.from && isMe(msg.from))
  };
  addLine(e);
  writeLine(`ft8-all-${dayStamp()}.txt`, `${hhmmss(slot)} ${String(e.snr).padStart(3)} ${e.dt.toFixed(1).padStart(4)} ${String(freq).padStart(4)} ~ ${e.text}`);
  if (e.from && e.from !== '...' && !e.fromMe) {
    const c = heard.get(e.from) || { call: e.from, first: Date.now() };
    const isNew = !heard.has(e.from);
    Object.assign(c, { snr: e.snr, utc: Date.now(), freq, dt: e.dt, period: e.period, text: e.text, cq: e.cq ? Date.now() : c.cq || null, dial: e.dial });
    if (e.grid) { c.grid = e.grid; rememberGrid(e.from, e.grid, 'heard'); }
    if (e.toMe) { c.heardMe = Date.now(); c.toMe = Date.now(); }
    heard.set(e.from, c);
    heardDirty = true;
    if (!c.grid && !knownGrids[e.from] && !knownGrids[baseCall(e.from)]) lookupQueue.add(e.from);
    if (isNew) notify('newCall', { call: e.from });
  }
  if (e.cq) notify('cq', { call: e.from, text: e.text });
  if (e.toMe) { notify('myCall', { call: e.from, text: e.text }); activitylog.log('ft8', 'rx', e.text); }
  trackOnAir(e);
  return e;
}

// ---------------------------------------------------------------- QSO sequencing (WSJT-X style)
// steps: 1 "DX ME GRID", 2 "DX ME -nn", 3 "DX ME R-nn", 4 "DX ME RR73"/"RRR", 5 "DX ME 73",
//        6 "CQ [mod] ME GRID", 0 = custom free text
let qso = { dx: '', dxGrid: '', rptSent: null, rptRcvd: null, step: 6, txPeriod: 0, custom: '', stepAt: Date.now(), timeOn: null, sent73: false, gotRR73: false, logged: false };
let txOn = false;                // Enable Tx (WSJT-X's button); "Transmit allowed" (settings.txEnabled) is the safety switch
let watchdogNote = '';
let logPending = null;           // a finished QSO waiting for Log / Discard
function compoundMe() { const me = myCall(); return me.includes('/') && !/\/[PR]$/.test(me); }
function txMessages() {
  const me = myCall(), g4 = myGrid().slice(0, 4), dx = qso.dx;
  const rpt = qso.rptSent == null ? '-10' : fmtRpt(qso.rptSent);
  const end = settings.rr73 ? 'RR73' : 'RRR';
  const cq = `CQ ${settings.cqMod ? settings.cqMod + ' ' : ''}`;
  if (compoundMe()) { // WSJT-X forms for a compound callsign: one call goes as a hash
    return { 1: `<${dx}> ${me}`, 2: `${dx} <${me}> ${rpt}`, 3: `${dx} <${me}> R${rpt}`, 4: `<${dx}> ${me} ${end}`, 5: `<${dx}> ${me} 73`, 6: `${cq}${me}`, 0: qso.custom };
  }
  return { 1: g4 ? `${dx} ${me} ${g4}` : `${dx} ${me}`, 2: `${dx} ${me} ${rpt}`, 3: `${dx} ${me} R${rpt}`, 4: `${dx} ${me} ${end}`, 5: `${dx} ${me} 73`, 6: g4 ? `${cq}${me} ${g4}` : `${cq}${me}`, 0: qso.custom };
}
function currentTx() { return qso.step === 0 ? qso.custom : (qso.step !== 6 && !qso.dx ? '' : txMessages()[qso.step]); }
function setStep(step, why) {
  if (qso.step !== step) { qso.step = step; qso.stepAt = Date.now(); if (why) moduleslog.log('ft8', 'config', `Tx${step}: ${why}`); }
}
function startQso(dx, opts = {}) {
  dx = plain(dx).toUpperCase();
  const h = heard.get(dx);
  qso = {
    dx, dxGrid: opts.grid || (h && h.grid) || (knownGrids[dx] && knownGrids[dx].grid) || '', rptSent: opts.snr != null ? opts.snr : (h ? h.snr : null),
    rptRcvd: null, step: opts.step || (settings.skipTx1 ? 2 : 1), txPeriod: opts.period != null ? 1 - opts.period : (h && h.period != null ? 1 - h.period : (settings.txFirst ? 0 : 1)),
    custom: qso.custom, stepAt: Date.now(), timeOn: Date.now(), sent73: false, gotRR73: false, logged: false
  };
  watchdogNote = '';
}
function qsoDone(why) {
  if (qso.logged || !qso.dx) return;
  qso.logged = true;
  const entry = { call: qso.dx, grid: qso.dxGrid, rptSent: qso.rptSent, rptRcvd: qso.rptRcvd, timeOn: qso.timeOn || Date.now(), timeOff: Date.now(), freq: settings.dialHz + settings.txHz };
  activitylog.log('ft8', 'qso', `QSO with ${qso.dx} complete (${why})`);
  if (settings.autoLog) writeAdif(entry); else logPending = entry;
}
// Our answer to what was just decoded (WSJT-X auto sequencing)
function qsoOnDecode(e) {
  if (!e.toMe || !e.from || e.from === '...') return;
  if (!settings.autoSeq) return;
  const from = e.from;
  const answeringCq = qso.step === 6 || !qso.dx;
  if (answeringCq) {
    if (!(txOn && settings.callFirst)) return;
    qso.dx = from; qso.dxGrid = e.grid || qso.dxGrid || ''; qso.rptSent = e.snr; qso.timeOn = Date.now();
    qso.sent73 = false; qso.gotRR73 = false; qso.logged = false;
    // keep our period
  } else if (plain(qso.dx) !== from && baseCall(qso.dx) !== baseCall(from)) return; // someone else calling me mid-QSO
  if (e.grid && !e.token) { qso.dxGrid = e.grid; qso.rptSent = e.snr; setStep(2, `${from} answered with a grid - sending report`); }
  else if (e.report != null && e.token !== 'R') { qso.rptRcvd = e.report; if (qso.rptSent == null) qso.rptSent = e.snr; setStep(3, `${from} sent ${fmtRpt(e.report)} - sending R report`); }
  else if ((e.report != null && e.token === 'R') || (e.grid && e.token === 'R')) { if (e.report != null) qso.rptRcvd = e.report; setStep(4, `${from} sent R report - sending ${settings.rr73 ? 'RR73' : 'RRR'}`); }
  else if (e.token === 'RRR' || e.token === 'RR73') { qso.gotRR73 = true; setStep(5, `${from} sent ${e.token} - sending 73`); qsoDone(e.token); }
  else if (e.token === '73') {
    if (qso.step === 4 || qso.step === 5) { qsoDone('73'); if (qso.step === 4) { txOn = false; watchdogNote = 'QSO finished'; } }
  }
  // Never switches Enable Tx back on by itself: after HALT (or with Tx off) the
  // next message is only lined up, and goes out once you enable Tx again.
}

// ---------------------------------------------------------------- transmit
const txSlots = new Set();      // slot starts (corrected) we transmitted in
let tx = { busy: false, error: '', lastStart: 0, last: null, slotPc: 0, text: '' };
let txAbort = null, lastTxSlot = 0;
async function ptt(on) {
  if (!settings.radioId) return; // VOX
  const prefix = await modulePrefix('radioControl');
  await getJson(`${OWN}${prefix}/radios/${encodeURIComponent(settings.radioId)}/ptt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !!on })
  });
}
function nextOwnSlot(fromC) {
  let slot = Math.ceil((fromC + 400) / P) * P;
  if (parityOf(slot) !== qso.txPeriod) slot += P;
  return slot;
}
function txTick() {
  if (!running) return;
  // Tx watchdog
  if (txOn && settings.watchdogMin > 0 && Date.now() - qso.stepAt > settings.watchdogMin * 60000) {
    txOn = false; watchdogNote = `Tx watchdog: stopped after ${settings.watchdogMin} min without progress`;
    moduleslog.log('ft8', 'config', watchdogNote);
  }
  if (!txOn || !settings.txEnabled || tx.busy) return;
  const now = nowC();
  // a slot of ours that started up to MAX_LATE_MS ago still counts (waiting on a decode)
  let slot = slotOf(now);
  if (!(parityOf(slot) === qso.txPeriod && now - slot < MAX_LATE_MS && slot !== lastTxSlot)) slot = nextOwnSlot(now);
  if (slot === lastTxSlot) return;
  if (now < slot - 400) return;                                     // not yet
  if (decodePending(slot - P) && now < slot + MAX_LATE_MS) return;  // let the answer to the last slot be worked out first
  if (now > slot + MAX_LATE_MS) { lastTxSlot = slot; return; }       // too late for this one
  const text = currentTx();
  if (!text) { txOn = false; return; }
  let enc;
  try { enc = X.encode(text, hashes); } catch (e) { tx.error = `can't send "${text}": ${e.message}`; txOn = false; return; }
  lastTxSlot = slot;
  sendSlot(enc, slot).catch((e) => {
    if (e.message === 'halted') { tx.error = ''; return; }
    tx.error = e.message; moduleslog.log('ft8', 'error', `Transmit: ${e.message}`);
  });
}
async function sendSlot(enc, slot) {
  tx.busy = true; tx.text = enc.text;
  const ctl = { halted: false, cancelWait: null, stop: null };
  txAbort = ctl;
  tx.slotPc = slot - (settings.clock.driftMs || 0) + (settings.txTimingMs || 0);
  txSlots.add(slot); for (const s of txSlots) if (s < slot - 20 * P) txSlots.delete(s);
  const step = qso.step;
  try {
    if (!settings.txEnabled) throw new Error('transmit is not allowed (Radio & audio)');
    if (!settings.audioOut) throw new Error('no output sound card selected');
    const tones = M.encode(enc.payload);
    const amp = Math.max(1, Math.min(100, settings.txLevel)) / 100;
    const body = M.modulate(tones, settings.txHz, md, CAP_RATE, amp);
    if (ctl.halted) throw new Error('halted');
    await ptt(true);
    const wait = tx.slotPc - Date.now();
    if (wait > 0) await new Promise((r) => { const t = setTimeout(r, wait); ctl.cancelWait = () => { clearTimeout(t); r(); }; });
    if (ctl.halted) throw new Error('halted');
    // the signal starts 0.5 s into the slot; if we're late, use up that lead first
    const late = Math.max(0, Date.now() - tx.slotPc);
    const lead = Math.max(0, Math.round((md.startDelayMs - late) * CAP_RATE / 1000));
    const pcm = new Int16Array(lead + body.length); pcm.set(body, lead);
    tx.lastStart = Date.now();
    addLine({ t: Date.now(), slot, utc: hhmmss(slot), period: parityOf(slot), snr: null, dt: Math.round(Math.max(0, late - md.startDelayMs) / 100) / 10, freq: settings.txHz, text: enc.text, tx: true, fromMe: true });
    writeLine(`ft8-tx-${dayStamp()}.txt`, `${hhmmss(slot)} ${settings.txHz} ${enc.text}`);
    activitylog.log('ft8', 'tx', enc.text);
    await audio.play(settings.audioOut, CAP_RATE, Buffer.from(pcm.buffer), pcm.length / CAP_RATE * 1000 + 5000, ctl);
    if (ctl.halted) throw new Error('halted');
    tx.last = Date.now(); tx.error = '';
    if (step === 5) { qso.sent73 = true; qsoDone('73 sent'); if (settings.disableAfter73) { txOn = false; watchdogNote = 'QSO finished - Tx off after 73'; } }
    if (step === 4 && settings.rr73 && qso.gotRR73 === false) { /* keep sending RR73 until 73 or watchdog, like WSJT-X */ }
  } finally {
    try { await ptt(false); } catch (e) { try { await ptt(false); } catch (e2) { moduleslog.log('ft8', 'error', `PTT OFF failed: ${e2.message}`); } }
    tx.busy = false; txAbort = null;
  }
}
setInterval(txTick, 100);
function txCountdown() {
  if (!settings.txEnabled || !running) return null;
  if (tx.busy) {
    const inMs = Math.max(0, tx.slotPc - Date.now());
    return { state: inMs > 0 ? 'waiting' : 'transmitting', inMs, text: tx.text };
  }
  if (!txOn) return null;
  const text = currentTx();
  if (!text) return null;
  const slot = nextOwnSlot(nowC());
  return { state: 'waiting', inMs: Math.max(0, slot - nowC() + (settings.txTimingMs || 0)), text };
}
function halt() {
  txOn = false;
  const a = txAbort;
  if (a) { a.halted = true; if (a.cancelWait) a.cancelWait(); if (a.stop) a.stop(); }
  activitylog.log('ft8', 'tx', 'HALT');
}

// ---------------------------------------------------------------- frequency schedule
const scheduleDone = new Set();
function scheduleTick() {
  if (!running || !settings.schedule.enabled) return;
  const d = new Date(nowC());
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const day = d.toISOString().slice(0, 10);
  for (const e of settings.schedule.entries || []) {
    if (e.time !== hhmm) continue;
    const key = `${day} ${e.time} ${e.dialHz}`;
    if (scheduleDone.has(key)) continue;
    scheduleDone.add(key);
    setBand(Number(e.dialHz)).then((s) => moduleslog.log('ft8', 'config', `Schedule ${e.time} UTC: ${s}`))
      .catch((err) => moduleslog.log('ft8', 'error', `Schedule ${e.time} UTC: ${err.message}`));
  }
}
setInterval(scheduleTick, 15000);

// ---------------------------------------------------------------- radio (band buttons)
function hasSet(cc, cmd) { return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']); }
async function setBand(hz) {
  if (!(hz > 0)) throw new Error('no frequency');
  settings.dialHz = hz; saveSettings();
  if (!settings.radioId) return `${(hz / 1e6).toFixed(3)} MHz (no radio picked - tune it yourself)`;
  const prefix = await modulePrefix('radioControl');
  const [radios, profiles] = await Promise.all([getJson(`${OWN}${prefix}/radios`), getJson(`${OWN}${prefix}/catProfiles`)]);
  const radio = radios.find((r) => r.id === settings.radioId);
  if (!radio) throw new Error('that radio is no longer in Radio Control');
  if (!radio.connected) throw new Error(`${radio.name} is not connected in Radio Control`);
  const prof = profiles.find((p) => p.id === radio.catProfile);
  const cc = prof && prof.catCommands;
  if (!cc || !hasSet(cc, 'setFrequency')) throw new Error(`${radio.name} has no CAT frequency control`);
  const r = cc.setFrequencyRange;
  if (Array.isArray(r) && (hz < r[0] || hz > r[1])) throw new Error(`${radio.name} can't tune ${(hz / 1e6).toFixed(3)} MHz`);
  const role = cc.modeRoles && cc.modeRoles.data;
  const mode = role && cc.modeValues && cc.modeValues[role] !== undefined ? role : 'USB';
  const cat = (command, value) => getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/cat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value })
  }).catch((e) => { throw new Error(`${command}: ${e.message}`); });
  await cat('setFrequency', hz);
  if (hasSet(cc, 'setMode') && cc.modeValues && cc.modeValues[mode] !== undefined) await cat('setMode', mode);
  const summary = `${radio.name} tuned to ${(hz / 1e6).toFixed(3)} MHz ${mode}`;
  moduleslog.log('ft8', 'config', summary);
  return summary;
}

// ---------------------------------------------------------------- lifecycle
let running = false;
function applyAll() {
  if (running && settings.rxEnabled && settings.audioIn) {
    if (!rx || rxDevice !== settings.audioIn) startRx();
  } else stopRx();
  if (!running && txOn) halt();
}
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === 'ft8');
    const now = !!(me && me.running);
    if (running || now) await pollGps();
    if (now !== running) { running = now; applyAll(); }
  } catch (_) {}
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// ---------------------------------------------------------------- ADIF log
function adif(tag, v) { v = String(v == null ? '' : v); return v ? `<${tag}:${Buffer.byteLength(v, 'latin1')}>${v} ` : ''; }
function writeAdif(q) {
  const on = new Date(q.timeOn || Date.now()), off = new Date(q.timeOff || Date.now());
  const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, ''), hms = (d) => d.toISOString().slice(11, 19).replace(/:/g, '');
  const band = FREQUENCIES.find((f) => Math.abs(f.hz - settings.dialHz) < 500000);
  const rec = adif('CALL', q.call) + adif('GRIDSQUARE', q.grid || (knownGrids[q.call] && knownGrids[q.call].grid) || '') +
    adif('MODE', 'FT8') + adif('FREQ', (q.freq / 1e6).toFixed(6)) + adif('BAND', band ? band.band : '') +
    adif('QSO_DATE', ymd(on)) + adif('TIME_ON', hms(on)) + adif('QSO_DATE_OFF', ymd(off)) + adif('TIME_OFF', hms(off)) +
    adif('RST_SENT', q.rptSent == null ? '' : fmtRpt(q.rptSent)) + adif('RST_RCVD', q.rptRcvd == null ? '' : fmtRpt(q.rptRcvd)) +
    adif('COMMENT', q.comment || '') + adif('STATION_CALLSIGN', myCall()) + adif('MY_GRIDSQUARE', myGrid()) + '<EOR>\n';
  const head = fs.existsSync(ADIF_PATH) ? '' : `Ke5ucy's Allmap FT8 log\n<ADIF_VER:5>3.1.4 <PROGRAMID:15>Ke5ucy's Allmap <EOH>\n`;
  fs.appendFileSync(ADIF_PATH, head + rec);
  activitylog.log('ft8', 'log', `QSO logged: ${q.call}`);
}

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = merge(settings, b);
  next.callsign = String(next.callsign || '').toUpperCase().trim();
  next.gridManual = String(next.gridManual || '').toUpperCase().trim();
  if (next.gridManual && !/^[A-R]{2}[0-9]{2}([A-X]{2}([0-9]{2})?)?$/.test(next.gridManual)) return res.status(400).json({ error: 'grid square must be 4 or 6 characters: 2 letters A-R, 2 digits, then optionally 2 letters A-X' });
  next.cqMod = String(next.cqMod || '').toUpperCase().trim();
  if (next.cqMod && !/^(\d{3}|[A-Z]{1,4})$/.test(next.cqMod)) return res.status(400).json({ error: 'CQ modifier must be 1-4 letters (DX, POTA...) or 3 digits' });
  next.rxHz = Math.max(100, Math.min(3000, Math.round(Number(next.rxHz) || 1500)));
  next.txHz = Math.max(100, Math.min(3000, Math.round(Number(next.txHz) || 1500)));
  next.txLevel = Math.max(1, Math.min(100, Math.round(Number(next.txLevel) || 50)));
  next.watchdogMin = Math.max(0, Math.min(60, Math.round(Number(next.watchdogMin) || 0)));
  next.decodeLo = Math.max(100, Math.min(2900, Math.round(Number(next.decodeLo) || 200)));
  next.decodeHi = Math.max(next.decodeLo + 100, Math.min(4900, Math.round(Number(next.decodeHi) || 3000)));
  next.clock.driftMs = Math.max(-60000, Math.min(60000, Math.round(Number(next.clock.driftMs) || 0)));
  next.highlight = cleanHighlight(next.highlight);
  const changed = Object.keys(b).filter((k) => k !== 'ui');
  settings = next;
  saveSettings();
  if (b.clock && b.clock.driftMs !== undefined) { driftMma = null; driftN = 0; }
  if (b.txEnabled === false && txOn) halt();
  if (changed.length) moduleslog.log('ft8', 'config', `Settings changed: ${changed.join(', ')}`);
  applyAll();
  res.json(settings);
});
router.get('/frequencies', (req, res) => res.json(FREQUENCIES));
router.get('/devices', async (req, res) => { try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/radios', async (req, res) => {
  try {
    const prefix = await modulePrefix('radioControl');
    const list = await getJson(`${OWN}${prefix}/radios`);
    res.json(list.filter((r) => r.type === 'serial' || r.type === 'digirig').map((r) => ({ id: r.id, name: r.name, connected: r.connected, pttMethod: r.pttMethod })));
  } catch (e) { res.json([]); }
});
router.post('/band', async (req, res) => {
  try { res.json({ ok: true, summary: await setBand(Math.round(Number((req.body || {}).hz))) }); } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/status', (req, res) => {
  const recent = clockObs.filter((o) => Date.now() - o.t < 10 * 60000);
  const avgDt = recent.length ? recent.reduce((a, o) => a + o.dt, 0) / recent.length : null;
  const now = nowC(), slot = slotOf(now);
  res.json({
    running, myCall: myCall(), myGrid: myGrid(), gridFromGpsNow: !!(settings.gridFromGps && gps.ok), offline: isOffline(), version: VERSION,
    rx: { on: !!rx, device: rxDevice, error: rxError, level: Math.round(rxLevel * 10) / 10, peak: Math.round(rxPeak), decodes: decodeStats.count, lastDecodeMs: decodeStats.lastMs, queued: jobQueue.length },
    tx: { allowed: settings.txEnabled, on: txOn, busy: tx.busy, error: tx.error, last: tx.last, note: watchdogNote },
    clock: { driftMs: settings.clock.driftMs, avgDtSec: avgDt === null ? null : Math.round(avgDt * 100) / 100, samples: recent.length,
      gps: settings.clock.gpsSync ? (gps.timeAt && Date.now() - gps.timeAt < 30000 ? { offsetMs: gps.timeOffsetMs } : { offsetMs: null }) : null,
      utc: now, slot, slotPeriod: parityOf(slot), slotSec: Math.floor((now - slot) / 1000) },
    qso: { dx: qso.dx, dxGrid: qso.dxGrid, rptSent: qso.rptSent, rptRcvd: qso.rptRcvd, step: qso.step, txPeriod: qso.txPeriod, custom: qso.custom, messages: txMessages(), current: currentTx() },
    txNext: txCountdown(), logPending,
    alertSeq, dialHz: settings.dialHz, rxHz: settings.rxHz, txHz: settings.txHz,
    onAir: onAirNow()
  });
});
router.get('/alerts', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: alertSeq, alerts: alerts.filter((a) => a.seq > since) });
});
router.get('/waterfall', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  const rows = wfRows.filter((r) => r.seq > since).slice(-200);
  res.json({ seq: wfSeq, binHz: RATE / 2048, bins: WF_BINS, rows: rows.map((r) => r.row.toString('base64')) });
});
router.get('/decodes', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: decSeq, list: decodes.filter((d) => d.seq > since).slice(-600) });
});
router.get('/calls', (req, res) => {
  const now = Date.now(), out = [];
  for (const c of heard.values()) {
    const kg = knownGrids[c.call] || knownGrids[baseCall(c.call)];
    const grid = c.grid || (kg && kg.grid) || '';
    out.push(Object.assign({}, c, { grid, gridSource: c.grid ? 'heard' : kg ? kg.source : '', pos: grid ? gridCenter(grid.length >= 6 ? grid.slice(0, 6) : grid.slice(0, 4)) : null, ageSec: Math.round((now - c.utc) / 1000) }));
  }
  out.sort((a, b) => b.utc - a.utc);
  res.json(out);
});
// Start (or join) a QSO: { call } or { seq } (a decoded line, like double-clicking in WSJT-X), optional { step }
router.post('/call', (req, res) => {
  const b = req.body || {};
  if (!myCall()) return res.status(400).json({ error: 'set your callsign first (Station)' });
  let e = null;
  if (b.seq) e = decodes.find((d) => d.seq === Number(b.seq));
  const call = plain(b.call || (e && e.from) || '').toUpperCase();
  if (!call || call === '...') return res.status(400).json({ error: 'no callsign on that line' });
  if (isMe(call)) return res.status(400).json({ error: "that's you" });
  let step = Number(b.step) || 0;
  if (!step && e && e.toMe) { // they were already calling / answering me: pick up where they are
    if (e.grid && !e.token) step = 2; else if (e.report != null && e.token !== 'R') step = 3; else if (e.token === 'R') step = 4;
    else if (e.token === 'RRR' || e.token === 'RR73') step = 5; else step = 2;
  }
  startQso(call, { step: step || undefined, period: e ? e.period : undefined, snr: e ? e.snr : undefined, grid: e && e.grid });
  if (e && e.report != null && e.toMe) qso.rptRcvd = e.report;
  if (e && !settings.holdTxFreq && b.moveTx) { settings.txHz = e.freq; saveSettings(); }
  if (b.enable !== false) txOn = true;
  if (!settings.txEnabled) return res.json({ ok: true, note: 'Transmit allowed is off (Radio & audio) - nothing will be sent', qso });
  res.json({ ok: true, qso });
});
router.post('/cq', (req, res) => {
  if (!myCall()) return res.status(400).json({ error: 'set your callsign first (Station)' });
  qso = Object.assign(qso, { dx: '', dxGrid: '', rptSent: null, rptRcvd: null, step: 6, txPeriod: settings.txFirst ? 0 : 1, stepAt: Date.now(), timeOn: null, sent73: false, gotRR73: false, logged: false });
  txOn = true; watchdogNote = '';
  res.json({ ok: true });
});
// { step } pick the next message; { enable: true/false } Enable Tx; { custom } free text (sent as step 0);
// { txPeriod } 0/1; { dx, dxGrid, rptSent } edit the QSO
router.post('/tx', (req, res) => {
  const b = req.body || {};
  if (b.custom !== undefined) { const t = X.normalize(b.custom); try { if (t) X.encode(t, null); } catch (e) { return res.status(400).json({ error: e.message }); } qso.custom = t; }
  if (b.dx !== undefined) qso.dx = plain(String(b.dx)).toUpperCase().trim();
  if (b.dxGrid !== undefined) qso.dxGrid = String(b.dxGrid).toUpperCase().trim();
  if (b.rptSent !== undefined) qso.rptSent = Math.max(-50, Math.min(49, Math.round(Number(b.rptSent) || 0)));
  if (b.txPeriod !== undefined) qso.txPeriod = Number(b.txPeriod) ? 1 : 0;
  if (b.step !== undefined) { const s = Number(b.step); if (s >= 0 && s <= 6) { qso.step = s; qso.stepAt = Date.now(); } }
  if (b.enable !== undefined) { txOn = !!b.enable; if (txOn) { qso.stepAt = Date.now(); watchdogNote = ''; } }
  if (b.enable && !currentTx()) { txOn = false; return res.status(400).json({ error: qso.step === 0 ? 'type a free text message first' : 'no station to send to (DX call is empty)' }); }
  res.json({ ok: true, current: currentTx() });
});
router.post('/halt', (req, res) => { halt(); res.json({ ok: true }); });
router.post('/freq', (req, res) => { // { rxHz, txHz } from waterfall clicks
  const b = req.body || {};
  if (b.rxHz !== undefined) { settings.rxHz = Math.max(100, Math.min(3000, Math.round(Number(b.rxHz)))); if (!settings.holdTxFreq && b.txHz === undefined) settings.txHz = settings.rxHz; }
  if (b.txHz !== undefined) settings.txHz = Math.max(100, Math.min(3000, Math.round(Number(b.txHz))));
  saveSettings();
  res.json({ rxHz: settings.rxHz, txHz: settings.txHz });
});
router.post('/clear', (req, res) => {
  const what = (req.body || {}).what || 'all';
  if (what === 'band' || what === 'all') { for (const d of decodes) d.clearedBand = true; }
  if (what === 'rx' || what === 'all') { for (const d of decodes) d.clearedRx = true; }
  if (what === 'calls' || what === 'all') { heard.clear(); onAir.clear(); saveHeard(); }
  res.json({ ok: true });
});
router.post('/clock/gps', async (req, res) => {
  try {
    const prefix = await modulePrefix('gps');
    const t = await getJson(`${OWN}${prefix}/time`);
    if (!t.available) throw new Error('GPS has no time right now');
    settings.clock.driftMs = Math.round(t.offsetMs); saveSettings();
    driftMma = null; driftN = 0;
    moduleslog.log('ft8', 'config', `Clock set from GPS: ${settings.clock.driftMs} ms`);
    res.json({ ok: true, driftMs: settings.clock.driftMs });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/log', (req, res) => { // { call, grid, rptSent, rptRcvd, comment } or { pending: true }
  const b = req.body || {};
  if (b.pending) {
    if (!logPending) return res.status(404).json({ error: 'nothing waiting to be logged' });
    writeAdif(Object.assign(logPending, { comment: b.comment || '' })); logPending = null;
    return res.json({ ok: true });
  }
  const call = plain(b.call || '').toUpperCase();
  if (!call) return res.status(400).json({ error: 'callsign is required' });
  const h = heard.get(call);
  writeAdif({ call, grid: b.grid || (h && h.grid) || '', rptSent: b.rptSent != null ? b.rptSent : (h ? h.snr : null), rptRcvd: b.rptRcvd != null ? b.rptRcvd : null,
    timeOn: Date.now(), timeOff: Date.now(), freq: settings.dialHz + settings.txHz, comment: b.comment || '' });
  res.json({ ok: true });
});
router.delete('/log/pending', (req, res) => { logPending = null; res.json({ ok: true }); });
router.get('/known-grids', (req, res) => res.json(knownGrids));

module.exports = router;
