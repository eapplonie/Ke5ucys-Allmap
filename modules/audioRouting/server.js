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

// ---------------------------------------------------------------------------
// Linux (headless Pi): the radio's sound card is on the Pi, not on the
// computer the browser runs on, so the Pi records it (ALSA, see linuxaudio.js)
// and streams it to the page over a WebSocket - 16-bit mono PCM at 24 kHz in
// binary frames. The page plays it on whichever of ITS outputs is picked.
//   GET /devices  -> the Pi's recording devices
//   WS  /ws?device=<name>  -> the audio
// ---------------------------------------------------------------------------
const IS_LINUX = process.platform === 'linux';
const STREAM_RATE = 24000;
router.get('/devices', async (req, res) => {
  if (!IS_LINUX) return res.json({ linux: false, in: [] });
  try { const d = await require('../../linuxaudio').listDevices(); res.json({ linux: true, in: d.in, rate: STREAM_RATE }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

function attach(server, isRunning) {
  if (!IS_LINUX) return;
  const { WebSocketServer } = require('ws');
  const audio = require('../../linuxaudio');
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== '/api/modules/audioRouting/ws') return;
    if (!isRunning()) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    const device = new URL(req.url, 'http://x').searchParams.get('device') || 'default';
    moduleslog.log('audioRouting', 'config', `Streaming "${device}" to ${req.socket.remoteAddress}`);
    const cap = audio.capture(device, STREAM_RATE, (pcm) => {
      if (ws.readyState === 1 && ws.bufferedAmount < 512 * 1024) ws.send(pcm); // a stalled browser just drops audio, not memory
    }, (err) => {
      moduleslog.log('audioRouting', 'error', `Recording "${device}" stopped: ${err}`);
      if (ws.readyState === 1) ws.close(1011, String(err).slice(0, 120));
    });
    ws.on('close', () => cap.stop());
  });
}

module.exports = router;
module.exports.attach = attach;
