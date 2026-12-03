// JS8 module - our own JS8 (no JS8Call program needed): receive, decode all
// four speeds at once, the JS8Call protocol (heartbeats, ACKs, directed
// commands, relay, inbox), transmit through Radio Control, map data.
//
//   receive:  sound card (bin/aprsaudio.exe capture, 48 kHz) -> 12 kHz ->
//             UTC-aligned cycles per speed -> decoder worker thread
//             (lib/js8-modem.js, port of JS8Call's JS8.cpp) -> lib/varicode.js
//             -> lib/protocol.js (port of JS8Call's activity/command handling)
//   transmit: text -> frames (varicode) -> tones -> FSK audio, one frame per
//             cycle; PTT through Radio Control's HTTP API. Only when
//             "Transmit enabled" is on.
//
// Only active while the module is running in the Module Manager.
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const audio = require('./lib/audio');
const V = require('./lib/varicode');
const J = require('./lib/js8-modem');
const { fft } = require('./lib/fft');
const { Protocol, PRIORITY, PERIOD, RX_THRESHOLD, baseCall } = require('./lib/protocol');
const { isOffline } = require('../../offlinecheck');
const moduleslog = require('../../moduleslog');
const activitylog = require('../../activitylog');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const INBOX_PATH = path.join(DATA_DIR, 'inbox.json');
const GRIDS_PATH = path.join(DATA_DIR, 'known-grids.json');
const HEARD_PATH = path.join(DATA_DIR, 'heard.json'); // heard stations + heard me, kept across restarts
const ADIF_PATH = path.join(DATA_DIR, 'js8.adi');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const CAP_RATE = 48000, RATE = 12000, DECIM = 4;
const VERSION = '0.1';
const SPEEDS = { normal: 0, fast: 1, turbo: 2, slow: 4 };
const SPEED_NAME = { 0: 'normal', 1: 'fast', 2: 'turbo', 4: 'slow' };

// JS8Call's default JS8 dial frequencies (FrequencyList.cpp), USB.
const FREQUENCIES = [
  { band: '160m', hz: 1842000 }, { band: '80m', hz: 3578000 }, { band: '40m', hz: 7078000 }, { band: '30m', hz: 10130000 },
  { band: '20m', hz: 14078000 }, { band: '17m', hz: 18104000 }, { band: '15m', hz: 21078000 }, { band: '12m', hz: 24922000 },
  { band: '10m', hz: 28078000 }, { band: '6m', hz: 50318000 }, { band: '2m', hz: 144178000 }
];

const DEFAULTS = {
  callsign: '', gridManual: '', gridFromGps: true, info: '', status: '', groups: [],
  radioId: '', audioIn: '', audioOut: '', txLevel: 50, txEnabled: false, rxEnabled: true, txTimingMs: 0,
  dialHz: 7078000, offsetHz: 1500, txSpeed: 'normal',
  decodeSpeeds: { normal: true, fast: true, turbo: true, slow: true },
  autoreply: false, autoreplyConfirm: true, avoidAllcall: false, relayOff: false, callsignAgingMin: 0,
  autoWhitelist: [], autoBlacklist: [],
  heartbeat: { enabled: false, intervalMin: 30, ack: true, qsoPause: true, anywhere: false, blacklist: [] },
  eot: '♢',
  clock: { driftMs: 0, autoSync: false, gpsSync: false },
  schedule: { enabled: false, entries: [] }, // { time: 'HH:MM' (UTC), dialHz, speed }
  spotting: false,
  lookupGrids: true,
  logging: { all: true, adif: true },
  alerts: { directed: true, inbox: true, ack: true, cq: false, hb: false, call_new: false, sound: true },
  display: { show: true, labels: true, qsoLines: true, qsoLineMin: 10, relayPaths: true, txGlow: true, heardMeRing: true, heardMeColor: '#ff9a3c',
    gridOverlay: false, snrColors: true, stationAgeMin: 60, showSnr: true },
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
const js8Now = () => Date.now() + (settings.clock.driftMs || 0); // corrected UTC (ms)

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
  // deg2grid/grid2deg use JS8Call's convention: longitude positive WEST
  if (settings.gridFromGps && gps.ok) return V.deg2grid(-gps.lon, gps.lat).toUpperCase();
  return String(settings.gridManual || '').toUpperCase().trim();
}

// ---------------------------------------------------------------- known grids (offline store)
const knownGrids = loadJson(GRIDS_PATH, {}); // call -> { grid, source, t }
let gridsDirty = false;
function rememberGrid(call, grid, source) {
  call = String(call || '').toUpperCase(); grid = String(grid || '').trim().toUpperCase();
  if (!call || !/^[A-R]{2}[0-9]{2}([A-X]{2}([0-9]{2})?)?$/.test(grid)) return;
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

// ---------------------------------------------------------------- inbox
const inbox = loadJson(INBOX_PATH, { nextId: 1, list: [] });
function saveInbox() { fs.writeFileSync(INBOX_PATH, JSON.stringify(inbox, null, 2)); }
function inboxAdd(type, params) {
  const id = inbox.nextId++;
  inbox.list.push({ id, type, params: Object.assign({ UTC: Date.now() }, params), deliveredTo: [] });
  if (inbox.list.length > 1000) inbox.list.splice(0, inbox.list.length - 1000);
  saveInbox();
  return id;
}
function inboxNextIdFor(call) {
  for (const c of [call, baseCall(call)]) {
    const m = inbox.list.find((x) => x.type === 'STORE' && x.params.TO === c && String(x.params.TEXT || '').trim());
    if (m) return m.id;
  }
  return -1;
}
function inboxNextGroupIdFor(group, call) {
  const m = inbox.list.find((x) => x.type === 'STORE' && x.params.TO === group && !(x.deliveredTo || []).includes(call) && String(x.params.TEXT || '').trim());
  return m ? m.id : -1;
}

// ---------------------------------------------------------------- notifications / heard me / links
const alerts = []; let alertSeq = 0;
function notify(type, detail) {
  const on = settings.alerts[type];
  if (on === false || on === undefined) return;
  alerts.push({ seq: ++alertSeq, t: Date.now(), type, detail });
  if (alerts.length > 50) alerts.shift();
}
const heardMe = new Map(); // call -> { t, how }
const links = [];          // { from, to, t, relay: bool }
function addLink(from, to, relay) {
  if (!from || !to || from === to) return;
  links.push({ from, to, t: Date.now(), relay: !!relay });
  if (links.length > 500) links.splice(0, links.length - 500);
}
const rxText = []; let rxSeq = 0;   // lines for the RX text window
const directedLog = []; let dirSeq = 0;
const rawDecodes = []; let rawSeq = 0;
const clockObs = [];                 // recent decode DTs

let lastTxMessage = '';

const proto = new Protocol({
  settings: () => Object.assign({}, settings, { callsign: myCall(), selectedCall: selectedCall }),
  myGrid: () => myGrid(),
  macros: (t) => macros(t),
  rememberGrid: (c, g) => rememberGrid(c, g, 'heard'),
  notify,
  onCall: (d) => {
    heardDirty = true;
    if (!knownGrids[d.call] && !d.grid) lookupQueue.add(d.call);
  },
  onLink: (from, to) => addLink(from, to, false),
  onRelayPath: (calls) => { for (let i = 1; i < calls.length; i++) addLink(calls[i], calls[i - 1], true); },
  onRawDecode: (r) => {
    rawDecodes.push(Object.assign({ seq: ++rawSeq }, r));
    if (rawDecodes.length > 400) rawDecodes.splice(0, rawDecodes.length - 400);
    writeLine(`js8-all-${dayStamp()}.txt`, `${new Date(r.t).toISOString()} ${((r.dial + r.offset) / 1e6).toFixed(6)} ${SPEED_NAME[r.submode] || r.submode} ${r.snr} ${r.dt.toFixed(1)} ${r.offset} ${r.frame} ${r.bits} ${r.text}`);
  },
  onRxText: (l) => { rxText.push(Object.assign({ seq: ++rxSeq }, l)); if (rxText.length > 300) rxText.splice(0, rxText.length - 300); },
  onDirected: (d) => {
    directedLog.push(Object.assign({ seq: ++dirSeq }, d));
    if (directedLog.length > 300) directedLog.splice(0, directedLog.length - 300);
    writeLine(`js8-directed-${dayStamp()}.txt`, `${new Date(d.utc).toISOString()} ${((d.dial + d.offset) / 1e6).toFixed(6)} ${d.snr} ${d.display}`);
    if (d.toMe || d.isGroupCall) activitylog.log('js8', 'rx', d.display.trim());
  },
  onHeardMe: (call, how) => { heardMe.set(call, { t: Date.now(), how }); heardDirty = true; },
  lastTxMessage: () => lastTxMessage,
  inboxAdd, inboxNextIdFor, inboxNextGroupIdFor,
  inboxGet: (id) => inbox.list.find((x) => x.id === id) || null,
  inboxMarkDelivered: (id) => { const m = inbox.list.find((x) => x.id === id); if (m) { m.type = 'DELIVERED'; saveInbox(); } },
  inboxMarkGroupDelivered: (id, call) => { const m = inbox.list.find((x) => x.id === id); if (m) { (m.deliveredTo = m.deliveredTo || []).push(call); saveInbox(); } },
  sendHeartbeatAck: (to, snr, extra) => {
    const msg = `${to} HEARTBEAT SNR ${V.formatSNR(snr)} ${extra}`.trim();
    queueReply(PRIORITY.Low + 1, msg, settings.heartbeat.anywhere ? -1 : findFreeOffset(500, 1000, 50), null);
  },
  reply: (priority, text, cb) => queueReply(priority, text, -1, cb),
  spot: () => {} // PSKReporter / JS8NET spotting: not built yet (needs internet)
});
let selectedCall = '';

// Heard stations survive restarts: loaded here, written every 10 s when changed.
// Cleared only with the Clear heard stations button.
let heardDirty = false;
(() => {
  const h = loadJson(HEARD_PATH, null);
  if (!h) return;
  for (const d of h.calls || []) if (d && d.call) proto.callActivity.set(d.call, d);
  for (const [c, v] of h.heardMe || []) heardMe.set(c, v);
})();
function saveHeard() {
  heardDirty = false;
  const calls = [...proto.callActivity.values()].sort((a, b) => b.utc - a.utc).slice(0, 2000);
  fs.writeFile(HEARD_PATH, JSON.stringify({ calls, heardMe: [...heardMe] }), () => {});
}
setInterval(() => { if (heardDirty) saveHeard(); }, 10000);

// ---------------------------------------------------------------- on the air now
// Built from each frame as it decodes (the earliest a frame can be read is the
// end of its cycle). A transmission's first frame says who is sending and to
// whom; later frames at the same offset keep it going; the frame flagged last
// ends it. The map draws a moving line sender -> recipient, or a glow for CQ /
// @ALLCALL, until TX_TAIL_MS after the transmission ends.
const TX_TAIL_MS = 5000;
const onAir = new Map(); // id -> { from, to, glow, submode, offset, until }
let onAirSeq = 0;
function modeFor(d) { return J.MODES[d.mode] || Object.values(J.MODES).find((m) => m.id === d.submode); }
function trackOnAir(d, cycle) {
  const md = modeFor(d);
  if (!md || !cycle) return;
  let f;
  try { f = V.decodeFrame(d.frame, d.bits, d.submode); } catch (_) { return; }
  const offset = Math.trunc(d.freq);
  const range = RX_THRESHOLD[d.submode] || 10;
  const first = !!(d.bits & V.TX.First), last = !!(d.bits & V.TX.Last);
  let a = null;
  for (const x of onAir.values()) if (x.submode === d.submode && Math.abs(x.offset - offset) <= range) { a = x; break; }
  const real = (c) => (c && c !== '<....>' ? c : null);
  if (first || !a) {
    let from = null, to = null, glow = false;
    if (f.directed.length > 2) {
      from = real(f.directed[0]); to = real(f.directed[1]);
      if (to === '@ALLCALL' || f.directed[2] === ' CQ') glow = true;
    } else if (f.compound) {
      from = f.compound;
      if (f.isHeartbeat && f.isAlt) glow = true; // CQ
    } else if (first) {
      const m = /^([A-Z0-9/]+):\s/.exec(f.message || ''); // free text "CALL: ..."
      if (m) from = m[1];
    }
    if (!from && !to && !f.compound) return; // a later frame of a transmission we didn't catch the start of
    if (a && first) onAir.delete(a.id);
    a = { id: ++onAirSeq, from, to, glow, submode: d.submode, offset, until: 0 };
    onAir.set(a.id, a);
  } else if (f.compound && f.directed.length <= 2 && !f.isHeartbeat) {
    if (!a.from) a.from = f.compound; else if (!a.to) a.to = f.compound; // compound call frame of a directed message
  }
  a.offset = offset;
  // frame's end on the air, in PC time; not last = the next frame is on the air now
  const txEnd = cycle + md.txDuration * 1000 + d.dt * 1000 - (settings.clock.driftMs || 0);
  a.until = txEnd + (last ? 0 : md.NTXDUR * 1000) + TX_TAIL_MS;
}
function onAirNow() {
  const now = Date.now();
  const out = [];
  for (const [id, a] of onAir) {
    if (a.until <= now) { onAir.delete(id); continue; }
    if (a.from) out.push({ id: a.id, from: a.from, to: a.to, glow: a.glow, leftMs: a.until - now });
  }
  return out;
}

function macros(t) {
  return String(t)
    .replace(/<MYCALL>/g, myCall())
    .replace(/<MYGRID4>/g, myGrid().slice(0, 4))
    .replace(/<MYGRID12>/g, myGrid())
    .replace(/<MYIDLE>/g, String(Math.floor((Date.now() - lastUserActivity) / 60000)) + 'M')
    .replace(/<MYVERSION>/g, 'Ke5ucys-Allmap ' + VERSION);
}
let lastUserActivity = Date.now();

// ---------------------------------------------------------------- receive audio
const RING = RATE * 120;
const ring = new Float32Array(RING);
let sampleCount = 0;            // absolute index of the next 12 kHz sample
const t0Obs = [];               // { at, t0 } estimates of the PC time of sample 0
let t0 = null;
let rx = null, rxDevice = '', rxError = '', rxLevel = 0, rxPeak = 0;
// low-pass FIR for 48k -> 12k (cutoff 4.8 kHz, 63 taps, Hamming)
const FIR = (() => {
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
  // timing: PC time of sample 0 = arrival time - samples so far; the lowest
  // value over the last 10 s is the least delayed buffer
  const now = Date.now();
  const est = now - sampleCount * 1000 / RATE;
  t0Obs.push({ at: now, t0: est });
  while (t0Obs.length && now - t0Obs[0].at > 10000) t0Obs.shift();
  let m = Infinity; for (const o of t0Obs) if (o.t0 < m) m = o.t0;
  t0 = m;
}
function startRx() {
  stopRx();
  if (!settings.audioIn) return;
  rxDevice = settings.audioIn; rxError = '';
  sampleCount = 0; t0Obs.length = 0; t0 = null; firPos = 0; decimPhase = 0; firBuf.fill(0); wfFill = 0;
  lastDecoded.normal = lastDecoded.fast = lastDecoded.turbo = lastDecoded.slow = 0;
  rx = audio.capture(rxDevice, CAP_RATE, onAudio, (err) => {
    rx = null; rxError = err;
    moduleslog.log('js8', 'error', `Audio input "${rxDevice}": ${err}`);
    setTimeout(() => { if (running && settings.rxEnabled && !rx) startRx(); }, 5000);
  });
  moduleslog.log('js8', 'config', `Receiving on "${rxDevice}"`);
}
function stopRx() { if (rx) { rx.stop(); rx = null; } }

// waterfall rows (0-3000 Hz, 2048-pt FFT at 12 kHz = 5.86 Hz bins)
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
    const db = 10 * Math.log10(p + 1e-9);
    row[i] = Math.max(0, Math.min(255, Math.round((db - 60) * 3.2)));
  }
  wfRows.push({ seq: ++wfSeq, t: Date.now(), row });
  if (wfRows.length > 600) wfRows.shift();
}

// ---------------------------------------------------------------- decoding (cycles per speed)
const worker = new Worker(path.join(__dirname, 'lib', 'decoder-worker.js'));
let jobId = 0; const jobs = new Map(); const jobQueue = []; let workerBusy = false;
const lastDecoded = { normal: 0, fast: 0, turbo: 0, slow: 0 };
const decodeStats = { lastAt: 0, lastMs: 0, count: 0, busy: false };
worker.on('message', (r) => {
  workerBusy = false;
  const job = jobs.get(r.id); jobs.delete(r.id);
  decodeStats.lastAt = Date.now(); decodeStats.lastMs = r.ms;
  if (r.error) moduleslog.log('js8', 'error', `Decoder (${r.mode}): ${r.error}`);
  for (const d of r.decodes) {
    decodeStats.count++;
    clockObs.push({ t: Date.now(), dt: d.dt, submode: d.submode });
    trackOnAir(d, job && job.cycle);
    proto.onDecode(d, job ? job.dial : settings.dialHz);
  }
  while (clockObs.length > 200) clockObs.shift();
  if (r.decodes.length && settings.clock.autoSync && !settings.clock.gpsSync) autoSync(r.decodes);
  proto.process();
  runWorker();
});
worker.on('error', (e) => moduleslog.log('js8', 'error', `Decoder thread: ${e.message}`));
function runWorker() {
  if (workerBusy || !jobQueue.length) return;
  const job = jobQueue.shift();
  workerBusy = true;
  jobs.set(job.id, job);
  worker.postMessage({ id: job.id, mode: job.mode, samples: job.samples, nfa: 0, nfb: 5000, nfqso: settings.offsetHz }, [job.samples.buffer]);
}
// JS8Call-style auto sync: average the measured signal start offsets
let driftMma = null, driftN = 0;
function autoSync(decodes) {
  for (const d of decodes) {
    const obs = (settings.clock.driftMs || 0) - d.dt * 1000;
    if (driftMma === null) { driftMma = obs; driftN = 1; continue; }
    driftMma = ((driftN - 1) * driftMma + obs) / driftN;
    if (driftN < 60) driftN++;
  }
  settings.clock.driftMs = Math.round(driftMma);
  saveSettings();
}

function cycleTick() {
  if (!running || !rx || t0 === null) return;
  const now = js8Now();
  for (const [name, on] of Object.entries(settings.decodeSpeeds)) {
    if (!on) continue;
    const md = J.MODES[name];
    const P = md.NTXDUR * 1000;
    const cs = Math.floor(now / P) * P;
    if (cs <= lastDecoded[name]) continue;
    if (now < cs + md.framesNeeded * 1000 / RATE + 250) continue;
    lastDecoded[name] = cs;
    if (txWindowOverlaps(cs, cs + P)) continue; // we were transmitting
    // samples from the cycle start (corrected time -> PC time -> sample index)
    const startIdx = Math.round((cs - (settings.clock.driftMs || 0) - t0) * RATE / 1000);
    const n = md.framesNeeded;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const idx = startIdx + i;
      if (idx < 0 || idx >= sampleCount || idx < sampleCount - RING) continue;
      samples[i] = ring[idx % RING];
    }
    jobQueue.push({ id: ++jobId, mode: name, samples, dial: settings.dialHz, cycle: cs });
    if (jobQueue.length > 8) jobQueue.shift();
  }
  runWorker();
}
setInterval(cycleTick, 100);
setInterval(() => { if (running) proto.process(); }, 1000);

// ---------------------------------------------------------------- transmit
const txQueue = [];        // { id, priority, text, offset, callback, at }
let txFrames = [];         // frames left of the current message: [{ frame, bits }]
let txMsg = null;
const txWindows = [];      // [start, end] (corrected ms) of our transmissions
let tx = { busy: false, error: '', lastStart: 0, last: null, slotPc: 0 };
let txAbort = null; // the frame being keyed right now: { halted, cancelWait, stop } (HALT)
const pendingReplies = []; let pendingSeq = 0; // autoreplies waiting for confirmation
const drafts = [];                             // replies that were not sent (autoreply off)
let txIdSeq = 0;

function txWindowOverlaps(a, b) { return txWindows.some(([s, e]) => s < b && e > a); }
function findFreeOffset(fmin, fmax, bw) {
  const now = Date.now();
  const busy = [];
  for (const [off, act] of proto.bandActivity) if (act.length && now - act[act.length - 1].utc < 5 * 60000) busy.push(off);
  const free = [];
  for (let f = fmin; f + bw <= fmax; f += bw) if (!busy.some((o) => o > f - bw && o < f + bw)) free.push(f);
  if (!free.length) return fmin + Math.floor(Math.random() * ((fmax - fmin) / bw)) * bw;
  return free[Math.floor(Math.random() * free.length)];
}
function enqueue(priority, text, offset, callback) {
  const m = { id: ++txIdSeq, priority, text, offset, callback, at: Date.now() };
  txQueue.push(m);
  txQueue.sort((a, b) => b.priority - a.priority || a.at - b.at);
  return m;
}
function queueReply(priority, text, offset, callback) {
  if (!settings.autoreply) { drafts.push({ t: Date.now(), text }); if (drafts.length > 20) drafts.shift(); return; }
  if (!settings.txEnabled) { drafts.push({ t: Date.now(), text, note: 'transmit disabled' }); if (drafts.length > 20) drafts.shift(); return; }
  if (settings.autoreplyConfirm) {
    pendingReplies.push({ id: ++pendingSeq, t: Date.now(), priority, text, offset, callback });
    return;
  }
  enqueue(priority, text, offset, callback);
}
setInterval(() => { const now = Date.now(); for (let i = pendingReplies.length - 1; i >= 0; i--) if (now - pendingReplies[i].t > 90000) pendingReplies.splice(i, 1); }, 5000);

async function ptt(on) {
  if (!settings.radioId) return; // VOX
  const prefix = await modulePrefix('radioControl');
  await getJson(`${OWN}${prefix}/radios/${encodeURIComponent(settings.radioId)}/ptt`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: !!on })
  });
}

function startNextMessage() {
  if (txFrames.length || !txQueue.length) return;
  if (!settings.txEnabled) return;
  const head = txQueue[0];
  if (head.priority <= PRIORITY.Low && Date.now() - tx.lastStart <= 30000) return;
  txQueue.shift();
  const sub = SPEEDS[settings.txSpeed] || 0;
  const frames = V.buildMessageFrames(myCall(), myGrid().slice(0, 4), '', head.text, true, false, sub);
  if (!frames.length) { tx.error = `could not encode "${head.text}"`; return; }
  txMsg = Object.assign({}, head, { offsetHz: head.offset > 0 ? head.offset : settings.offsetHz, speed: settings.txSpeed, total: frames.length });
  txFrames = frames.map(([frame, bits]) => ({ frame, bits }));
  lastTxMessage = head.text;
  writeLine(`js8-tx-${dayStamp()}.txt`, `${new Date().toISOString()} ${head.text}`);
  activitylog.log('js8', 'tx', head.text);
}

let txTimer = null;
function txTick() {
  if (!running) return;
  startNextMessage();
  if (!txFrames.length || tx.busy) return;
  const md = J.MODES[txMsg.speed];
  const P = md.NTXDUR * 1000;
  const now = js8Now();
  const next = Math.ceil((now + 400) / P) * P; // next cycle start with time to key up
  if (next - now > 600) return;               // not yet
  const f = txFrames.shift();
  sendFrame(f, md, next).catch((e) => {
    txFrames = [];
    if (e.message === 'halted') { tx.error = ''; return; }
    tx.error = e.message; moduleslog.log('js8', 'error', `Transmit: ${e.message}`);
  });
}
async function sendFrame(f, md, slot) {
  tx.busy = true;
  const ctl = { halted: false, cancelWait: null, stop: null };
  txAbort = ctl;
  tx.slotPc = slot - (settings.clock.driftMs || 0) + (settings.txTimingMs || 0);
  const P = md.NTXDUR * 1000;
  txWindows.push([slot, slot + P]);
  while (txWindows.length > 20) txWindows.shift();
  try {
    if (!settings.txEnabled) throw new Error('transmit is disabled');
    if (!settings.audioOut) throw new Error('no output sound card selected');
    const tones = J.encode(f.bits, md.costas, f.frame);
    const amp = Math.max(1, Math.min(100, settings.txLevel)) / 100;
    const body = J.modulate(tones, txMsg.offsetHz, md, CAP_RATE, amp);
    const lead = Math.round(md.startDelayMs * CAP_RATE / 1000);
    const pcm = new Int16Array(lead + body.length);
    pcm.set(body, lead);
    const buf = Buffer.from(pcm.buffer);
    if (ctl.halted) throw new Error('halted');
    await ptt(true);
    // start playing at the cycle start (PC clock = corrected - drift)
    const wait = tx.slotPc - Date.now();
    if (wait > 0) await new Promise((r) => { const t = setTimeout(r, wait); ctl.cancelWait = () => { clearTimeout(t); r(); }; });
    if (ctl.halted) throw new Error('halted');
    tx.lastStart = Date.now();
    await audio.play(settings.audioOut, CAP_RATE, buf, pcm.length / CAP_RATE * 1000 + 5000, ctl);
    if (ctl.halted) throw new Error('halted');
    tx.last = Date.now(); tx.error = '';
  } finally {
    try { await ptt(false); } catch (e) { try { await ptt(false); } catch (e2) { moduleslog.log('js8', 'error', `PTT OFF failed: ${e2.message}`); } }
    tx.busy = false;
    txAbort = null;
    if (!txFrames.length && txMsg) { const cb = txMsg.callback; txMsg = null; if (cb) try { cb(); } catch (_) {} }
  }
}
setInterval(txTick, 100);

// What's about to go out, for the HALT bar: null when nothing will transmit.
// inMs = time until the radio keys (the cycle start the next frame goes in).
function txCountdown() {
  if (!settings.txEnabled || !running) return null;
  const left = txFrames.length, total = txMsg ? txMsg.total : 0;
  if (tx.busy) {
    const inMs = Math.max(0, tx.slotPc - Date.now());
    return { state: inMs > 0 ? 'waiting' : 'transmitting', inMs, text: txMsg ? txMsg.text : '', frame: total - left, total };
  }
  let speed, text, earliest = js8Now();
  if (left && txMsg) { speed = txMsg.speed; text = txMsg.text; }
  else if (txQueue.length) {
    speed = settings.txSpeed; text = txQueue[0].text;
    if (txQueue[0].priority <= PRIORITY.Low) earliest = Math.max(earliest, tx.lastStart + 30000 + (settings.clock.driftMs || 0));
  } else return null;
  const md = J.MODES[speed] || J.MODES.normal, P = md.NTXDUR * 1000;
  const slot = Math.ceil((earliest + 400) / P) * P;
  return { state: 'waiting', inMs: Math.max(0, slot - js8Now() + (settings.txTimingMs || 0)), text, frame: total ? total - left + 1 : 1, total: total || null };
}

// ---------------------------------------------------------------- heartbeat scheduling (JS8Call scheduleHeartbeat)
let nextHb = null, hbQueued = false;
function scheduleHeartbeat(first) {
  if (!settings.heartbeat.enabled) { nextHb = null; return; }
  const secs = Math.floor(js8Now() / 1000);
  const roundUp = Math.ceil(secs / 15) * 15;
  let t = roundUp + 1 + (first ? 0 : Math.max(1, settings.heartbeat.intervalMin) * 60);
  if (Math.random() < 0.25) t += 15;
  nextHb = t * 1000; hbQueued = false;
}
function hbTick() {
  if (!running || !settings.heartbeat.enabled || !settings.txEnabled) return;
  if (nextHb === null) scheduleHeartbeat(false);
  if (hbQueued || js8Now() < nextHb - 5000) return;
  const grid = myGrid().slice(0, 4);
  enqueue(PRIORITY.Low, `${myCall()}: HEARTBEAT ${grid}`.trim(), settings.heartbeat.anywhere ? -1 : findFreeOffset(500, 1000, 50), () => { hbQueued = false; scheduleHeartbeat(false); });
  hbQueued = true;
}
setInterval(hbTick, 1000);

// ---------------------------------------------------------------- frequency schedule
const scheduleDone = new Set();
function scheduleTick() {
  if (!running || !settings.schedule.enabled) return;
  const d = new Date(js8Now());
  const hhmm = `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  const day = d.toISOString().slice(0, 10);
  for (const e of settings.schedule.entries || []) {
    if (e.time !== hhmm) continue;
    const key = `${day} ${e.time} ${e.dialHz}`;
    if (scheduleDone.has(key)) continue;
    scheduleDone.add(key);
    if (e.speed && SPEEDS[e.speed] !== undefined) settings.txSpeed = e.speed;
    setBand(Number(e.dialHz)).then((s) => moduleslog.log('js8', 'config', `Schedule ${e.time} UTC: ${s}`))
      .catch((err) => moduleslog.log('js8', 'error', `Schedule ${e.time} UTC: ${err.message}`));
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
  // data mode: the profile's modeRoles.data (e.g. DIG / DATA-U), else USB
  const role = cc.modeRoles && cc.modeRoles.data;
  const mode = role && cc.modeValues && cc.modeValues[role] !== undefined ? role : 'USB';
  const cat = (command, value) => getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/cat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value })
  }).catch((e) => { throw new Error(`${command}: ${e.message}`); });
  await cat('setFrequency', hz);
  if (hasSet(cc, 'setMode') && cc.modeValues && cc.modeValues[mode] !== undefined) await cat('setMode', mode);
  const summary = `${radio.name} tuned to ${(hz / 1e6).toFixed(3)} MHz ${mode}`;
  moduleslog.log('js8', 'config', summary);
  return summary;
}

// ---------------------------------------------------------------- lifecycle
let running = false;
function applyAll() {
  if (running && settings.rxEnabled && settings.audioIn) {
    if (!rx || rxDevice !== settings.audioIn) startRx();
  } else stopRx();
  if (!running) { txQueue.length = 0; txFrames = []; }
}
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === 'js8');
    const now = !!(me && me.running);
    if (running || now) await pollGps();
    if (now !== running) { running = now; if (running) scheduleHeartbeat(true); applyAll(); }
  } catch (_) {}
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  const next = merge(settings, b);
  next.callsign = String(next.callsign || '').toUpperCase().trim();
  next.gridManual = String(next.gridManual || '').toUpperCase().trim();
  if (next.gridManual && !/^[A-R]{2}[0-9]{2}([A-X]{2}([0-9]{2})?)?$/.test(next.gridManual)) return res.status(400).json({ error: 'grid square must be 4 or 6 characters: 2 letters A-R, 2 digits, then optionally 2 letters A-X' });
  if (SPEEDS[next.txSpeed] === undefined) return res.status(400).json({ error: 'bad speed' });
  next.offsetHz = Math.max(200, Math.min(3000, Math.round(Number(next.offsetHz) || 1500)));
  next.txLevel = Math.max(1, Math.min(100, Math.round(Number(next.txLevel) || 50)));
  next.heartbeat.intervalMin = Math.max(1, Math.min(240, Math.round(Number(next.heartbeat.intervalMin) || 30)));
  next.clock.driftMs = Math.max(-60000, Math.min(60000, Math.round(Number(next.clock.driftMs) || 0)));
  for (const k of ['groups', 'autoWhitelist', 'autoBlacklist']) next[k] = (Array.isArray(next[k]) ? next[k] : String(next[k] || '').split(/[\s,]+/)).map((x) => String(x).toUpperCase().trim()).filter(Boolean);
  next.highlight = cleanHighlight(next.highlight);
  next.heartbeat.blacklist = (Array.isArray(next.heartbeat.blacklist) ? next.heartbeat.blacklist : String(next.heartbeat.blacklist || '').split(/[\s,]+/)).map((x) => String(x).toUpperCase().trim()).filter(Boolean);
  const changed = Object.keys(b).filter((k) => k !== 'ui');
  const hbChanged = b.heartbeat && (b.heartbeat.enabled !== undefined || b.heartbeat.intervalMin !== undefined);
  settings = next;
  saveSettings();
  if (b.clock && b.clock.driftMs !== undefined) { driftMma = null; driftN = 0; }
  if (hbChanged) scheduleHeartbeat(true);
  if (changed.length) { moduleslog.log('js8', 'config', `Settings changed: ${changed.join(', ')}`); lastUserActivity = Date.now(); }
  applyAll();
  res.json(settings);
});

router.get('/frequencies', (req, res) => res.json(FREQUENCIES));
router.get('/devices', async (req, res) => {
  try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/radios', async (req, res) => {
  try {
    const prefix = await modulePrefix('radioControl');
    const list = await getJson(`${OWN}${prefix}/radios`);
    res.json(list.filter((r) => r.type === 'serial' || r.type === 'digirig').map((r) => ({ id: r.id, name: r.name, connected: r.connected, pttMethod: r.pttMethod })));
  } catch (e) { res.json([]); }
});
router.post('/band', async (req, res) => {
  try { lastUserActivity = Date.now(); res.json({ ok: true, summary: await setBand(Math.round(Number((req.body || {}).hz))) }); } catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/status', (req, res) => {
  const recent = clockObs.filter((o) => Date.now() - o.t < 10 * 60000);
  const avgDt = recent.length ? recent.reduce((a, o) => a + o.dt, 0) / recent.length : null;
  res.json({
    running, myCall: myCall(), myGrid: myGrid(), gridFromGpsNow: !!(settings.gridFromGps && gps.ok), offline: isOffline(), version: VERSION,
    rx: { on: !!rx, device: rxDevice, error: rxError, level: Math.round(rxLevel * 10) / 10, peak: Math.round(rxPeak), decodes: decodeStats.count, lastDecodeMs: decodeStats.lastMs, queued: jobQueue.length },
    tx: { busy: tx.busy, error: tx.error, last: tx.last, enabled: settings.txEnabled, queue: txQueue.map((m) => ({ id: m.id, text: m.text, priority: m.priority })),
      current: txMsg ? { text: txMsg.text, left: txFrames.length, total: txMsg.total, speed: txMsg.speed } : null },
    clock: { driftMs: settings.clock.driftMs, avgDtSec: avgDt === null ? null : Math.round(avgDt * 100) / 100, samples: recent.length,
      gps: settings.clock.gpsSync ? (gps.timeAt && Date.now() - gps.timeAt < 30000 ? { offsetMs: gps.timeOffsetMs } : { offsetMs: null }) : null,
      utc: js8Now() },
    nextHeartbeat: settings.heartbeat.enabled ? nextHb : null,
    pending: pendingReplies.map((p) => ({ id: p.id, t: p.t, text: p.text })),
    drafts: drafts.slice(-5),
    txNext: txCountdown(),
    alertSeq, unread: inbox.list.filter((m) => m.type === 'UNREAD').length,
    dialHz: settings.dialHz, offsetHz: settings.offsetHz, selectedCall,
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
// Who is transmitting at a band activity offset: the heard station last seen
// there (same speed, within JS8Call's RX threshold), else the last "CALL:" in
// the text. Used so a band activity line can be right-clicked for messaging.
function callAtOffset(offset, last) {
  const range = RX_THRESHOLD[last.submode] || 10;
  let best = null;
  for (const d of proto.callActivity.values()) {
    if (d.through || d.submode !== last.submode || Math.abs(d.offset - offset) > range) continue;
    if (Math.abs(d.utc - last.utc) > 10 * 60000) continue;
    if (!best || Math.abs(d.utc - last.utc) < Math.abs(best.utc - last.utc)) best = d;
  }
  if (best) return best.call;
  const act = proto.bandActivity.get(offset) || [];
  for (let i = act.length - 1; i >= 0; i--) {
    const m = /(?:^|\s)([A-Z0-9]{1,4}\/)?([0-9A-Z]?[0-9A-Z][0-9][A-Z]{1,3})(\/[A-Z0-9]{1,4})?:\s/.exec(act[i].text || '');
    if (m) return (m[1] || '') + m[2] + (m[3] || '');
  }
  return '';
}
router.get('/activity', (req, res) => {
  const now = Date.now();
  const ageMin = Math.max(1, Number(req.query.ageMin) || 15);
  const out = [];
  for (const [offset, act] of proto.bandActivity) {
    if (!act.length || now - act[act.length - 1].utc > ageMin * 60000) continue;
    let text = '';
    for (const a of act) {
      if (a.isFirst && text) text += '  ';
      text += a.text;
    }
    const last = act[act.length - 1];
    out.push({ offset, utc: last.utc, snr: last.snr, submode: last.submode, text: text.slice(-220), call: callAtOffset(offset, last) });
  }
  out.sort((a, b) => a.offset - b.offset);
  res.json(out);
});
router.get('/calls', (req, res) => {
  const now = Date.now();
  const out = [];
  for (const d of proto.callActivity.values()) {
    const kg = knownGrids[d.call] || knownGrids[baseCall(d.call)];
    const grid = d.grid || (kg && kg.grid) || '';
    let pos = null;
    if (grid) { const p = V.grid2deg(grid.length >= 6 ? grid.slice(0, 6) : grid.slice(0, 4)); pos = { lat: p.lat, lon: -p.lon }; } // grid2deg is west-positive
    const hm = heardMe.get(d.call);
    out.push({ call: d.call, grid, gridSource: d.grid ? 'heard' : kg ? kg.source : '', snr: d.snr, utc: d.utc, offset: d.offset, dial: d.dial, submode: d.submode,
      tdrift: d.tdrift, ack: d.ackTimestamp || null, cq: d.cqTimestamp || null, through: d.through || '', heardMe: hm ? hm.t : (d.ackTimestamp || null), pos,
      ageSec: Math.round((now - d.utc) / 1000) });
  }
  out.sort((a, b) => b.utc - a.utc);
  res.json(out);
});
router.get('/links', (req, res) => {
  const min = Math.max(1, Number(req.query.min) || settings.display.qsoLineMin || 10);
  const now = Date.now();
  res.json(links.filter((l) => now - l.t < min * 60000));
});
router.get('/rx', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: rxSeq, lines: rxText.filter((l) => l.seq > since) });
});
router.get('/directed', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: dirSeq, list: directedLog.filter((l) => l.seq > since) });
});
router.get('/decodes', (req, res) => {
  const since = parseInt(req.query.since, 10) || 0;
  res.json({ seq: rawSeq, list: rawDecodes.filter((l) => l.seq > since).slice(-100) });
});

router.post('/select', (req, res) => {
  selectedCall = String((req.body || {}).call || '').toUpperCase().trim();
  const off = Number((req.body || {}).offset);
  if (Number.isFinite(off) && off >= 200 && off <= 3000) { settings.offsetHz = Math.round(off); saveSettings(); }
  lastUserActivity = Date.now();
  res.json({ selectedCall, offsetHz: settings.offsetHz });
});
// Send text; `to` (optional) is prepended like JS8Call's selected callsign.
router.post('/send', (req, res) => {
  const b = req.body || {};
  if (!myCall()) return res.status(400).json({ error: 'set your callsign first' });
  if (!settings.txEnabled) return res.status(400).json({ error: 'Transmit enabled is off' });
  let text = String(b.text || '').toUpperCase().replace(/\s+$/, '');
  const to = String(b.to || '').toUpperCase().trim();
  if (!text && !to) return res.status(400).json({ error: 'nothing to send' });
  if (to && !text.startsWith(to)) text = `${to}${text.startsWith(' ') || /^[?>]/.test(text) ? '' : ' '}${text}`;
  const sub = SPEEDS[settings.txSpeed] || 0;
  const frames = V.buildMessageFrames(myCall(), myGrid().slice(0, 4), '', text, true, false, sub);
  if (!frames.length) return res.status(400).json({ error: 'could not encode that text' });
  lastUserActivity = Date.now();
  const m = enqueue(PRIORITY.High, text, -1, null);
  res.json({ ok: true, id: m.id, frames: frames.length, preview: frames.map(([f, bt]) => V.decodeFrame(f, bt, sub).message).join('') });
});
router.post('/hb', (req, res) => {
  if (!myCall()) return res.status(400).json({ error: 'set your callsign first' });
  if (!settings.txEnabled) return res.status(400).json({ error: 'Transmit enabled is off' });
  const f = settings.offsetHz <= 1000 ? settings.offsetHz : settings.heartbeat.anywhere ? -1 : findFreeOffset(500, 1000, 50);
  const m = enqueue(PRIORITY.Low + 1, `${myCall()}: HEARTBEAT ${myGrid().slice(0, 4)}`.trim(), f, null);
  lastUserActivity = Date.now();
  res.json({ ok: true, id: m.id });
});
router.post('/cq', (req, res) => {
  if (!myCall()) return res.status(400).json({ error: 'set your callsign first' });
  if (!settings.txEnabled) return res.status(400).json({ error: 'Transmit enabled is off' });
  const m = enqueue(PRIORITY.High, `${myCall()}: @ALLCALL CQ CQ CQ ${myGrid().slice(0, 4)}`.trim(), -1, null);
  lastUserActivity = Date.now();
  res.json({ ok: true, id: m.id });
});
router.post('/halt', (req, res) => { // HALT: clear the queue and the rest of the message, and stop a frame on the air now
  txQueue.length = 0; txFrames = []; pendingReplies.length = 0;
  txMsg = null; // no "sent" callback for a halted message
  const a = txAbort;
  if (a) { a.halted = true; if (a.cancelWait) a.cancelWait(); if (a.stop) a.stop(); }
  activitylog.log('js8', 'tx', 'HALT');
  res.json({ ok: true });
});
router.delete('/queue/:id', (req, res) => {
  const i = txQueue.findIndex((m) => m.id === parseInt(req.params.id, 10));
  if (i >= 0) txQueue.splice(i, 1);
  res.json({ ok: true });
});
router.post('/pending/:id', (req, res) => {
  const i = pendingReplies.findIndex((p) => p.id === parseInt(req.params.id, 10));
  if (i < 0) return res.status(404).json({ error: 'that reply has expired' });
  const p = pendingReplies.splice(i, 1)[0];
  if (!settings.txEnabled) return res.status(400).json({ error: 'Transmit enabled is off' });
  enqueue(p.priority, p.text, p.offset, p.callback);
  res.json({ ok: true });
});
router.delete('/pending/:id', (req, res) => {
  const i = pendingReplies.findIndex((p) => p.id === parseInt(req.params.id, 10));
  if (i >= 0) pendingReplies.splice(i, 1);
  res.json({ ok: true });
});

router.get('/inbox', (req, res) => res.json(inbox.list.slice().reverse()));
router.post('/inbox/:id/read', (req, res) => {
  const m = inbox.list.find((x) => x.id === parseInt(req.params.id, 10));
  if (m && m.type === 'UNREAD') { m.type = 'READ'; saveInbox(); }
  res.json({ ok: true });
});
router.delete('/inbox/:id', (req, res) => {
  const i = inbox.list.findIndex((x) => x.id === parseInt(req.params.id, 10));
  if (i >= 0) { inbox.list.splice(i, 1); saveInbox(); }
  res.json({ ok: true });
});
// Store a message here for another station to pick up (JS8Call "store message").
router.post('/inbox/store', (req, res) => {
  const to = String((req.body || {}).to || '').toUpperCase().trim(), text = String((req.body || {}).text || '').toUpperCase().trim();
  if (!to || !text) return res.status(400).json({ error: 'to and text are required' });
  const id = inboxAdd('STORE', { FROM: myCall(), TO: to, TEXT: text });
  res.json({ ok: true, id });
});

router.post('/clear', (req, res) => {
  const what = (req.body || {}).what || 'all';
  if (what === 'all' || what === 'activity') proto.clearActivity();
  if (what === 'band') proto.bandActivity.clear(); // Band activity list only (heard stations stay)
  if (what === 'all' || what === 'rx') rxText.length = 0;
  if (what === 'all' || what === 'directed') directedLog.length = 0;
  if (what === 'all' || what === 'calls') {
    proto.callActivity.clear(); proto.heardOut.clear(); proto.heardIn.clear();
    links.length = 0; heardMe.clear(); onAir.clear(); saveHeard();
  }
  if (what === 'all') rawDecodes.length = 0;
  res.json({ ok: true });
});

router.post('/clock/gps', async (req, res) => { // one-shot set from GPS time
  try {
    const prefix = await modulePrefix('gps');
    const t = await getJson(`${OWN}${prefix}/time`);
    if (!t.available) throw new Error('GPS has no time right now');
    settings.clock.driftMs = Math.round(t.offsetMs); saveSettings();
    driftMma = null; driftN = 0;
    moduleslog.log('js8', 'config', `Clock set from GPS: ${settings.clock.driftMs} ms`);
    res.json({ ok: true, driftMs: settings.clock.driftMs });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ADIF QSO log
function adif(tag, v) { v = String(v == null ? '' : v); return v ? `<${tag}:${Buffer.byteLength(v, 'latin1')}>${v} ` : ''; }
router.post('/log', (req, res) => {
  const b = req.body || {};
  const call = String(b.call || '').toUpperCase().trim();
  if (!call) return res.status(400).json({ error: 'callsign is required' });
  const d = new Date();
  const cd = proto.callActivity.get(call);
  const freq = ((settings.dialHz + (cd ? cd.offset : settings.offsetHz)) / 1e6).toFixed(6);
  const rec = adif('CALL', call) + adif('GRIDSQUARE', b.grid || (cd && cd.grid) || (knownGrids[call] && knownGrids[call].grid) || '') +
    adif('MODE', 'MFSK') + adif('SUBMODE', 'JS8') + adif('FREQ', freq) +
    adif('QSO_DATE', d.toISOString().slice(0, 10).replace(/-/g, '')) + adif('TIME_ON', d.toISOString().slice(11, 19).replace(/:/g, '')) +
    adif('RST_SENT', b.rstSent || '') + adif('RST_RCVD', b.rstRcvd || (cd ? V.formatSNR(cd.snr) : '')) +
    adif('NAME', b.name || '') + adif('COMMENT', b.comment || '') + adif('STATION_CALLSIGN', myCall()) + adif('MY_GRIDSQUARE', myGrid()) + '<EOR>\n';
  const head = fs.existsSync(ADIF_PATH) ? '' : `Ke5ucy's Allmap JS8 log\n<ADIF_VER:5>3.1.4 <PROGRAMID:15>Ke5ucy's Allmap <EOH>\n`;
  fs.appendFileSync(ADIF_PATH, head + rec);
  activitylog.log('js8', 'log', `QSO logged: ${call}`);
  res.json({ ok: true });
});
router.get('/known-grids', (req, res) => res.json(knownGrids));

module.exports = router;
