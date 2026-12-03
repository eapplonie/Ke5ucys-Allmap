// FIS-B Weather module - the weather the FAA's ground stations broadcast on
// 978 MHz (UAT): NEXRAD radar, METARs, TAFs, PIREPs, winds aloft, AIRMETs /
// SIGMETs, NOTAMs and the other text reports. Decoded here from an SDR's IQ
// (no outside decoder programs). The radio comes from Radio Control; one
// another module is using (e.g. ADS-B on 978) is busy.
//
// Only active while the module is running in the Module Manager.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');
const rtltcp = require('./lib/rtltcp');
const uat = require('./lib/uat');
const { FisbStore } = require('./lib/fisb');

const ID = 'fisb';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const SDR_TYPES = new Set(['rtl-sdr']);   // Radio Control radio types that stream IQ
const isSdr = (r) => SDR_TYPES.has(r.type);
const log = (type, msg) => moduleslog.log(ID, type, msg);

// FIS-B used to be part of the Weather module: the first time this module
// runs it takes over its FIS-B settings and stored reports.
function migrateFromWeather() {
  if (fs.existsSync(SETTINGS_PATH)) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // the Weather module's data: still in its folder, or moved aside when the module was removed
  const old = [path.join(__dirname, '..', 'weather', 'data'), path.join(__dirname, '..', '..', 'removed-module-data', 'weather')].find((d) => fs.existsSync(path.join(d, 'settings.json')) || fs.existsSync(path.join(d, 'products.json'))) || path.join(__dirname, '..', 'weather', 'data');
  try {
    const s = JSON.parse(fs.readFileSync(path.join(old, 'settings.json'), 'utf8'));
    if (s.fisb) fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s.fisb, null, 2));
  } catch (_) {}
  try { fs.renameSync(path.join(old, 'fisb.json'), path.join(DATA_DIR, 'fisb.json')); } catch (_) {}
}
migrateFromWeather();
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULTS = { enabled: false, radioId: '', radar: true, conus: true, metars: true, labels: true, towers: false };
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
let settings = Object.assign({}, DEFAULTS, loadJson(SETTINGS_PATH, {}));
function saveSettings() { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }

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

// ---------------------------------------------------------------- receiver
const store = new FisbStore(path.join(DATA_DIR, 'fisb.json'));
const rx = { state: 'off', msg: '', radioName: '', conn: null, uat: null, retry: null, frameTimes: [] };
function stop() {
  if (rx.retry) { clearTimeout(rx.retry); rx.retry = null; }
  if (rx.conn) { rx.conn.close(); rx.conn = null; }
  rx.uat = null; rx.state = 'off'; rx.msg = '';
}
function retry(ms) { if (rx.retry) clearTimeout(rx.retry); rx.retry = setTimeout(() => { rx.retry = null; start(); }, ms); }
async function start() {
  stop();
  const s = settings;
  if (!running || !s.enabled) return;
  if (!s.radioId) { rx.state = 'setup'; rx.msg = 'Pick an SDR'; return; }
  let rc;
  try { rc = await rcRadios(); } catch (e) { rx.state = 'waiting'; rx.msg = e.message; return retry(10000); }
  const radio = rc.radios.find((r) => r.id === s.radioId);
  if (!radio) { rx.state = 'setup'; rx.msg = 'That radio is no longer in Radio Control - pick another'; return; }
  if (!isSdr(radio)) { rx.state = 'setup'; rx.msg = 'FIS-B needs an SDR'; return; }
  rx.radioName = radio.name;
  if (!radio.connected || !radio.port) { rx.state = 'waiting'; rx.msg = radio.name + ' is not connected in Radio Control'; return retry(10000); }
  rx.state = 'starting'; rx.msg = 'Opening ' + radio.name;
  rx.uat = new uat.UatReceiver((data) => {
    rx.frameTimes.push(Date.now());
    try { store.frame(data); } catch (e) { log('error', 'Frame: ' + e.message); }
  });
  rx.conn = rtltcp.open({ port: radio.port, freqHz: uat.FREQ, rateHz: uat.SAMPLE_RATE }, {
    onFlowing: () => { rx.state = 'running'; rx.msg = ''; },
    onData: (u8) => { if (rx.uat) rx.uat.process(u8); },
    onBusy: () => { rx.conn = null; rx.state = 'busy'; rx.msg = radio.name + ' is in use by another module or program (ADS-B 978?) - free it there or pick another radio'; retry(15000); },
    onDead: (why) => { rx.conn = null; rx.state = 'waiting'; rx.msg = radio.name + ': ' + why; retry(10000); }
  });
}
setInterval(() => {
  store.expire();
  const cut = Date.now() - 60000;
  while (rx.frameTimes.length && rx.frameTimes[0] < cut) rx.frameTimes.shift();
}, 10000);
setInterval(() => { if (running && store.reports.size) store.save(); }, 60000);

// ---------------------------------------------------------------- lifecycle
let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { start(); log('config', 'Started'); }
    else { stop(); store.save(); log('config', 'Stopped - radio released'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);
process.on('exit', () => { if (rx.conn) rx.conn.close(); });

// ---------------------------------------------------------------- routes
router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const before = JSON.stringify([settings.enabled, settings.radioId]);
  const f = req.body || {};
  if (f.enabled !== undefined) settings.enabled = !!f.enabled;
  if (f.radioId !== undefined) settings.radioId = String(f.radioId);
  for (const k of ['radar', 'conus', 'metars', 'labels', 'towers']) if (f[k] !== undefined) settings[k] = !!f[k];
  saveSettings();
  if (JSON.stringify([settings.enabled, settings.radioId]) !== before) { log('config', settings.enabled ? 'Receive on' : 'Receive off'); start(); }
  res.json(settings);
});
router.get('/status', (req, res) => {
  res.json({
    running, enabled: settings.enabled, state: rx.state, msg: rx.msg, radio: rx.radioName,
    framesPerMin: rx.frameTimes.length, lastFrame: store.lastFrame, towers: store.towers.size, reports: store.reports.size,
    radarBlocks: { regional: Array.from(store.blocks.values()).filter((b) => b.product === 63).length, conus: Array.from(store.blocks.values()).filter((b) => b.product === 64).length }
  });
});
router.get('/radios', async (req, res) => {
  try {
    const { radios } = await rcRadios();
    res.json(radios.filter(isSdr).map((r) => ({ id: r.id, name: r.name, type: r.type, sdr: true, connected: r.connected !== false })));
  } catch (e) { res.status(503).json({ error: e.message }); }
});
// text reports (?type=METAR etc.), geolocated METARs, radar images, ground stations
router.get('/reports', (req, res) => res.json(store.list(req.query.type ? String(req.query.type).toUpperCase() : '')));
router.get('/types', (req, res) => {
  const n = {};
  for (const r of store.reports.values()) n[r.type] = (n[r.type] || 0) + 1;
  res.json(n);
});
router.get('/metars', (req, res) => {
  const tafs = new Map(store.list('TAF').map((t) => [t.location, t]));
  res.json(store.list('METAR').concat(store.list('SPECI')).filter((r) => typeof r.lat === 'number')
    .map((r) => Object.assign({}, r, { taf: tafs.get(r.location) ? tafs.get(r.location).text : '' })));
});
router.get('/radar/:product.json', (req, res) => {
  const p = +req.params.product;
  if (p !== 63 && p !== 64) return res.status(404).json({ error: 'products 63 (regional) and 64 (CONUS)' });
  const r = store.radar(p);
  res.json(r ? { bounds: r.bounds, blocks: r.blocks, version: store.radarVersion[p] } : { bounds: null, blocks: 0, version: store.radarVersion[p] });
});
router.get('/radar/:product.png', (req, res) => {
  const r = store.radar(+req.params.product);
  if (!r) return res.status(404).end();
  res.set('Cache-Control', 'no-store').type('png').send(r.png);
});
router.get('/towers', (req, res) => res.json(Array.from(store.towers.values())));

module.exports = router;
