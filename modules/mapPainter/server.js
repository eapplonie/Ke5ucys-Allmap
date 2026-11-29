// Map Painter module - freehand/shape drawing on top of the map, organized
// into named sessions (start session -> draw -> end session -> saved). Lives
// entirely in its own folder, loaded by moduleloader.js - no base code names
// this module directly.
//
// Persistent data (the sessions) lives under modules/mapPainter/data/, not
// inside this module's own folder - this module's folder holds only code.

const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_PATH = path.join(DATA_DIR, 'sessions.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const moduleslog = require('../../moduleslog');

let sessions = [];
try {
  const saved = JSON.parse(fs.readFileSync(SESSIONS_PATH, 'utf8'));
  if (Array.isArray(saved)) sessions = saved;
} catch (_) { /* no saved sessions yet */ }

function persist() {
  try {
    fs.writeFileSync(SESSIONS_PATH, JSON.stringify(sessions, null, 2));
  } catch (e) {
    moduleslog.log('mapPainter', 'error', 'Failed to save sessions: ' + e.message);
  }
}

router.use(express.json({ limit: '10mb' }));

router.get('/sessions', (req, res) => {
  res.json(sessions);
});

router.post('/sessions', (req, res) => {
  const { name, zoomLevel, strokes, zoomToleranceLow, zoomToleranceHigh } = req.body || {};
  if (!name || !Array.isArray(strokes)) {
    return res.status(400).json({ error: 'session needs a name and strokes array' });
  }
  const session = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    name,
    zoomLevel: typeof zoomLevel === 'number' ? zoomLevel : 10,
    // How far from zoomLevel this session stays visible - low (zoomed OUT)
    // and high (zoomed IN) are independent per session, not a single shared
    // tolerance, since what counts as "too far out to be useful" or "fine to
    // keep showing even zoomed way in" varies per drawing.
    zoomToleranceLow: typeof zoomToleranceLow === 'number' ? zoomToleranceLow : 5,
    zoomToleranceHigh: typeof zoomToleranceHigh === 'number' ? zoomToleranceHigh : null, // null = no upper limit at all
    visible: true,
    strokes
  };
  sessions.push(session);
  persist();
  moduleslog.log('mapPainter', 'config', `Saved session "${name}" (${strokes.length} strokes)`);
  res.json(session);
});

router.put('/sessions/:id', (req, res) => {
  const session = sessions.find((s) => s.id === req.params.id);
  if (!session) return res.status(404).json({ error: 'not found' });
  const { name, zoomLevel, visible, zoomToleranceLow, zoomToleranceHigh } = req.body || {};
  if (typeof name === 'string') session.name = name;
  if (typeof zoomLevel === 'number') session.zoomLevel = zoomLevel;
  if (typeof visible === 'boolean') session.visible = visible;
  if (typeof zoomToleranceLow === 'number') session.zoomToleranceLow = zoomToleranceLow;
  if (zoomToleranceHigh === null || typeof zoomToleranceHigh === 'number') session.zoomToleranceHigh = zoomToleranceHigh;
  persist();
  res.json(session);
});

router.delete('/sessions/:id', (req, res) => {
  const before = sessions.length;
  sessions = sessions.filter((s) => s.id !== req.params.id);
  if (sessions.length === before) return res.status(404).json({ error: 'not found' });
  persist();
  moduleslog.log('mapPainter', 'config', `Deleted session ${req.params.id}`);
  res.json({ ok: true });
});

router.get('/ping', (req, res) => {
  res.json({ ok: true, module: 'mapPainter' });
});

module.exports = router;
