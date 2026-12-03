// Weather module - APRS weather stations on the map, read from the APRS
// module's API (nothing in the APRS module is changed). The radio weather
// receivers are their own modules: HF Weather, FIS-B Weather, Meteor
// Satellites, GOES Satellite. This module's manual is the guide to all of them.
//
// Only active while the module is running in the Module Manager.
'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('../../moduleslog');

const ID = 'weather';
const router = express.Router();
const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
const log = (type, msg) => moduleslog.log(ID, type, msg);

const DEFAULTS = { show: true, labels: true, maxAgeMin: 120 };
function loadJson(p, fb) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return fb; } }
// settings.json used to hold every receiver's settings; only the APRS part is this module's
const saved = loadJson(SETTINGS_PATH, {});
let settings = Object.assign({}, DEFAULTS, saved.aprs || (saved.hf || saved.fisb || saved.sat ? {} : saved));
function saveSettings() {
  // keep the old file's other parts until the new modules have taken them over
  const out = Object.assign({}, loadJson(SETTINGS_PATH, {}), { aprs: settings });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(out, null, 2));
}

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

const aprsWx = { stations: [], error: '', at: 0 };
async function pollAprs() {
  if (!running) return;
  try {
    const prefix = await moduleRunning('aprs');
    if (!prefix) { aprsWx.stations = []; aprsWx.error = 'APRS is not running'; return; }
    const d = await getJson(`${OWN}${prefix}/stations`);
    const cutoff = Date.now() - settings.maxAgeMin * 60000;
    aprsWx.stations = (d.stations || []).filter((s) => s.weather && typeof s.lat === 'number' && typeof s.lon === 'number' && s.lastHeard >= cutoff)
      .map((s) => ({ id: s.id, label: s.label, lat: s.lat, lon: s.lon, weather: s.weather, lastHeard: s.lastHeard, source: s.source, comment: s.comment || '' }));
    aprsWx.error = ''; aprsWx.at = Date.now();
  } catch (e) { aprsWx.error = e.message; }
}
setInterval(pollAprs, 15000);

let running = false;
async function checkRunning() {
  try {
    const mods = await getJson(`${OWN}/api/modules`);
    const me = mods.find((x) => x.id === ID);
    const now = !!(me && me.running);
    if (now === running) return;
    running = now;
    if (now) { pollAprs(); log('config', 'Started'); } else { aprsWx.stations = []; log('config', 'Stopped'); }
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

router.get('/settings', (req, res) => res.json(settings));
router.put('/settings', (req, res) => {
  const b = req.body || {};
  if (b.show !== undefined) settings.show = !!b.show;
  if (b.labels !== undefined) settings.labels = !!b.labels;
  if (b.maxAgeMin !== undefined) settings.maxAgeMin = Math.max(10, Math.min(1440, +b.maxAgeMin || 120));
  saveSettings();
  pollAprs();
  res.json(settings);
});
router.get('/status', (req, res) => res.json({ running, count: aprsWx.stations.length, error: aprsWx.error }));
router.get('/aprs', (req, res) => res.json({ stations: aprsWx.stations, error: aprsWx.error, at: aprsWx.at }));

module.exports = router;
