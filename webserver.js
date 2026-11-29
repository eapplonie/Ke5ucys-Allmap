const express = require('express');
const path = require('path');
const fs = require('fs');

const port = parseInt(process.argv[2], 10) || 3100;
const app = express();

const CONFIG_DIR = path.join(__dirname, 'config');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');
if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });

const serverlog = require('./serverlog');
serverlog.installConsoleCapture();

const DEFAULT_SETTINGS = {
  offline: process.env.ALLMAP_OFFLINE === '1',
  theme: 'dark',
  showStreetDetail: true,
  categories: { water: true, parks: true, buildings: true, labels: true },
  airportVisible: false,
  runwayVisible: false,
  repeaterVisible: false,
  colors: { airportColor: '#6effb0', runwayColor: '#4a8a66', repeaterColor: '#b088ff' },
  panels: { mapPanel: null, activityPanel: null, serverPanel: null, modulesPanel: null },
  panelVisible: { activity: true, server: true, modules: true },
  uiScale: 100,
  moduleEnabled: {}
};

function loadSettings() {
  if (!fs.existsSync(SETTINGS_PATH)) return Object.assign({}, DEFAULT_SETTINGS);
  try {
    return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')));
  } catch (e) {
    return Object.assign({}, DEFAULT_SETTINGS);
  }
}

function saveSettings(settings) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
}

let settings = loadSettings();
// The launcher's "Start in offline mode" checkbox is the launch-time choice
// and always sets ALLMAP_OFFLINE ("1" or "0"); it must win over whatever
// offline value settings.json saved from the map's mode button last time.
// Started without the launcher (no env var), the saved value stands.
if (process.env.ALLMAP_OFFLINE === '1' || process.env.ALLMAP_OFFLINE === '0') {
  settings.offline = process.env.ALLMAP_OFFLINE === '1';
  saveSettings(settings);
}
if (!fs.existsSync(SETTINGS_PATH)) saveSettings(settings);

app.use(express.json());

app.get('/api/settings', (req, res) => {
  res.json(settings);
});

app.post('/api/settings', (req, res) => {
  settings = Object.assign({}, settings, req.body);
  saveSettings(settings);
  res.json(settings);
});

app.get('/api/mode', (req, res) => {
  res.json({ offline: settings.offline });
});

app.post('/api/mode', (req, res) => {
  settings.offline = !!(req.body && req.body.offline);
  saveSettings(settings);
  res.json({ offline: settings.offline });
});

app.use('/api/airports', require('./airports'));
app.use('/api/repeaters', require('./repeaters'));
app.use('/api/maptiles', require('./maptiles'));
app.use('/api/activitylog', require('./activitylog'));
app.use('/api/serverlog', serverlog);
app.use('/api/moduleslog', require('./moduleslog'));

// These control routes must be registered BEFORE loadModules() mounts each
// module's own router at /api/modules/<id> - Express matches app.use()
// prefixes in registration order, and a module's gated router would otherwise
// intercept its own /start request (as a sub-path of its routePrefix) and
// 404 it via the gate middleware before this handler ever runs, making a
// stopped module impossible to ever restart.
let loadedModules = [];

// Two completely separate flags, never touching each other:
//   - settings.moduleEnabled (moduleloader.js's wasEnabledAtBoot) - the
//     launcher checkbox's launch-time MOUNT decision. Only the launcher ever
//     writes this. Starting/stopping a module from inside the app must never
//     change it - checking a box just means "this module is ALLOWED to be
//     used if you start it," not "this module runs automatically."
//   - moduleRunning (below) - the live, in-memory, per-boot running state,
//     driven only by this app's own Start/Stop. It is NOT persisted and NOT
//     seeded from moduleEnabled - every mounted module starts out stopped
//     every single time the server boots, full stop, even if it was running
//     when the server last stopped and even though it's enabled/mounted.
//     "The launcher doesn't start modules, it just lets them be used if
//     they're selected" - nothing here is allowed to auto-start a module.
const moduleRunning = {};

app.get('/api/modules', (req, res) => {
  res.json(loadedModules.map((m) => Object.assign({}, m, { running: moduleRunning[m.id] === true })));
});

// Only applies to modules that were actually mounted at boot (see
// moduleloader.js's wasEnabledAtBoot) - a module deselected before the server
// started was never require()'d/app.use()'d, so there is nothing here to
// start; it needs the server restarted with it checked instead.
app.post('/api/modules/:id/start', (req, res) => {
  if (!loadedModules.some((m) => m.id === req.params.id)) {
    return res.status(409).json({ error: `module "${req.params.id}" was not loaded at startup - restart the server with it selected` });
  }
  moduleRunning[req.params.id] = true;
  res.json({ id: req.params.id, running: true });
});

app.post('/api/modules/:id/stop', (req, res) => {
  if (!loadedModules.some((m) => m.id === req.params.id)) {
    return res.status(409).json({ error: `module "${req.params.id}" was not loaded at startup` });
  }
  moduleRunning[req.params.id] = false;
  res.json({ id: req.params.id, running: false });
});

const { loadModules } = require('./moduleloader');
const wasEnabledAtBoot = (id) => settings.moduleEnabled[id] !== false;
const isRunning = (id) => moduleRunning[id] === true;
loadedModules = loadModules(app, path.join(__dirname, 'modules'), wasEnabledAtBoot, isRunning);

app.use(express.static(path.join(__dirname, 'public')));

app.listen(port, () => {
  console.log(`Allmap webserver running on http://localhost:${port}`);
});
