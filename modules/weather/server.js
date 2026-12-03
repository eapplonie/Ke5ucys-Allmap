// Weather module - digital weather from radios, all decoded here (no outside
// decoder programs):
//   APRS weather stations  - read from the APRS module's API (not touched)
//   HF                     - Radiofax charts, SITOR-B and NAVTEX text, RTTY text
//                            from an SDR (IQ stream) or an HF rig (CAT + sound card)
//   FIS-B (978 MHz UAT)    - NEXRAD radar, METAR / TAF / PIREP / winds aloft and
//                            other text, from an SDR
//   Satellites             - Meteor-M LRPT pictures (137 MHz), recorded by itself
//                            on each pass (orbits from CelesTrak TLEs, SGP4 here)
// Radios come from Radio Control. A radio another module is using is busy -
// the user frees it there or picks another.
//
// Only active while the module is running in the Module Manager.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');
const { isOffline } = require('../../offlinecheck');
const audio = require('./lib/audio');
const dsp = require('./lib/dsp');
const rtltcp = require('./lib/rtltcp');
const { WefaxDecoder } = require('./lib/wefax');
const { FskDemod, RttyDecoder, SitorDecoder } = require('./lib/fsk');
const png = require('./lib/png');
const schedules = require('./lib/schedules');
const stations = require('./lib/stations');
const uat = require('./lib/uat');
const { FisbStore } = require('./lib/fisb');
const sgp4 = require('./lib/sgp4');
const lrpt = require('./lib/lrpt');

const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const PRODUCTS_PATH = path.join(DATA_DIR, 'products.json');
fs.mkdirSync(IMG_DIR, { recursive: true });
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const AUDIO_RATE = 12000;          // every HF decoder runs at 12 kHz
const SDR_RATE = 240000;           // SDR sample rate for HF
// Radio Control radio types that stream IQ (an SDR). FIS-B and satellites need
// one; HF takes one or a rig with a sound card. Add new SDR types here.
const SDR_TYPES = new Set(['rtl-sdr']);
const isSdr = (r) => SDR_TYPES.has(r.type);
const SDR_OFFSET = 25000;          // dial sits 25 kHz above the SDR's centre (keeps its DC spike out)
const log = (type, msg) => moduleslog.log('weather', type, msg);

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  aprs: { show: true, labels: true, maxAgeMin: 120 },
  hf: {
    enabled: false, radioId: '', audioIn: '', catTune: true,
    mode: 'wefax',               // wefax | sitor | navtex | rtty
    dialHz: 8680100,             // USB dial frequency
    station: 'NMC',              // fax: schedule station (names the charts)
    directSampling: 0,           // SDR on HF: 0 off, 1 I branch, 2 Q branch
    converterHz: 0,              // SDR behind an upconverter: its offset
    ioc: 576, lpm: 120, slantPpm: 0,
    rttyBaud: 50, rttyShift: 450, rttyReverse: false
  },
  fisb: { enabled: false, radioId: '', radar: true, conus: true, metars: true, labels: true, towers: false },
  sat: {
    enabled: false, radioId: '', minEl: 20, symRate: 72000,
    useGps: true, lat: null, lon: null,          // where you are: the GPS module, else these
    sats: { 'METEOR-M2 3': { on: true, mhz: 137.9 }, 'METEOR-M2 4': { on: true, mhz: 137.9 } }
  },
  ui: { collapsed: {} },        // panel sections folded shut
  keepDays: 14
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
function merge(base, add) {
  const out = Object.assign({}, base);
  for (const [k, v] of Object.entries(add || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  return out;
}
let settings = merge(DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

// ---------------------------------------------------------------- products (charts + text)
let products = Object.assign({ images: [], bulletins: [] }, loadJson(PRODUCTS_PATH, {}));
let productsDirty = false;
function saveProducts() { productsDirty = true; }
setInterval(() => { if (productsDirty) { productsDirty = false; fs.writeFile(PRODUCTS_PATH, JSON.stringify(products), () => {}); } }, 5000);
function prune() {
  const cutoff = Date.now() - settings.keepDays * 86400000;
  products.images = products.images.filter((im) => {
    if (im.ended >= cutoff) return true;
    fs.unlink(path.join(IMG_DIR, im.id + '.png'), () => {});
    fs.unlink(path.join(IMG_DIR, im.id + '.thumb.png'), () => {});
    (im.channels || []).forEach((c) => fs.unlink(path.join(IMG_DIR, im.id + '-' + c + '.png'), () => {}));
    return false;
  });
  products.bulletins = products.bulletins.filter((b) => b.ended >= cutoff);
  saveProducts();
}
setInterval(prune, 3600000);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ---------------------------------------------------------------- helpers
async function getJson(url, opts) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(8000) }, opts));
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
  return body;
}
async function moduleRunning(id) {
  const mods = await getJson(`${OWN}/api/modules`);
  const m = mods.find((x) => x.id === id);
  return m && m.running ? (m.routePrefix || `/api/modules/${id}`) : null;
}
async function rcRadios() {
  const prefix = await moduleRunning('radioControl');
  if (!prefix) throw new Error('Radio Control is not running');
  return { prefix, radios: await getJson(`${OWN}${prefix}/radios`) };
}
function hasSet(cc, cmd) { return typeof cc[cmd + 'Template'] === 'string' || Array.isArray(cc[cmd + 'BytesTemplate']); }
// Tunes an HF rig through Radio Control's CAT: frequency, then USB.
async function catTune(radio, prefix, hz) {
  const profiles = await getJson(`${OWN}${prefix}/catProfiles`);
  const prof = profiles.find((p) => p.id === radio.catProfile);
  const cc = prof && prof.catCommands;
  if (!cc || !hasSet(cc, 'setFrequency')) throw new Error(`${radio.name} has no CAT frequency control`);
  const cat = (command, value) => getJson(`${OWN}${prefix}/radios/${encodeURIComponent(radio.id)}/cat`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command, value })
  });
  await cat('setFrequency', hz);
  if (hasSet(cc, 'setMode') && cc.modeValues && cc.modeValues.USB !== undefined) await cat('setMode', 'USB');
}
const khz = (hz) => (hz / 1000).toFixed(1).replace(/\.0$/, '');
const hhmm = (d) => String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0');

// ---------------------------------------------------------------- fax schedules
let faxSchedules = schedules.loadAll(DATA_DIR);
let schedRefreshedAt = loadJson(path.join(DATA_DIR, 'schedules', 'refreshed.json'), { at: 0 }).at;
async function maybeRefreshSchedules() {
  if (isOffline() || Date.now() - schedRefreshedAt < 7 * 86400000) return;
  schedRefreshedAt = Date.now();
  const n = await schedules.refresh(DATA_DIR);
  fs.writeFile(path.join(DATA_DIR, 'schedules', 'refreshed.json'), JSON.stringify({ at: schedRefreshedAt }), () => {});
  if (n) { faxSchedules = schedules.loadAll(DATA_DIR); log('config', `Radiofax schedules updated from NWS (${n} files)`); }
}
// The schedule station a dial frequency belongs to (within 2 kHz).
function faxStationFor(dialHz) {
  for (const s of Object.values(faxSchedules)) if (s.freqs.some((f) => Math.abs(f.dialHz - dialHz) <= 2000)) return s;
  return faxSchedules[settings.hf.station] || null;
}
function sitorStationFor(dialHz, when) {
  const t = when.getUTCHours() * 60 + when.getUTCMinutes();
  let best = null;
  for (const s of stations.SITOR) {
    if (!s.khz.some((k) => Math.abs((k - 1.7) * 1000 - dialHz) <= 2000)) continue;
    for (const tt of s.times) {
      let d = Math.abs(t - (+tt.slice(0, 2) * 60 + +tt.slice(2))); d = Math.min(d, 1440 - d);
      if (d <= 20 && (!best || d < best.d)) best = { d, s };
    }
  }
  return best && best.s;
}

// ---------------------------------------------------------------- HF receiver
const hf = {
  state: 'off', msg: '', radioName: '', input: '', level: 0,
  conn: null, cap: null, retry: null, usb: null, dec4: null,
  fax: null, demod: null, text: null, live: '', faxLines: [], faxWidth: 0,
  bulletin: null, bulletinTimer: null, sync: false
};
function hfStatus(state, msg) {
  if (hf.state !== state || hf.msg !== msg) { hf.state = state; hf.msg = msg; }
}
function hfStop() {
  if (hf.retry) { clearTimeout(hf.retry); hf.retry = null; }
  if (hf.conn) { hf.conn.close(); hf.conn = null; }
  if (hf.cap) { hf.cap.stop(); hf.cap = null; }
  if (hf.fax && hf.fax.state === 'picture') hf.fax.stopNow();
  closeBulletin();
  hf.fax = hf.demod = hf.text = hf.usb = hf.dec4 = null;
  hf.faxLines = []; hf.sync = false;
  hfStatus('off', '');
}
function hfRetry(ms) {
  if (hf.retry) clearTimeout(hf.retry);
  hf.retry = setTimeout(() => { hf.retry = null; hfStart(); }, ms);
}

function makeDecoders() {
  const s = settings.hf;
  hf.fax = hf.demod = hf.text = null;
  hf.live = '';
  if (s.mode === 'wefax') {
    hf.fax = new WefaxDecoder({ rate: AUDIO_RATE, ioc: s.ioc, lpm: s.lpm, slantPpm: s.slantPpm }, {
      onStatus: (t) => { hf.faxMsg = t; },
      onStart: (m) => { hf.faxLines = []; hf.faxWidth = m.width; hf.faxStarted = m.started; },
      onLine: (px) => { hf.faxLines.push(px); },
      onDone: (img) => { saveFax(img); hf.faxLines = []; }
    });
  } else if (s.mode === 'rtty') {
    hf.demod = new FskDemod({ rate: AUDIO_RATE, shift: s.rttyShift, baud: s.rttyBaud, center: 1700 });
    hf.text = new RttyDecoder({ rate: hf.demod.outRate, baud: s.rttyBaud, reverse: s.rttyReverse }, gotChar);
  } else {
    hf.demod = new FskDemod({ rate: AUDIO_RATE, shift: 170, baud: 100, center: 1700 });
    hf.text = new SitorDecoder({ rate: hf.demod.outRate }, gotChar, (on) => { hf.sync = on; });
  }
}

// One block of 12 kHz USB audio into whichever decoder is on.
function feed(a) {
  let pk = 0;
  for (let i = 0; i < a.length; i++) pk = Math.max(pk, Math.abs(a[i]));
  hf.level = hf.level * 0.8 + pk * 0.2;
  if (hf.fax) hf.fax.process(a);
  else if (hf.demod) hf.text.process(hf.demod.process(a));
}

async function hfStart() {
  hfStop();
  const s = settings.hf;
  if (!running || !s.enabled) return;
  if (!s.radioId) return hfStatus('setup', 'Pick a radio');
  let rc;
  try { rc = await rcRadios(); } catch (e) { hfStatus('waiting', e.message); return hfRetry(10000); }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) return hfStatus('setup', 'That radio is no longer in Radio Control - pick another');
  hf.radioName = radio.name;
  makeDecoders();
  if (isSdr(radio)) {
    if (!radio.connected || !radio.port) { hfStatus('waiting', `${radio.name} is not connected in Radio Control`); return hfRetry(10000); }
    hf.input = 'sdr';
    const centre = s.dialHz - SDR_OFFSET;
    hf.usb = new dsp.UsbFromIq(SDR_RATE, SDR_OFFSET, AUDIO_RATE);
    hfStatus('starting', `Opening ${radio.name}`);
    hf.conn = rtltcp.open({ port: radio.port, freqHz: centre + (s.converterHz || 0), rateHz: SDR_RATE, directSampling: s.directSampling || 0 }, {
      onFlowing: () => hfStatus('running', ''),
      onData: (u8) => feed(hf.usb.process(u8)),
      onBusy: () => { hf.conn = null; hfStatus('busy', `${radio.name} is in use by another module or program - free it there or pick another radio`); hfRetry(15000); },
      onDead: (why) => { hf.conn = null; hfStatus('waiting', `${radio.name}: ${why}`); hfRetry(10000); }
    });
    return;
  }
  // HF rig (CAT through Radio Control) or a plain sound-card radio: audio in
  hf.input = 'audio';
  // A bare number is a list position saved by an earlier version: turn it into
  // the sound card at that position (the one that was picked) and keep that.
  if (/^\d+$/.test(s.audioIn || '')) {
    try {
      const devs = await audio.listDevices();
      const d = (devs.in || [])[+s.audioIn];
      s.audioIn = d ? d.name : '';
      saveSettings();
      if (d) log('config', `HF: sound card set to "${d.name}"`);
    } catch (_) { s.audioIn = ''; }
  }
  if (!s.audioIn) return hfStatus('setup', 'Pick the sound card the radio\'s audio comes in on');
  if ((radio.type === 'serial' || radio.type === 'digirig') && s.catTune) {
    if (!radio.connected) { hfStatus('waiting', `${radio.name} is not connected in Radio Control`); return hfRetry(10000); }
    try { await catTune(radio, rc.prefix, s.dialHz); } catch (e) {
      // right after Allmap starts, Radio Control lists the radio before it has
      // opened its port again: wait a few seconds rather than call it an error
      if (/not connected/i.test(e.message)) { hfStatus('waiting', `Waiting for Radio Control to open ${radio.name}`); return hfRetry(5000); }
      hfStatus('error', `Tuning ${radio.name}: ${e.message}`); return hfRetry(30000);
    }
  }
  const CAP = 48000;
  hf.dec4 = new dsp.Decimator(CAP / AUDIO_RATE);
  hf.cap = audio.capture(s.audioIn, CAP, (buf) => feed(hf.dec4.process(dsp.pcm16ToFloat(buf))), (err) => {
    hf.cap = null; hfStatus('error', `Sound card: ${err}`); hfRetry(10000);
  });
  hfStatus('running', '');
}

// ---- text: live tail + bulletins
function gotChar(c) {
  if (c === '\r') return;
  hf.live = (hf.live + c).slice(-4000);
  if (!hf.bulletin) openBulletin();
  const b = hf.bulletin;
  b.text += c;
  b.lastChar = Date.now();
  if (settings.hf.mode === 'navtex') {
    // ZCZC B1B2B3B4 ... NNNN
    const z = b.text.lastIndexOf('ZCZC');
    if (z > 0 && !b.header) { b.text = b.text.slice(z); }   // a new message: drop what came before it
    const m = /ZCZC\s?([A-Z])([A-Z])(\d\d)/.exec(b.text);
    if (m && !b.header) {
      b.header = m[1] + m[2] + m[3];
      const st = stations.NAVTEX.find((x) => x.id === m[1]);
      b.station = st ? st.name : `station ${m[1]}`;
      b.subject = stations.NAVTEX_SUBJECT[m[2]] || `subject ${m[2]}`;
      b.title = `${b.subject} ${m[3]} - ${b.station} (${m[1]})`;
    }
    if (/NNNN\s*$/.test(b.text)) closeBulletin();
  }
}
function openBulletin() {
  const s = settings.hf, now = new Date();
  const b = { id: newId(), kind: s.mode, freqHz: s.dialHz, started: now.getTime(), text: '', lastChar: now.getTime() };
  if (s.mode === 'sitor') { const st = sitorStationFor(s.dialHz, now); b.station = st ? `${st.name} (${st.call})` : ''; b.title = `High seas text ${b.station ? '- ' + b.station : khz(s.dialHz) + ' kHz'}`; }
  if (s.mode === 'rtty') b.title = `RTTY ${khz(s.dialHz)} kHz`;
  if (s.mode === 'navtex') b.title = `NAVTEX ${khz(s.dialHz)} kHz`;
  hf.bulletin = b;
}
function closeBulletin() {
  const b = hf.bulletin;
  hf.bulletin = null;
  if (!b) return;
  const text = b.text.replace(/_{3,}/g, '___').trim();
  if (text.replace(/[_\s]/g, '').length < 20) return;   // noise, not a message
  products.bulletins.push({ id: b.id, kind: b.kind, title: b.title, station: b.station || '', freqHz: b.freqHz, started: b.started, ended: Date.now(), text });
  if (products.bulletins.length > 2000) products.bulletins.splice(0, products.bulletins.length - 2000);
  saveProducts();
  log('config', `Received: ${b.title || b.kind}`);
}
// text modes: a bulletin ends after 60 s with no characters
setInterval(() => { if (hf.bulletin && Date.now() - hf.bulletin.lastChar > 60000) closeBulletin(); }, 5000);

// ---- fax: save a finished chart
function saveFax(img) {
  const id = newId();
  const started = new Date(img.started);
  const sched = faxStationFor(settings.hf.dialHz);
  const item = sched ? schedules.matchItem(sched, started) : null;
  const meta = {
    id, kind: 'wefax', width: img.width, height: img.height, started: img.started, ended: img.ended, freqHz: settings.hf.dialHz,
    station: sched ? `${sched.name.split(',')[0]} (${sched.call})` : '',
    title: item ? item.title : `Radiofax ${khz(settings.hf.dialHz)} kHz ${hhmm(started)}Z`,
    valid: item && item.valid || '', area: item && item.area && sched.areas[item.area] ? Object.assign({ id: item.area }, sched.areas[item.area]) : null
  };
  const th = png.shrink(img.width, img.height, img.pixels, 6);
  fs.writeFile(path.join(IMG_DIR, id + '.thumb.png'), png.encode(th.width, th.height, th.pixels), () => {});
  hf.lastFax = { id, title: meta.title, started: img.started };
  fs.writeFile(path.join(IMG_DIR, id + '.png'), png.encode(img.width, img.height, img.pixels), (err) => {
    if (err) return log('error', `Saving chart: ${err.message}`);
    products.images.push(meta);
    saveProducts();
    log('config', `Chart received: ${meta.title}${meta.station ? ' - ' + meta.station : ''}`);
  });
}

// ---------------------------------------------------------------- FIS-B receiver (978 MHz)
const fisbStore = new FisbStore(path.join(DATA_DIR, 'fisb.json'));
const fisb = { state: 'off', msg: '', radioName: '', conn: null, rx: null, retry: null, frameTimes: [] };
function fisbStop() {
  if (fisb.retry) { clearTimeout(fisb.retry); fisb.retry = null; }
  if (fisb.conn) { fisb.conn.close(); fisb.conn = null; }
  fisb.rx = null; fisb.state = 'off'; fisb.msg = '';
}
function fisbRetry(ms) { if (fisb.retry) clearTimeout(fisb.retry); fisb.retry = setTimeout(() => { fisb.retry = null; fisbStart(); }, ms); }
async function fisbStart() {
  fisbStop();
  const s = settings.fisb;
  if (!running || !s.enabled) return;
  if (!s.radioId) { fisb.state = 'setup'; fisb.msg = 'Pick a radio'; return; }
  let rc;
  try { rc = await rcRadios(); } catch (e) { fisb.state = 'waiting'; fisb.msg = e.message; return fisbRetry(10000); }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) { fisb.state = 'setup'; fisb.msg = 'That radio is no longer in Radio Control - pick another'; return; }
  if (!isSdr(radio)) { fisb.state = 'setup'; fisb.msg = 'FIS-B needs an SDR'; return; }
  fisb.radioName = radio.name;
  if (!radio.connected || !radio.port) { fisb.state = 'waiting'; fisb.msg = radio.name + ' is not connected in Radio Control'; return fisbRetry(10000); }
  fisb.state = 'starting'; fisb.msg = 'Opening ' + radio.name;
  fisb.rx = new uat.UatReceiver((data) => {
    fisb.frameTimes.push(Date.now());
    try { fisbStore.frame(data); } catch (e) { log('error', 'FIS-B frame: ' + e.message); }
  });
  fisb.conn = rtltcp.open({ port: radio.port, freqHz: uat.FREQ, rateHz: uat.SAMPLE_RATE }, {
    onFlowing: () => { fisb.state = 'running'; fisb.msg = ''; },
    onData: (u8) => { if (fisb.rx) fisb.rx.process(u8); },
    onBusy: () => { fisb.conn = null; fisb.state = 'busy'; fisb.msg = radio.name + ' is in use by another module or program (ADS-B 978?) - free it there or pick another radio'; fisbRetry(15000); },
    onDead: (why) => { fisb.conn = null; fisb.state = 'waiting'; fisb.msg = radio.name + ': ' + why; fisbRetry(10000); }
  });
}
setInterval(() => {
  fisbStore.expire();
  const cut = Date.now() - 60000;
  while (fisb.frameTimes.length && fisb.frameTimes[0] < cut) fisb.frameTimes.shift();
}, 10000);
setInterval(() => { if (running && fisbStore.reports.size) fisbStore.save(); }, 60000);

// ---------------------------------------------------------------- satellites (Meteor-M LRPT)
const TLE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=weather&FORMAT=tle';
const TLE_PATH = path.join(DATA_DIR, 'tle.txt');
let tles = {};            // name -> { l1, l2 }
let tleAt = 0;
function loadTles() {
  try {
    const st = fs.statSync(TLE_PATH); tleAt = st.mtimeMs;
    const lines = fs.readFileSync(TLE_PATH, 'utf8').replace(/\r/g, '').split('\n');
    const out = {};
    for (let i = 0; i + 2 < lines.length; i++) {
      if (lines[i + 1].startsWith('1 ') && lines[i + 2].startsWith('2 ') && !lines[i].startsWith('1 ') && !lines[i].startsWith('2 ')) { out[lines[i].trim()] = { l1: lines[i + 1], l2: lines[i + 2] }; i += 2; }
    }
    tles = out;
  } catch (_) { tles = {}; }
}
loadTles();
async function maybeRefreshTles(force) {
  if (isOffline() || (!force && Date.now() - tleAt < 86400000)) return;
  try {
    const r = await fetch(TLE_URL, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const text = await r.text();
    if (!/^1 \d{5}/m.test(text)) throw new Error('not TLE data');
    fs.writeFileSync(TLE_PATH, text);
    loadTles();
    passCache = null;
    log('config', 'Satellite orbits (TLEs) updated from CelesTrak');
  } catch (e) { log('error', 'Satellite orbits: ' + e.message); tleAt = Date.now() - 86400000 + 3600000; }  // try again in an hour
}

// where we are: GPS module (live fix, else its last known), else the panel's lat/lon
const obsState = { obs: null, from: '' };
async function updateObserver() {
  const s = settings.sat;
  if (s.useGps) {
    try {
      const prefix = await moduleRunning('gps');
      if (prefix) {
        const st = await getJson(`${OWN}${prefix}/status`);
        if (st.hasFix && typeof st.lat === 'number') { obsState.obs = { lat: st.lat, lon: st.lon, altKm: (st.altitude || 0) / 1000 }; obsState.from = 'GPS'; return; }
        const lk = await getJson(`${OWN}${prefix}/last-known`);
        if (typeof lk.lat === 'number') { obsState.obs = { lat: lk.lat, lon: lk.lon, altKm: (lk.altitude || 0) / 1000 }; obsState.from = 'GPS (last known)'; return; }
      }
    } catch (_) {}
  }
  if (typeof s.lat === 'number' && typeof s.lon === 'number') { obsState.obs = { lat: s.lat, lon: s.lon, altKm: 0 }; obsState.from = 'set in the panel'; return; }
  obsState.obs = null; obsState.from = '';
}

let passCache = null;    // { at, obsKey, list }
function upcomingPasses() {
  const o = obsState.obs;
  if (!o) return [];
  const key = o.lat.toFixed(2) + ',' + o.lon.toFixed(2) + ',' + settings.sat.minEl + ',' + Object.keys(tles).length;
  if (passCache && passCache.key === key && Date.now() - passCache.at < 600000) return passCache.list.filter((p) => p.los > Date.now());
  const list = [];
  for (const [name, cfg] of Object.entries(settings.sat.sats)) {
    const t = tles[name];
    if (!t || !cfg.on) continue;
    try {
      const sat = sgp4.parseTle(name, t.l1, t.l2);
      for (const p of sgp4.passes(sat, o, new Date(Date.now() - 1200000), 26, settings.sat.minEl)) list.push(Object.assign({ name, mhz: cfg.mhz }, p));
    } catch (_) {}
  }
  list.sort((a, b) => a.aos - b.aos);
  passCache = { at: Date.now(), key, list };
  return list.filter((p) => p.los > Date.now());
}

const satRx = { state: 'off', msg: '', conn: null, demod: null, framer: null, image: null, pass: null, until: 0, retry: null, frames: 0 };
function satStatus(state, msg) { satRx.state = state; satRx.msg = msg; }
function satStopRecording(save) {
  if (satRx.conn) { satRx.conn.close(); satRx.conn = null; }
  const img = satRx.image, pass = satRx.pass, framer = satRx.framer;
  satRx.demod = satRx.framer = satRx.image = null;
  if (save && img) saveSatImage(img, pass, framer);
  satRx.pass = null; satRx.until = 0;
}
async function satRecord(pass, untilMs) {
  const s = settings.sat;
  let rc;
  try { rc = await rcRadios(); } catch (e) { satStatus('waiting', e.message); return false; }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) { satStatus('setup', 'Pick a radio'); return false; }
  if (!isSdr(radio)) { satStatus('setup', 'Satellites need an SDR'); return false; }
  if (!radio.connected || !radio.port) { satStatus('waiting', radio.name + ' is not connected in Radio Control'); return false; }
  const RATE = 1024000, OFFSET = 150000;
  const fHz = Math.round(pass.mhz * 1e6);
  satRx.pass = pass; satRx.until = untilMs; satRx.frames = 0;
  satRx.image = new lrpt.MsuMrImage();
  const pp = new lrpt.PacketParser((pk) => { if (satRx.image) satRx.image.packet(pk); });
  satRx.framer = new lrpt.LrptFramer((v) => { satRx.frames++; pp.vcdu(v); });
  satRx.demod = new lrpt.QpskDemod(RATE, OFFSET, s.symRate, (sym) => { if (satRx.framer) satRx.framer.push(sym); });
  satStatus('recording', 'Recording ' + pass.name + ' on ' + radio.name);
  satRx.conn = rtltcp.open({ port: radio.port, freqHz: fHz - OFFSET, rateHz: RATE }, {
    onData: (u8) => { if (satRx.demod) satRx.demod.process(u8); },
    onBusy: () => { satRx.conn = null; satStatus('busy', radio.name + ' is in use by another module or program - free it there for the pass'); },
    onDead: (why) => { satRx.conn = null; satStatus('waiting', radio.name + ': ' + why); }
  });
  log('config', 'Satellite: recording ' + pass.name + ' (' + pass.mhz + ' MHz), max elevation ' + Math.round(pass.maxEl) + ' deg');
  return true;
}
function saveSatImage(img, pass, framer) {
  const r = img.result();
  if (!r || r.height < 16) { log('config', 'Satellite: ' + (pass ? pass.name : '') + ' pass ended - no picture (' + (framer ? framer.frames : 0) + ' frames)'); return; }
  const id = newId(), started = img.started || Date.now();
  const files = [];
  const write = (suffix, w, h, px, ch) => { fs.writeFileSync(path.join(IMG_DIR, id + suffix + '.png'), png.encode(w, h, px, ch)); files.push(suffix); };
  // composite (or the one channel) as the main picture
  if (r.rgb) write('', r.width, r.height, r.rgb, 3);
  else { const first = Object.values(r.channels)[0]; write('', r.width, r.height, first, 1); }
  for (const [apid, px] of Object.entries(r.channels)) write('-' + apid, r.width, r.height, px, 1);
  const thumbSrc = r.rgb ? null : Object.values(r.channels)[0];
  const gray = thumbSrc || (() => { const g = new Uint8Array(r.width * r.height); for (let i = 0; i < g.length; i++) g[i] = (r.rgb[3 * i] + r.rgb[3 * i + 1] + r.rgb[3 * i + 2]) / 3; return g; })();
  const th = png.shrink(r.width, r.height, gray, 8);
  fs.writeFileSync(path.join(IMG_DIR, id + '.thumb.png'), png.encode(th.width, th.height, th.pixels));
  const meta = {
    id, kind: 'meteor', width: r.width, height: r.height, started, ended: Date.now(), freqHz: pass ? Math.round(pass.mhz * 1e6) : 0,
    station: pass ? pass.name : 'Meteor', title: (pass ? pass.name : 'Meteor') + ' LRPT ' + hhmm(new Date(started)) + 'Z',
    channels: Object.keys(r.channels).map(Number), files, track: pass ? pass.track : null, maxEl: pass ? Math.round(pass.maxEl) : null
  };
  products.images.push(meta);
  saveProducts();
  log('config', 'Satellite picture received: ' + meta.title + ' (' + r.height + ' lines, channels ' + meta.channels.join('/') + ')');
}
// every 15 s: start / stop recording around passes
async function satTick() {
  const s = settings.sat;
  if (!running || !s.enabled) { if (satRx.pass) satStopRecording(true); if (satRx.state !== 'off') satStatus('off', ''); return; }
  await updateObserver();
  maybeRefreshTles(false);
  if (!Object.keys(tles).length) { satStatus('setup', isOffline() ? 'No satellite orbits yet - go online once to download them' : 'Downloading satellite orbits...'); return; }
  if (!obsState.obs) { satStatus('setup', 'Need your location: a GPS fix, or set latitude / longitude'); return; }
  if (!s.radioId) { satStatus('setup', 'Pick a radio'); return; }
  const now = Date.now();
  if (satRx.pass) {
    if (now > satRx.until) { satStopRecording(true); satStatus('idle', ''); }
    else if (!satRx.conn && satRx.state !== 'recording') satRecord(satRx.pass, satRx.until);   // busy / lost: try again
    return;
  }
  const p = upcomingPasses().find((x) => x.aos <= now + 15000 && x.los > now);
  if (p) { await satRecord(p, p.los + 30000); return; }
  const next = upcomingPasses()[0];
  satStatus('idle', next ? 'Next: ' + next.name + ' at ' + hhmm(new Date(next.aos)) + 'Z, max ' + Math.round(next.maxEl) + ' deg' : 'No passes above ' + s.minEl + ' deg in the next day');
}
setInterval(() => { satTick().catch((e) => log('error', 'Satellite: ' + e.message)); }, 15000);

// ---------------------------------------------------------------- APRS weather (from the APRS module)
const aprsWx = { stations: [], error: '', at: 0 };
async function pollAprs() {
  if (!running) return;
  try {
    const prefix = await moduleRunning('aprs');
    if (!prefix) { aprsWx.stations = []; aprsWx.error = 'APRS is not running'; return; }
    const d = await getJson(`${OWN}${prefix}/stations`);
    const cutoff = Date.now() - settings.aprs.maxAgeMin * 60000;
    aprsWx.stations = (d.stations || []).filter((s) => s.weather && typeof s.lat === 'number' && typeof s.lon === 'number' && s.lastHeard >= cutoff)
      .map((s) => ({ id: s.id, label: s.label, lat: s.lat, lon: s.lon, weather: s.weather, lastHeard: s.lastHeard, source: s.source, comment: s.comment || '' }));
    aprsWx.error = ''; aprsWx.at = Date.now();
  } catch (e) { aprsWx.error = e.message; }
}
setInterval(pollAprs, 15000);

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === 'weather');
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { hfStart(); fisbStart(); pollAprs(); prune(); maybeRefreshSchedules(); satTick().catch(() => {}); log('config', 'Started'); }
    else { hfStop(); fisbStop(); fisbStore.save(); satStopRecording(true); satStatus('off', ''); log('config', 'Stopped - radios released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
setInterval(() => { if (running) maybeRefreshSchedules(); }, 3600000);
process.on('exit', () => { if (hf.conn) hf.conn.close(); if (hf.cap) hf.cap.stop(); if (fisb.conn) fisb.conn.close(); if (satRx.conn) satRx.conn.close(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const before = JSON.stringify(settings.hf);
  const beforeFisb = JSON.stringify([settings.fisb.enabled, settings.fisb.radioId]);
  const b = req.body || {};
  const clean = {};
  if (b.aprs) clean.aprs = {
    show: b.aprs.show !== undefined ? !!b.aprs.show : undefined,
    labels: b.aprs.labels !== undefined ? !!b.aprs.labels : undefined,
    maxAgeMin: b.aprs.maxAgeMin !== undefined ? Math.max(10, Math.min(1440, +b.aprs.maxAgeMin || 120)) : undefined
  };
  if (b.hf) {
    const h = b.hf, c = {};
    if (h.enabled !== undefined) c.enabled = !!h.enabled;
    if (h.radioId !== undefined) c.radioId = String(h.radioId);
    if (h.audioIn !== undefined) c.audioIn = String(h.audioIn);
    if (h.catTune !== undefined) c.catTune = !!h.catTune;
    if (h.mode !== undefined && ['wefax', 'sitor', 'navtex', 'rtty'].includes(h.mode)) c.mode = h.mode;
    if (h.dialHz !== undefined && +h.dialHz > 0 && +h.dialHz < 60e6) c.dialHz = Math.round(+h.dialHz);
    if (h.station !== undefined) c.station = String(h.station);
    if (h.directSampling !== undefined && [0, 1, 2].includes(+h.directSampling)) c.directSampling = +h.directSampling;
    if (h.converterHz !== undefined) c.converterHz = Math.round(+h.converterHz || 0);
    if (h.ioc !== undefined && [288, 576].includes(+h.ioc)) c.ioc = +h.ioc;
    if (h.lpm !== undefined && [60, 90, 120, 240].includes(+h.lpm)) c.lpm = +h.lpm;
    if (h.slantPpm !== undefined) c.slantPpm = Math.max(-2000, Math.min(2000, +h.slantPpm || 0));
    if (h.rttyBaud !== undefined && [45.45, 50, 75, 100].includes(+h.rttyBaud)) c.rttyBaud = +h.rttyBaud;
    if (h.rttyShift !== undefined && [85, 170, 425, 450, 850].includes(+h.rttyShift)) c.rttyShift = +h.rttyShift;
    if (h.rttyReverse !== undefined) c.rttyReverse = !!h.rttyReverse;
    clean.hf = c;
  }
  if (b.fisb) {
    const f = b.fisb, c = {};
    if (f.enabled !== undefined) c.enabled = !!f.enabled;
    if (f.radioId !== undefined) c.radioId = String(f.radioId);
    for (const k of ['radar', 'conus', 'metars', 'labels', 'towers']) if (f[k] !== undefined) c[k] = !!f[k];
    clean.fisb = c;
  }
  if (b.sat) {
    const t = b.sat, c = {};
    if (t.enabled !== undefined) c.enabled = !!t.enabled;
    if (t.radioId !== undefined) c.radioId = String(t.radioId);
    if (t.minEl !== undefined) c.minEl = Math.max(0, Math.min(80, +t.minEl || 0));
    if (t.symRate !== undefined && [72000, 80000].includes(+t.symRate)) c.symRate = +t.symRate;
    if (t.useGps !== undefined) c.useGps = !!t.useGps;
    if (t.lat !== undefined) c.lat = t.lat === null || t.lat === '' ? null : Math.max(-90, Math.min(90, +t.lat));
    if (t.lon !== undefined) c.lon = t.lon === null || t.lon === '' ? null : Math.max(-180, Math.min(180, +t.lon));
    if (t.sats && typeof t.sats === 'object') {
      c.sats = {};
      for (const [name, v] of Object.entries(t.sats)) {
        if (!settings.sat.sats[name]) continue;
        c.sats[name] = {};
        if (v.on !== undefined) c.sats[name].on = !!v.on;
        if (v.mhz !== undefined && +v.mhz > 130 && +v.mhz < 140) c.sats[name].mhz = +v.mhz;
      }
    }
    clean.sat = c;
  }
  if (b.ui && b.ui.collapsed && typeof b.ui.collapsed === 'object') {
    const c = {};
    for (const k of ['hf', 'fisb', 'sat', 'aprs', 'recv']) if (b.ui.collapsed[k] !== undefined) c[k] = !!b.ui.collapsed[k];
    clean.ui = { collapsed: c };
  }
  if (b.keepDays !== undefined) clean.keepDays = Math.max(1, Math.min(365, +b.keepDays || 14));
  const strip = (o) => { for (const k of Object.keys(o)) { if (o[k] === undefined) delete o[k]; else if (o[k] && typeof o[k] === 'object') strip(o[k]); } return o; };
  settings = merge(settings, strip(clean));
  saveSettings();
  if (JSON.stringify(settings.hf) !== before) {
    const h = settings.hf;
    log('config', h.enabled ? `HF: ${h.mode.toUpperCase()} on ${khz(h.dialHz)} kHz` : 'HF: off');
    hfStart();
  }
  if (JSON.stringify([settings.fisb.enabled, settings.fisb.radioId]) !== beforeFisb) {
    log('config', settings.fisb.enabled ? 'FIS-B: on' : 'FIS-B: off');
    fisbStart();
  }
  if (b.sat) { passCache = null; satTick().catch(() => {}); }
  if (b.aprs) pollAprs();
  res.json(settings);
});

router.get('/status', (req, res) => {
  const s = settings.hf;
  res.json({
    running, offline: isOffline(),
    hf: {
      enabled: s.enabled, state: hf.state, msg: hf.msg, radio: hf.radioName, input: hf.input, mode: s.mode, dialHz: s.dialHz,
      level: Math.round(hf.level * 100), tones: hf.demod ? Math.round(hf.demod.center) : null, sync: hf.sync,
      fax: hf.fax ? { state: hf.fax.state, msg: hf.faxMsg || '', lines: hf.faxLines.length } : null,
      text: hf.live.slice(-1500)
    },
    aprs: { count: aprsWx.stations.length, error: aprsWx.error },
    sat: {
      enabled: settings.sat.enabled, state: satRx.state, msg: satRx.msg, location: obsState.obs ? { lat: obsState.obs.lat, lon: obsState.obs.lon, from: obsState.from } : null,
      recording: satRx.pass ? { name: satRx.pass.name, until: satRx.until, frames: satRx.framer ? satRx.framer.frames : 0, lines: satRx.image ? satRx.image.height : 0,
        carrierHz: satRx.demod ? Math.round(satRx.demod.frequencyHz()) : null, locked: satRx.framer ? satRx.framer.variant >= 0 : false } : null,
      tleAgeHours: tleAt ? Math.round((Date.now() - tleAt) / 3600000) : null, sats: Object.keys(tles).length
    },
    fisb: {
      enabled: settings.fisb.enabled, state: fisb.state, msg: fisb.msg, radio: fisb.radioName,
      framesPerMin: fisb.frameTimes.length, lastFrame: fisbStore.lastFrame, towers: fisbStore.towers.size, reports: fisbStore.reports.size,
      radarBlocks: { regional: Array.from(fisbStore.blocks.values()).filter((b) => b.product === 63).length, conus: Array.from(fisbStore.blocks.values()).filter((b) => b.product === 64).length }
    },
    counts: { images: products.images.length, bulletins: products.bulletins.length }
  });
});

router.get('/radios', async (req, res) => {
  try {
    const { radios } = await rcRadios();
    res.json(radios.filter((r) => isSdr(r) || ['serial', 'digirig', 'soundcard'].includes(r.type))
      .map((r) => ({ id: r.id, name: r.name, type: r.type, sdr: isSdr(r), connected: r.connected !== false })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
router.get('/audio-devices', async (req, res) => {
  try { res.json(await audio.listDevices()); } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/fax/schedules', (req, res) => res.json(faxSchedules));
router.get('/stations', (req, res) => res.json({ sitor: stations.SITOR, navtex: stations.NAVTEX, navtexKhz: stations.NAVTEX_KHZ, navtexSubjects: stations.NAVTEX_SUBJECT }));
router.post('/fax/start', (req, res) => { if (!hf.fax) return res.status(400).json({ error: 'Radiofax is not on' }); hf.fax.startNow(); res.json({ ok: true }); });
router.post('/fax/stop', (req, res) => { if (!hf.fax) return res.status(400).json({ error: 'Radiofax is not on' }); hf.fax.stopNow(); res.json({ ok: true }); });
// The chart being received right now, a third of full size.
router.get('/fax/live.png', (req, res) => {
  const lines = hf.faxLines, w = hf.faxWidth;
  if (!lines.length || !w) return res.status(404).end();
  const h = lines.length - (lines.length % 3);
  if (h < 3) return res.status(404).end();
  const full = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) full.set(lines[y], y * w);
  const sm = png.shrink(w, h, full, 3);
  res.set('Cache-Control', 'no-store').type('png').send(png.encode(sm.width, sm.height, sm.pixels));
});

// The chart coming in, full size, for the live window: its state, then its
// lines from line `from` on as raw bytes (width bytes a line, 0 black - 255
// white). `started` identifies the chart, so a window never mixes two.
router.get('/fax/live.json', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    on: !!hf.fax, state: hf.fax ? hf.fax.state : 'off', msg: hf.faxMsg || '', width: hf.faxWidth || 0, lines: hf.faxLines.length,
    started: hf.faxStarted || null, dialHz: settings.hf.dialHz, last: hf.lastFax || null
  });
});
router.get('/fax/live.bin', (req, res) => {
  if (!hf.faxStarted || String(req.query.started) !== String(hf.faxStarted)) return res.status(409).end();
  const from = Math.max(0, +req.query.from || 0), lines = hf.faxLines;
  const out = Buffer.alloc(Math.max(0, lines.length - from) * hf.faxWidth);
  for (let y = from; y < lines.length; y++) out.set(lines[y], (y - from) * hf.faxWidth);
  res.set('Cache-Control', 'no-store').type('application/octet-stream').send(out);
});

// FIS-B: text reports (?type=METAR etc.), geolocated METARs, radar images, ground stations
router.get('/fisb/reports', (req, res) => res.json(fisbStore.list(req.query.type ? String(req.query.type).toUpperCase() : '')));
router.get('/fisb/types', (req, res) => {
  const n = {};
  for (const r of fisbStore.reports.values()) n[r.type] = (n[r.type] || 0) + 1;
  res.json(n);
});
router.get('/fisb/metars', (req, res) => {
  const tafs = new Map(fisbStore.list('TAF').map((t) => [t.location, t]));
  res.json(fisbStore.list('METAR').concat(fisbStore.list('SPECI')).filter((r) => typeof r.lat === 'number')
    .map((r) => Object.assign({}, r, { taf: tafs.get(r.location) ? tafs.get(r.location).text : '' })));
});
router.get('/fisb/radar/:product.json', (req, res) => {
  const p = +req.params.product;
  if (p !== 63 && p !== 64) return res.status(404).json({ error: 'products 63 (regional) and 64 (CONUS)' });
  const r = fisbStore.radar(p);
  res.json(r ? { bounds: r.bounds, blocks: r.blocks, version: fisbStore.radarVersion[p] } : { bounds: null, blocks: 0, version: fisbStore.radarVersion[p] });
});
router.get('/fisb/radar/:product.png', (req, res) => {
  const r = fisbStore.radar(+req.params.product);
  if (!r) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('png').send(r.png);
});
router.get('/fisb/towers', (req, res) => res.json(Array.from(fisbStore.towers.values())));

// satellites: upcoming passes (with ground tracks), record now (for testing)
router.get('/sat/passes', (req, res) => res.json(upcomingPasses().slice(0, 12)));
router.post('/sat/refresh-orbits', async (req, res) => { await maybeRefreshTles(true); res.json({ sats: Object.keys(tles).length }); });
router.post('/sat/record', async (req, res) => {
  const name = String((req.body || {}).name || '');
  const cfg = settings.sat.sats[name];
  if (!cfg) return res.status(400).json({ error: 'unknown satellite' });
  if (satRx.pass) return res.status(409).json({ error: 'already recording ' + satRx.pass.name });
  const mins = Math.max(1, Math.min(20, +(req.body || {}).minutes || 12));
  const ok = await satRecord({ name, mhz: cfg.mhz, maxEl: 0, track: null }, Date.now() + mins * 60000);
  res.status(ok ? 200 : 409).json(ok ? { ok: true } : { error: satRx.msg });
});
router.post('/sat/stop', (req, res) => { satStopRecording(true); satStatus('idle', ''); res.json({ ok: true }); });
router.get('/images/:id/:ch.png', (req, res) => {
  const im = products.images.find((x) => x.id === req.params.id);
  if (!im || !/^\d+$/.test(req.params.ch) || !(im.channels || []).includes(+req.params.ch)) return res.status(404).end();
  res.sendFile(path.join(IMG_DIR, im.id + '-' + req.params.ch + '.png'));
});

router.get('/aprs', (req, res) => res.json({ stations: aprsWx.stations, error: aprsWx.error, at: aprsWx.at }));

// Everything decoded, newest first. ?since=<ms> for only newer ones.
router.get('/products', (req, res) => {
  const since = +req.query.since || 0;
  res.json({
    images: products.images.filter((x) => x.ended > since).slice().reverse(),
    bulletins: products.bulletins.filter((x) => x.ended > since).slice().reverse().map((b) => Object.assign({}, b, { text: undefined, preview: b.text.slice(0, 160) }))
  });
});
router.get('/images/:id.png', (req, res) => {
  const im = products.images.find((x) => x.id === req.params.id);
  if (!im) return res.status(404).end();
  res.sendFile(path.join(IMG_DIR, im.id + '.png'));
});
router.get('/images/:id/thumb.png', (req, res) => {
  const im = products.images.find((x) => x.id === req.params.id);
  if (!im) return res.status(404).end();
  const p = path.join(IMG_DIR, im.id + '.thumb.png');   // made when the chart was saved
  if (fs.existsSync(p)) return res.sendFile(p);
  res.sendFile(path.join(IMG_DIR, im.id + '.png'));
});
router.delete('/images/:id', (req, res) => {
  const i = products.images.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  fs.unlink(path.join(IMG_DIR, products.images[i].id + '.png'), () => {});
  fs.unlink(path.join(IMG_DIR, products.images[i].id + '.thumb.png'), () => {});
  (products.images[i].channels || []).forEach((c) => fs.unlink(path.join(IMG_DIR, products.images[i].id + '-' + c + '.png'), () => {}));
  products.images.splice(i, 1); saveProducts();
  res.json({ ok: true });
});
router.get('/bulletins/:id', (req, res) => {
  const b = products.bulletins.find((x) => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'not found' });
  res.json(b);
});
router.delete('/bulletins/:id', (req, res) => {
  const i = products.bulletins.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  products.bulletins.splice(i, 1); saveProducts();
  res.json({ ok: true });
});

module.exports = router;
