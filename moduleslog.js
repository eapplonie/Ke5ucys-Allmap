// Module config/issue log - every module's own config changes and errors land
// here (NOT the Activity tab, which is pure activity events and filterable
// per-module; NOT the Server tab, which is non-module server output). No
// modules exist yet, so this is empty scaffolding - log() is what a future
// module calls.

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const LOG_PATH = path.join(__dirname, 'config', 'modules-log.json');
const LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

let moduleLog = [];
try {
  const saved = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
  if (Array.isArray(saved)) moduleLog = saved;
} catch (_) { /* no saved log yet */ }

function pruneLog() {
  const cutoff = Date.now() - LOG_RETENTION_MS;
  moduleLog = moduleLog.filter((e) => e.ts >= cutoff);
}

function logModule(source, type, detail) {
  moduleLog.push({ ts: Date.now(), source, type, detail });
  pruneLog();
  try { fs.writeFileSync(LOG_PATH, JSON.stringify(moduleLog)); } catch (_) {}
}

router.get('/', (req, res) => {
  pruneLog();
  res.json(moduleLog);
});

router.post('/clear', (req, res) => {
  moduleLog = [];
  try { fs.writeFileSync(LOG_PATH, JSON.stringify(moduleLog)); } catch (_) {}
  res.json({ ok: true });
});

module.exports = router;
module.exports.log = logModule;
