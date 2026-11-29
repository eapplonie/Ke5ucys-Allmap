// Server log - captures the webserver process's own console output (patches
// console.log/console.error) into a ring buffer + file under config/, so it
// can be viewed/cleared from the Logs panel's "Server" tab instead of only
// being visible in whatever terminal happened to launch it.

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const LOG_PATH = path.join(__dirname, 'config', 'server-log.json');
const MAX_ENTRIES = 2000;

let serverLog = [];
try {
  const saved = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
  if (Array.isArray(saved)) serverLog = saved;
} catch (_) { /* no saved log yet */ }

function persist() {
  try { fs.writeFileSync(LOG_PATH, JSON.stringify(serverLog)); } catch (_) {}
}

function record(level, args) {
  const message = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  serverLog.push({ ts: Date.now(), level, message });
  if (serverLog.length > MAX_ENTRIES) serverLog = serverLog.slice(-MAX_ENTRIES);
  persist();
}

function installConsoleCapture() {
  const origLog = console.log.bind(console);
  const origError = console.error.bind(console);
  console.log = (...args) => { record('log', args); origLog(...args); };
  console.error = (...args) => { record('error', args); origError(...args); };
}

router.get('/', (req, res) => {
  res.json(serverLog);
});

router.post('/clear', (req, res) => {
  serverLog = [];
  persist();
  res.json({ ok: true });
});

module.exports = router;
module.exports.installConsoleCapture = installConsoleCapture;
