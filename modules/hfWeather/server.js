// HF Weather module - weather broadcasts on HF (and NAVTEX on 518 / 490 kHz),
// all decoded here (no outside decoder programs):
//   Radiofax (WEFAX) charts, SITOR-B high seas text, NAVTEX coastal text, RTTY text
// from an SDR (IQ stream) or a receiver / transceiver (CAT + sound card).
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

const ID = 'hfWeather';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const PRODUCTS_PATH = path.join(DATA_DIR, 'products.json');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const AUDIO_RATE = 12000;          // every decoder runs at 12 kHz
const SDR_RATE = 240000;           // SDR sample rate
// Radio Control radio types that stream IQ (an SDR). Add new SDR types here.
const SDR_TYPES = new Set(['rtl-sdr']);
const isSdr = (r) => SDR_TYPES.has(r.type);
const SDR_OFFSET = 25000;          // dial sits 25 kHz above the SDR's centre (keeps its DC spike out)
const log = (type, msg) => moduleslog.log(ID, type, msg);

// ---------------------------------------------------------------- moved here from the Weather module
// HF used to be part of the Weather module: the first time this module runs,
// it takes over its HF settings, charts, text messages and schedule files.
function migrateFromWeather() {
  if (fs.existsSync(SETTINGS_PATH)) return;
  // the Weather module's data: still in its folder, or moved aside when the module was removed
  const old = [path.join(__dirname, '..', 'weather', 'data'), path.join(__dirname, '..', '..', 'removed-module-data', 'weather')].find((d) => fs.existsSync(path.join(d, 'settings.json')) || fs.existsSync(path.join(d, 'products.json'))) || path.join(__dirname, '..', 'weather', 'data');
  fs.mkdirSync(IMG_DIR, { recursive: true });
  try {
    const s = JSON.parse(fs.readFileSync(path.join(old, 'settings.json'), 'utf8'));
    if (s.hf) {
      const keep = Object.assign({}, s.hf, { keepDays: s.keepDays || 14 });
      fs.writeFileSync(SETTINGS_PATH, JSON.stringify(keep, null, 2));
    }
  } catch (_) {}
  try {
    const p = JSON.parse(fs.readFileSync(path.join(old, 'products.json'), 'utf8'));
    const images = (p.images || []).filter((im) => im.kind !== 'meteor');
    for (const im of images) for (const f of [im.id + '.png', im.id + '.thumb.png']) {
      try { fs.renameSync(path.join(old, 'images', f), path.join(IMG_DIR, f)); } catch (_) {}
    }
    fs.writeFileSync(PRODUCTS_PATH, JSON.stringify({ images, bulletins: p.bulletins || [] }));
    if (images.length || (p.bulletins || []).length) log('config', `Took over ${images.length} charts and ${(p.bulletins || []).length} text messages from the Weather module`);
  } catch (_) {}
  try {
    const sd = path.join(old, 'schedules');
    if (fs.existsSync(sd)) {
      fs.mkdirSync(path.join(DATA_DIR, 'schedules'), { recursive: true });
      for (const f of fs.readdirSync(sd)) fs.copyFileSync(path.join(sd, f), path.join(DATA_DIR, 'schedules', f));
    }
  } catch (_) {}
}
migrateFromWeather();
fs.mkdirSync(IMG_DIR, { recursive: true });

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  enabled: false, radioId: '', audioIn: '', catTune: true,
  mode: 'wefax',               // wefax | sitor | navtex | rtty
  dialHz: 8680100,             // USB dial frequency
  station: 'NMC',              // fax: schedule station (names the charts)
  directSampling: 0,           // SDR on HF: 0 off, 1 I branch, 2 Q branch
  converterHz: 0,              // SDR behind an upconverter: its offset
  ioc: 576, lpm: 120, slantPpm: 0,
  rttyBaud: 50, rttyShift: 450, rttyReverse: false,
  keepDays: 14
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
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
// Tunes a radio through Radio Control's CAT: frequency, then USB.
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
  return faxSchedules[settings.station] || null;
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

// ---------------------------------------------------------------- receiver
const hf = {
  state: 'off', msg: '', radioName: '', input: '', level: 0,
  conn: null, cap: null, retry: null, usb: null, dec4: null,
  fax: null, demod: null, text: null, live: '', faxLines: [], faxWidth: 0,
  bulletin: null, sync: false
};
function hfStatus(state, msg) { hf.state = state; hf.msg = msg; }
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
  const s = settings;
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
  const s = settings;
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
  // a radio with CAT (through Radio Control) or a plain sound-card radio: audio in
  hf.input = 'audio';
  // A bare number is a list position saved by an earlier version: turn it into
  // the sound card at that position (the one that was picked) and keep that.
  if (/^\d+$/.test(s.audioIn || '')) {
    try {
      const devs = await audio.listDevices();
      const d = (devs.in || [])[+s.audioIn];
      s.audioIn = d ? d.name : '';
      saveSettings();
      if (d) log('config', `Sound card set to "${d.name}"`);
    } catch (_) { s.audioIn = ''; }
  }
  if (!s.audioIn) return hfStatus('setup', 'Pick the sound card the radio\'s audio comes in on');
  if ((radio.type === 'serial' || radio.type === 'digirig') && s.catTune) {
    if (!radio.connected) { hfStatus('waiting', `${radio.name} is not connected in Radio Control`); return hfRetry(10000); }
    try { await catTune(radio, rc.prefix, s.dialHz); } catch (e) {
      // right after Ke5ucy's Allmap starts, Radio Control lists the radio before it has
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
  if (settings.mode === 'navtex') {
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
  const s = settings, now = new Date();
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
  const sched = faxStationFor(settings.dialHz);
  const item = sched ? schedules.matchItem(sched, started) : null;
  const meta = {
    id, kind: 'wefax', width: img.width, height: img.height, started: img.started, ended: img.ended, freqHz: settings.dialHz,
    station: sched ? `${sched.name.split(',')[0]} (${sched.call})` : '',
    title: item ? item.title : `Radiofax ${khz(settings.dialHz)} kHz ${hhmm(started)}Z`,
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

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { hfStart(); prune(); maybeRefreshSchedules(); log('config', 'Started'); }
    else { hfStop(); log('config', 'Stopped - radio released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
setInterval(() => { if (running) maybeRefreshSchedules(); }, 3600000);
process.on('exit', () => { if (hf.conn) hf.conn.close(); if (hf.cap) hf.cap.stop(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const before = JSON.stringify(settings);
  const h = req.body || {}, c = {};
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
  if (h.keepDays !== undefined) c.keepDays = Math.max(1, Math.min(365, +h.keepDays || 14));
  settings = Object.assign(settings, c);
  saveSettings();
  const after = JSON.stringify(Object.assign({}, settings, { keepDays: 0 }));
  if (after !== JSON.stringify(Object.assign(JSON.parse(before), { keepDays: 0 }))) {
    log('config', settings.enabled ? `${settings.mode.toUpperCase()} on ${khz(settings.dialHz)} kHz` : 'Receive off');
    hfStart();
  }
  res.json(settings);
});

router.get('/status', (req, res) => {
  const s = settings;
  res.json({
    running, offline: isOffline(),
    enabled: s.enabled, state: hf.state, msg: hf.msg, radio: hf.radioName, input: hf.input, mode: s.mode, dialHz: s.dialHz,
    level: Math.round(hf.level * 100), tones: hf.demod ? Math.round(hf.demod.center) : null, sync: hf.sync,
    fax: hf.fax ? { state: hf.fax.state, msg: hf.faxMsg || '', lines: hf.faxLines.length } : null,
    text: hf.live.slice(-1500),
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
    started: hf.faxStarted || null, dialHz: settings.dialHz, last: hf.lastFax || null
  });
});
router.get('/fax/live.bin', (req, res) => {
  if (!hf.faxStarted || String(req.query.started) !== String(hf.faxStarted)) return res.status(409).end();
  const from = Math.max(0, +req.query.from || 0), lines = hf.faxLines;
  const out = Buffer.alloc(Math.max(0, lines.length - from) * hf.faxWidth);
  for (let y = from; y < lines.length; y++) out.set(lines[y], (y - from) * hf.faxWidth);
  res.set('Cache-Control', 'no-store').type('application/octet-stream').send(out);
});

// Everything received, newest first. ?since=<ms> for only newer ones.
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
  const p = path.join(IMG_DIR, im.id + '.thumb.png');
  if (fs.existsSync(p)) return res.sendFile(p);
  res.sendFile(path.join(IMG_DIR, im.id + '.png'));
});
router.delete('/images/:id', (req, res) => {
  const i = products.images.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  fs.unlink(path.join(IMG_DIR, products.images[i].id + '.png'), () => {});
  fs.unlink(path.join(IMG_DIR, products.images[i].id + '.thumb.png'), () => {});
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
