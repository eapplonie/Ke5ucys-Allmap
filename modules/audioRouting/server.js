// Audio Routing module - pipes a radio's receive audio (e.g. the FTDX10's
// built-in "USB AUDIO CODEC" line input) to the PC's speakers, and later the
// reverse path (PC mic -> radio's USB audio output) for transmit. The actual
// audio work happens in the browser page (Web Audio + setSinkId) because the
// map page already runs there and Node has no audio stack without native
// builds; this server side only persists the chosen devices/volume so they
// survive a reload. All data lives in modules/audioRouting/data/.
//
// Exposes: GET /settings, PUT /settings

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const moduleslog = require('../../moduleslog');

const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULTS = {
  rxInputLabel: '',   // device label of the radio's audio coming in (e.g. "Line (USB AUDIO CODEC)")
  rxOutputLabel: '',  // device label to play it on (your speakers); '' = browser default
  rxVolume: 25,       // 0-100 plain volume; 100 = the browser gain stage's maximum (2x = 200%)
  rxAutoStart: false  // start monitoring as soon as the panel loads
};

let settings = Object.assign({}, DEFAULTS);
try {
  const saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  if (saved && typeof saved === 'object') settings = Object.assign({}, DEFAULTS, saved);
  if (settings.rxVolume > 100) settings.rxVolume = Math.round(settings.rxVolume / 8); // old percent scale (max 800) -> 0-100
} catch (_) { /* no saved settings yet */ }

function persist() {
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); } catch (_) {}
}

router.get('/settings', (req, res) => res.json(settings));

router.put('/settings', (req, res) => {
  const b = req.body || {};
  if (typeof b.rxInputLabel === 'string') settings.rxInputLabel = b.rxInputLabel;
  if (typeof b.rxOutputLabel === 'string') settings.rxOutputLabel = b.rxOutputLabel;
  if (Number.isFinite(parseInt(b.rxVolume, 10))) settings.rxVolume = Math.max(0, Math.min(100, parseInt(b.rxVolume, 10)));
  if (typeof b.rxAutoStart === 'boolean') settings.rxAutoStart = b.rxAutoStart;
  persist();
  moduleslog.log('audioRouting', 'config', `Settings updated (in: "${settings.rxInputLabel}", out: "${settings.rxOutputLabel || 'default'}", vol ${settings.rxVolume})`);
  res.json(settings);
});

module.exports = router;
