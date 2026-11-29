// Shared activity log - every future module logs through here instead of
// keeping its own file, so the UI has one combined, filterable log instead of
// several. Ported from DreadMap's activitylog.js pattern. Entries persist to
// disk under config/ (not a module folder - this is base map functionality)
// and are pruned to the last 30 days on every write and every read.

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const LOG_PATH = path.join(__dirname, 'config', 'activity-log.json');
const LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

let activityLog = [];
try {
  const saved = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
  if (Array.isArray(saved)) activityLog = saved;
} catch (_) { /* no saved log yet */ }

function pruneLog() {
  const cutoff = Date.now() - LOG_RETENTION_MS;
  activityLog = activityLog.filter((e) => e.ts >= cutoff);
}

function logActivity(source, type, detail) {
  activityLog.push({ ts: Date.now(), source, type, detail });
  pruneLog();
  try { fs.writeFileSync(LOG_PATH, JSON.stringify(activityLog)); } catch (_) {}
}

router.get('/', (req, res) => {
  pruneLog();
  res.json(activityLog);
});

router.post('/clear', (req, res) => {
  activityLog = [];
  try { fs.writeFileSync(LOG_PATH, JSON.stringify(activityLog)); } catch (_) {}
  res.json({ ok: true });
});

module.exports = router;
module.exports.log = logActivity;
