const express = require('express');
const path = require('path');
const fs = require('fs');

const app = express();
const IS_LINUX = process.platform === 'linux';

const CONFIG_DIR = path.join(__dirname, 'config');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');
if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });

// A stop signal (systemd stopping/restarting the service, Ctrl+C) exits
// normally, so every module's process.on('exit') cleanup runs - otherwise
// node dies without it and leaves its child programs (rtl_tcp...) running,
// and systemd waits ~90 s before force-killing them.
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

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
  moduleEnabled: {},
  moduleRunning: {}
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
// Linux (headless Pi): there's no launcher window - the System panel's "Start
// in offline mode" box is saved as startOffline and applied at every start.
else if (IS_LINUX && typeof settings.startOffline === 'boolean') {
  settings.offline = settings.startOffline;
  saveSettings(settings);
}
if (!fs.existsSync(SETTINGS_PATH)) saveSettings(settings);

// Port: the command line (the Windows launcher passes it), else the System
// panel's saved serverPort, else 80 on Linux (just http://<pi-address>) and
// 3100 on Windows.
const port = parseInt(process.argv[2], 10) || parseInt(settings.serverPort, 10) || (IS_LINUX ? 80 : 3100);
// Modules call this server for each other's state - they read the real port here.
process.env.ALLMAP_PORT = String(port);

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
app.use('/api/data-age', require('./dataage'));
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
//   - moduleRunning - the running state, driven only by this app's own
//     Start/Stop, and saved (settings.moduleRunning) like all other config:
//     a module that was running when the server stopped is running again
//     after a restart, if it's still loaded. Never seeded from moduleEnabled.
const moduleRunning = Object.assign({}, settings.moduleRunning || {});
function saveModuleRunning() {
  settings.moduleRunning = Object.assign({}, moduleRunning);
  saveSettings(settings);
}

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
  saveModuleRunning();
  res.json({ id: req.params.id, running: true });
});

app.post('/api/modules/:id/stop', (req, res) => {
  if (!loadedModules.some((m) => m.id === req.params.id)) {
    return res.status(409).json({ error: `module "${req.params.id}" was not loaded at startup` });
  }
  moduleRunning[req.params.id] = false;
  saveModuleRunning();
  res.json({ id: req.params.id, running: false });
});

const { loadModules } = require('./moduleloader');
const wasEnabledAtBoot = (id) => settings.moduleEnabled[id] !== false;
const isRunning = (id) => moduleRunning[id] === true;
loadedModules = loadModules(app, path.join(__dirname, 'modules'), wasEnabledAtBoot, isRunning);

// Linux only: the Pi's own panels (system/<id>/ - System, Pi Status, Network,
// Terminal). Same folder layout and manifest as a module, but always loaded
// and always running - they're part of the headless program, not optional.
let systemPanels = [];
if (IS_LINUX) systemPanels = loadModules(app, path.join(__dirname, 'system'), () => true, () => true);
// Only a Raspberry Pi says so in its device tree. On any other Linux machine
// (a NAS, a PC) the Pi Status panel is just "Status".
let IS_PI = false;
try { IS_PI = /raspberry pi/i.test(fs.readFileSync('/proc/device-tree/model', 'utf8')); } catch (_) {}
if (IS_LINUX && !IS_PI) systemPanels.forEach((p) => { if (p.id === 'piStatus') p.name = 'Status'; });
app.get('/api/platform', (req, res) => {
  let version = null;
  try { version = fs.readFileSync(path.join(__dirname, 'VERSION.txt'), 'utf8').trim(); } catch (_) {}
  res.json({ platform: process.platform, linux: IS_LINUX, pi: IS_PI, port, version });
});
app.get('/api/systemPanels', (req, res) => res.json(systemPanels));

app.use(express.static(path.join(__dirname, 'public')));

const server = app.listen(port, () => {
  console.log(`Ke5ucy's Allmap webserver running on http://localhost:${port}`);
});
// System panels that need a live connection (the Terminal's WebSocket) hook
// the HTTP server's upgrade requests here.
systemPanels.forEach((p) => {
  try {
    const mod = require(path.join(__dirname, 'system', p.folder, 'server.js'));
    if (typeof mod.attach === 'function') mod.attach(server);
  } catch (e) { console.error(`[system] ${p.id}: ${e.message}`); }
});
// Modules can do the same (Audio Routing streams the Pi's sound card to the browser).
loadedModules.forEach((m) => {
  try {
    const mod = require(path.join(__dirname, 'modules', m.folder, 'server.js'));
    if (typeof mod.attach === 'function') mod.attach(server, () => moduleRunning[m.id] === true);
  } catch (_) {}
});
