// Meteor Satellites module - Meteor-M weather satellite pictures (LRPT,
// 137 MHz), recorded by itself on every pass high enough and decoded here
// (no outside decoder programs). Orbits from CelesTrak TLEs (kept for offline
// use), passes worked out here (SGP4). The radio comes from Radio Control.
//
// Only active while the module is running in the Module Manager.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');
const { isOffline } = require('../../offlinecheck');
const rtltcp = require('./lib/rtltcp');
const png = require('./lib/png');
const sgp4 = require('./lib/sgp4');
const lrpt = require('./lib/lrpt');

const ID = 'meteor';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const IMG_DIR = path.join(DATA_DIR, 'images');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const PRODUCTS_PATH = path.join(DATA_DIR, 'products.json');
const TLE_PATH = path.join(DATA_DIR, 'tle.txt');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const SDR_TYPES = new Set(['rtl-sdr']);   // Radio Control radio types that stream IQ
const isSdr = (r) => SDR_TYPES.has(r.type);
const log = (type, msg) => moduleslog.log(ID, type, msg);

// Satellites used to be part of the Weather module: the first time this module
// runs it takes over their settings, pictures and orbit file.
function migrateFromWeather() {
  if (fs.existsSync(SETTINGS_PATH)) return;
  fs.mkdirSync(IMG_DIR, { recursive: true });
  // the Weather module's data: still in its folder, or moved aside when the module was removed
  const old = [path.join(__dirname, '..', 'weather', 'data'), path.join(__dirname, '..', '..', 'removed-module-data', 'weather')].find((d) => fs.existsSync(path.join(d, 'settings.json')) || fs.existsSync(path.join(d, 'products.json'))) || path.join(__dirname, '..', 'weather', 'data');
  try {
    const s = JSON.parse(fs.readFileSync(path.join(old, 'settings.json'), 'utf8'));
    if (s.sat) fs.writeFileSync(SETTINGS_PATH, JSON.stringify(Object.assign({}, s.sat, { keepDays: s.keepDays || 14 }), null, 2));
  } catch (_) {}
  try {
    const p = JSON.parse(fs.readFileSync(path.join(old, 'products.json'), 'utf8'));
    const images = (p.images || []).filter((im) => im.kind === 'meteor');
    for (const im of images) for (const f of [im.id + '.png', im.id + '.thumb.png'].concat((im.channels || []).map((c) => im.id + '-' + c + '.png'))) {
      try { fs.renameSync(path.join(old, 'images', f), path.join(IMG_DIR, f)); } catch (_) {}
    }
    fs.writeFileSync(PRODUCTS_PATH, JSON.stringify({ images }));
  } catch (_) {}
  try { fs.copyFileSync(path.join(old, 'tle.txt'), TLE_PATH); } catch (_) {}
}
migrateFromWeather();
fs.mkdirSync(IMG_DIR, { recursive: true });

const DEFAULTS = {
  enabled: false, radioId: '', minEl: 20, symRate: 72000,
  useGps: true, lat: null, lon: null,          // where you are: the GPS module, else these
  sats: { 'METEOR-M2 3': { on: true, mhz: 137.9 }, 'METEOR-M2 4': { on: true, mhz: 137.9 } },
  keepDays: 14
};
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
settings.sats = Object.assign({}, DEFAULTS.sats, settings.sats || {});
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

let products = Object.assign({ images: [] }, loadJson(PRODUCTS_PATH, {}));
let productsDirty = false;
function saveProducts() { productsDirty = true; }
setInterval(() => { if (productsDirty) { productsDirty = false; fs.writeFile(PRODUCTS_PATH, JSON.stringify(products), () => {}); } }, 5000);
function imageFiles(im) { return [im.id + '.png', im.id + '.thumb.png'].concat((im.channels || []).map((c) => im.id + '-' + c + '.png')); }
function prune() {
  const cutoff = Date.now() - settings.keepDays * 86400000;
  products.images = products.images.filter((im) => {
    if (im.ended >= cutoff) return true;
    imageFiles(im).forEach((f) => fs.unlink(path.join(IMG_DIR, f), () => {}));
    return false;
  });
  saveProducts();
}
setInterval(prune, 3600000);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const hhmm = (d) => String(d.getUTCHours()).padStart(2, '0') + String(d.getUTCMinutes()).padStart(2, '0');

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

// ---------------------------------------------------------------- orbits
const TLE_URL = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=weather&FORMAT=tle';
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
  const s = settings;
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

let passCache = null;
function upcomingPasses() {
  const o = obsState.obs;
  if (!o) return [];
  const key = o.lat.toFixed(2) + ',' + o.lon.toFixed(2) + ',' + settings.minEl + ',' + Object.keys(tles).length + ',' + JSON.stringify(settings.sats);
  if (passCache && passCache.key === key && Date.now() - passCache.at < 600000) return passCache.list.filter((p) => p.los > Date.now());
  const list = [];
  for (const [name, cfg] of Object.entries(settings.sats)) {
    const t = tles[name];
    if (!t || !cfg.on) continue;
    try {
      const sat = sgp4.parseTle(name, t.l1, t.l2);
      for (const p of sgp4.passes(sat, o, new Date(Date.now() - 1200000), 26, settings.minEl)) list.push(Object.assign({ name, mhz: cfg.mhz }, p));
    } catch (_) {}
  }
  list.sort((a, b) => a.aos - b.aos);
  passCache = { at: Date.now(), key, list };
  return list.filter((p) => p.los > Date.now());
}

// ---------------------------------------------------------------- recording
const satRx = { state: 'off', msg: '', conn: null, demod: null, framer: null, image: null, pass: null, until: 0 };
function satStatus(state, msg) { satRx.state = state; satRx.msg = msg; }
function satStopRecording(save) {
  if (satRx.conn) { satRx.conn.close(); satRx.conn = null; }
  const img = satRx.image, pass = satRx.pass, framer = satRx.framer;
  satRx.demod = satRx.framer = satRx.image = null;
  if (save && img) saveSatImage(img, pass, framer);
  satRx.pass = null; satRx.until = 0;
}
async function satRecord(pass, untilMs) {
  const s = settings;
  let rc;
  try { rc = await rcRadios(); } catch (e) { satStatus('waiting', e.message); return false; }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) { satStatus('setup', 'Pick an SDR'); return false; }
  if (!isSdr(radio)) { satStatus('setup', 'Meteor pictures need an SDR'); return false; }
  if (!radio.connected || !radio.port) { satStatus('waiting', radio.name + ' is not connected in Radio Control'); return false; }
  const RATE = 1024000, OFFSET = 150000;
  const fHz = Math.round(pass.mhz * 1e6);
  satRx.pass = pass; satRx.until = untilMs;
  satRx.image = new lrpt.MsuMrImage();
  const pp = new lrpt.PacketParser((pk) => { if (satRx.image) satRx.image.packet(pk); });
  satRx.framer = new lrpt.LrptFramer((v) => pp.vcdu(v));
  satRx.demod = new lrpt.QpskDemod(RATE, OFFSET, s.symRate, (sym) => { if (satRx.framer) satRx.framer.push(sym); });
  satStatus('recording', 'Recording ' + pass.name + ' on ' + radio.name);
  satRx.conn = rtltcp.open({ port: radio.port, freqHz: fHz - OFFSET, rateHz: RATE }, {
    onData: (u8) => { if (satRx.demod) satRx.demod.process(u8); },
    onBusy: () => { satRx.conn = null; satStatus('busy', radio.name + ' is in use by another module or program - free it there for the pass'); },
    onDead: (why) => { satRx.conn = null; satStatus('waiting', radio.name + ': ' + why); }
  });
  log('config', 'Recording ' + pass.name + ' (' + pass.mhz + ' MHz), max elevation ' + Math.round(pass.maxEl) + ' deg');
  return true;
}
function saveSatImage(img, pass, framer) {
  const r = img.result();
  if (!r || r.height < 16) { log('config', (pass ? pass.name : '') + ' pass ended - no picture (' + (framer ? framer.frames : 0) + ' frames)'); return; }
  const id = newId(), started = img.started || Date.now();
  const files = [];
  const write = (suffix, w, h, px, ch) => { fs.writeFileSync(path.join(IMG_DIR, id + suffix + '.png'), png.encode(w, h, px, ch)); files.push(suffix); };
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
  log('config', 'Picture received: ' + meta.title + ' (' + r.height + ' lines, channels ' + meta.channels.join('/') + ')');
}
// every 15 s: start / stop recording around passes
async function satTick() {
  const s = settings;
  if (!running || !s.enabled) { if (satRx.pass) satStopRecording(true); if (satRx.state !== 'off') satStatus('off', ''); return; }
  const now = Date.now();
  // a recording under way (a pass, or Record now) ends on time whatever else is missing
  if (satRx.pass) {
    if (now > satRx.until) { satStopRecording(true); satStatus('idle', ''); }
    else if (!satRx.conn && satRx.state !== 'recording') satRecord(satRx.pass, satRx.until);   // busy / lost: try again
    return;
  }
  await updateObserver();
  maybeRefreshTles(false);
  if (!Object.keys(tles).length) { satStatus('setup', isOffline() ? 'No satellite orbits yet - go online once to download them' : 'Downloading satellite orbits...'); return; }
  if (!obsState.obs) { satStatus('setup', 'Need your location: a GPS fix, or set latitude / longitude'); return; }
  if (!s.radioId) { satStatus('setup', 'Pick an SDR'); return; }
  const p = upcomingPasses().find((x) => x.aos <= now + 15000 && x.los > now);
  if (p) { await satRecord(p, p.los + 30000); return; }
  const next = upcomingPasses()[0];
  satStatus('idle', next ? 'Next: ' + next.name + ' at ' + hhmm(new Date(next.aos)) + 'Z, max ' + Math.round(next.maxEl) + ' deg' : 'No passes above ' + s.minEl + ' deg in the next day');
}
setInterval(() => { satTick().catch((e) => log('error', e.message)); }, 15000);

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { prune(); satTick().catch(() => {}); log('config', 'Started'); }
    else { satStopRecording(true); satStatus('off', ''); log('config', 'Stopped - radio released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
process.on('exit', () => { if (satRx.conn) satRx.conn.close(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const t = req.body || {};
  if (t.enabled !== undefined) settings.enabled = !!t.enabled;
  if (t.radioId !== undefined) settings.radioId = String(t.radioId);
  if (t.minEl !== undefined) settings.minEl = Math.max(0, Math.min(80, +t.minEl || 0));
  if (t.symRate !== undefined && [72000, 80000].includes(+t.symRate)) settings.symRate = +t.symRate;
  if (t.useGps !== undefined) settings.useGps = !!t.useGps;
  if (t.lat !== undefined) settings.lat = t.lat === null || t.lat === '' ? null : Math.max(-90, Math.min(90, +t.lat));
  if (t.lon !== undefined) settings.lon = t.lon === null || t.lon === '' ? null : Math.max(-180, Math.min(180, +t.lon));
  if (t.keepDays !== undefined) settings.keepDays = Math.max(1, Math.min(365, +t.keepDays || 14));
  if (t.sats && typeof t.sats === 'object') {
    for (const [name, v] of Object.entries(t.sats)) {
      const cur = settings.sats[name];
      if (!cur) continue;
      if (v.on !== undefined) cur.on = !!v.on;
      if (v.mhz !== undefined && +v.mhz > 130 && +v.mhz < 140) cur.mhz = +v.mhz;
    }
  }
  saveSettings();
  passCache = null;
  satTick().catch(() => {});
  res.json(settings);
});
router.get('/status', (req, res) => {
  res.json({
    running, offline: isOffline(), enabled: settings.enabled, state: satRx.state, msg: satRx.msg,
    location: obsState.obs ? { lat: obsState.obs.lat, lon: obsState.obs.lon, from: obsState.from } : null,
    recording: satRx.pass ? { name: satRx.pass.name, until: satRx.until, frames: satRx.framer ? satRx.framer.frames : 0, lines: satRx.image ? satRx.image.height : 0,
      carrierHz: satRx.demod ? Math.round(satRx.demod.frequencyHz()) : null, locked: satRx.framer ? satRx.framer.variant >= 0 : false } : null,
    tleAgeHours: tleAt ? Math.round((Date.now() - tleAt) / 3600000) : null, sats: Object.keys(tles).length
  });
});
router.get('/radios', async (req, res) => {
  try {
    const { radios } = await rcRadios();
    res.json(radios.filter(isSdr).map((r) => ({ id: r.id, name: r.name, type: r.type, sdr: true, connected: r.connected !== false })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
router.get('/passes', (req, res) => res.json(upcomingPasses().slice(0, 12)));
router.post('/refresh-orbits', async (req, res) => { await maybeRefreshTles(true); res.json({ sats: Object.keys(tles).length }); });
router.post('/record', async (req, res) => {
  const name = String((req.body || {}).name || '');
  const cfg = settings.sats[name];
  if (!cfg) return res.status(400).json({ error: 'unknown satellite' });
  if (satRx.pass) return res.status(409).json({ error: 'already recording ' + satRx.pass.name });
  const mins = Math.max(1, Math.min(20, +(req.body || {}).minutes || 12));
  const ok = await satRecord({ name, mhz: cfg.mhz, maxEl: 0, track: null }, Date.now() + mins * 60000);
  res.status(ok ? 200 : 409).json(ok ? { ok: true } : { error: satRx.msg });
});
router.post('/stop', (req, res) => { satStopRecording(true); satStatus('idle', ''); res.json({ ok: true }); });
router.get('/products', (req, res) => {
  const since = +req.query.since || 0;
  res.json({ images: products.images.filter((x) => x.ended > since).slice().reverse() });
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
router.get('/images/:id/:ch.png', (req, res) => {
  const im = products.images.find((x) => x.id === req.params.id);
  if (!im || !/^\d+$/.test(req.params.ch) || !(im.channels || []).includes(+req.params.ch)) return res.status(404).end();
  res.sendFile(path.join(IMG_DIR, im.id + '-' + req.params.ch + '.png'));
});
router.delete('/images/:id', (req, res) => {
  const i = products.images.findIndex((x) => x.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'not found' });
  imageFiles(products.images[i]).forEach((f) => fs.unlink(path.join(IMG_DIR, f), () => {}));
  products.images.splice(i, 1); saveProducts();
  res.json({ ok: true });
});

module.exports = router;
