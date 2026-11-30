// Network (Linux / Raspberry Pi only) - ported from DreadMap Pi's network.js.
//
// Up to 10 saved Wi-Fi networks, tried in priority order: each one is a real
// NetworkManager connection profile ("allmap-wifi-<n>", autoconnect priority
// 10 for the first down to 1 for the tenth), so NetworkManager itself does the
// connecting. Plus a fallback hotspot ("allmap-hotspot", the Pi's own access
// point with ipv4 shared) that NetworkManager never brings up on its own - the
// watchdog below does, after ~2 minutes with no Wi-Fi connection, and while
// it's up keeps trying the saved networks and drops back as soon as one works.
//
// First start after DreadMap: its "dreadmap-wifi-<n>" / "dreadmap-hotspot"
// profiles are renamed to ours and their SSIDs and passwords read back, so the
// saved list carries over.
//
// nmcli needs root to change connections: the install script adds a sudoers
// rule for /usr/bin/nmcli only (sudo -n, never prompts).
//
// Exposes: GET /status, GET /scan, POST /networks {networks:[{ssid,password}]},
//          POST /hotspot {ssid,password}, POST /connect-now

const express = require('express');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const moduleslog = require('../../moduleslog');

const DATA_DIR = path.join(__dirname, 'data');
const NETWORKS_PATH = path.join(DATA_DIR, 'networks.json');
const HOTSPOT_PATH = path.join(DATA_DIR, 'hotspot.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const MAX_NETWORKS = 10;
const PREFIX = 'allmap-wifi-';
const HOTSPOT = 'allmap-hotspot';
const WIFI = 'wlan0';

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return d; } };
const loadNetworks = () => { const a = readJson(NETWORKS_PATH, []); return Array.isArray(a) ? a.slice(0, MAX_NETWORKS) : []; };
const saveNetworks = (a) => { try { fs.writeFileSync(NETWORKS_PATH, JSON.stringify(a.slice(0, MAX_NETWORKS), null, 2)); } catch (_) {} };
const loadHotspot = () => readJson(HOTSPOT_PATH, null);
const saveHotspot = (c) => { try { fs.writeFileSync(HOTSPOT_PATH, JSON.stringify(c, null, 2)); } catch (_) {} };

function nmcli(args, asRoot) {
  const cmd = asRoot ? 'sudo' : '/usr/bin/nmcli';
  const full = asRoot ? ['-n', '/usr/bin/nmcli', ...args] : args;
  return new Promise((resolve, reject) => {
    execFile(cmd, full, { timeout: 25000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve((stdout || '').trim());
    });
  });
}
const root = (args) => nmcli(args, true);
// nmcli -t escapes ':' inside values as '\:'
const splitT = (line) => line.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ':'));

async function profileNames() {
  try { return (await nmcli(['-t', '-f', 'NAME', 'connection', 'show'])).split('\n').filter(Boolean); } catch (_) { return []; }
}

async function applyNetworks(networks) {
  const existing = (await profileNames()).filter((n) => n.startsWith(PREFIX));
  const wanted = networks.map((_, i) => PREFIX + i);
  for (const n of existing) if (!wanted.includes(n)) { try { await root(['connection', 'delete', n]); } catch (_) {} }
  for (let i = 0; i < networks.length; i++) {
    const name = PREFIX + i;
    if (!existing.includes(name)) await root(['connection', 'add', 'type', 'wifi', 'con-name', name, 'ifname', WIFI, 'ssid', networks[i].ssid]);
    else await root(['connection', 'modify', name, 'wifi.ssid', networks[i].ssid]);
    if (networks[i].password) await root(['connection', 'modify', name, 'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', networks[i].password]);
    else { try { await root(['connection', 'modify', name, 'remove', '802-11-wireless-security']); } catch (_) {} } // open network
    await root(['connection', 'modify', name, 'connection.autoconnect', 'yes', 'connection.autoconnect-priority', String(MAX_NETWORKS - i)]);
  }
}

async function applyHotspot(cfg) {
  const has = (await profileNames()).includes(HOTSPOT);
  if (!has) await root(['connection', 'add', 'type', 'wifi', 'con-name', HOTSPOT, 'ifname', WIFI, 'ssid', cfg.ssid, 'mode', 'ap']);
  else await root(['connection', 'modify', HOTSPOT, 'wifi.ssid', cfg.ssid]);
  await root(['connection', 'modify', HOTSPOT, 'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', cfg.password,
    'ipv4.method', 'shared', 'connection.autoconnect', 'no']);
}

// DreadMap's profiles -> ours, with their SSIDs / passwords read back.
async function migrateFromDreadMap() {
  const names = await profileNames();
  const old = names.filter((n) => /^dreadmap-wifi-\d+$/.test(n)).sort((a, b) => parseInt(a.split('-').pop(), 10) - parseInt(b.split('-').pop(), 10));
  const nets = loadNetworks();
  for (const n of old) {
    try {
      const out = await root(['-s', '-t', '-g', '802-11-wireless.ssid,802-11-wireless-security.psk', 'connection', 'show', n]);
      const [ssid, password] = out.split('\n');
      const target = PREFIX + nets.length;
      await root(['connection', 'modify', n, 'connection.id', target]);
      if (ssid && nets.length < MAX_NETWORKS) nets.push({ ssid, password: password || '' });
      moduleslog.log('piNetwork', 'config', `Took over DreadMap's Wi-Fi profile "${n}" (${ssid})`);
    } catch (e) { moduleslog.log('piNetwork', 'error', `Couldn't take over "${n}": ${e.message}`); }
  }
  if (old.length) saveNetworks(nets);
  if (names.includes('dreadmap-hotspot') && !names.includes(HOTSPOT)) {
    try {
      const out = await root(['-s', '-t', '-g', '802-11-wireless.ssid,802-11-wireless-security.psk', 'connection', 'show', 'dreadmap-hotspot']);
      const [ssid, password] = out.split('\n');
      await root(['connection', 'modify', 'dreadmap-hotspot', 'connection.id', HOTSPOT]);
      if (!loadHotspot() && ssid) saveHotspot({ ssid, password: password || '' });
      moduleslog.log('piNetwork', 'config', `Took over DreadMap's hotspot profile (${ssid})`);
    } catch (e) { moduleslog.log('piNetwork', 'error', `Couldn't take over the DreadMap hotspot: ${e.message}`); }
  }
}
migrateFromDreadMap().catch(() => {});

async function deviceStatus() {
  const out = await nmcli(['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'device', 'status']);
  return out.split('\n').filter(Boolean).map(splitT).map(([device, type, state, connection]) => ({ device, type, state, connection: connection || null }));
}
async function ipOf(dev) {
  try { return (await nmcli(['-t', '-g', 'IP4.ADDRESS', 'device', 'show', dev])).split('\n')[0].split('|')[0] || null; } catch (_) { return null; }
}

router.get('/status', async (req, res) => {
  let devices = [];
  try { devices = await deviceStatus(); } catch (e) { return res.status(500).json({ error: e.message }); }
  const wifi = devices.find((d) => d.device === WIFI) || null;
  const eth = devices.find((d) => d.type === 'ethernet') || null;
  let signal = null, ssid = null;
  try {
    const active = (await nmcli(['-t', '-f', 'ACTIVE,SSID,SIGNAL', 'device', 'wifi', 'list', '--rescan', 'no'])).split('\n').map(splitT).find((p) => p[0] === 'yes');
    if (active) { ssid = active[1]; signal = parseInt(active[2], 10); }
  } catch (_) {}
  res.json({
    networks: loadNetworks(), hotspot: loadHotspot(),
    wifi: wifi && { state: wifi.state, connection: wifi.connection, ssid, signal, ip: await ipOf(WIFI), onHotspot: wifi.connection === HOTSPOT },
    ethernet: eth && { device: eth.device, state: eth.state, connection: eth.connection, ip: await ipOf(eth.device) }
  });
});

router.get('/scan', async (req, res) => {
  try { await root(['device', 'wifi', 'rescan']); } catch (_) { /* busy scanning already - the list below is still fresh */ }
  try {
    const seen = new Set();
    const nets = (await nmcli(['-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list'])).split('\n').map(splitT)
      .map(([ssid, signal, security]) => ({ ssid, signal: Number(signal) || 0, secured: !!security && security !== '--' }))
      .filter((n) => n.ssid && !seen.has(n.ssid) && seen.add(n.ssid))
      .sort((a, b) => b.signal - a.signal);
    res.json({ networks: nets });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/networks', async (req, res) => {
  const nets = Array.isArray((req.body || {}).networks) ? req.body.networks.slice(0, MAX_NETWORKS) : [];
  for (const n of nets) {
    if (!n || typeof n.ssid !== 'string' || !n.ssid) return res.status(400).json({ error: 'every network needs an SSID' });
    if (n.password && n.password.length < 8) return res.status(400).json({ error: `"${n.ssid}": Wi-Fi passwords are at least 8 characters` });
  }
  try {
    await applyNetworks(nets);
    saveNetworks(nets);
    moduleslog.log('piNetwork', 'config', `Saved ${nets.length} Wi-Fi network(s)`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/hotspot', async (req, res) => {
  const ssid = String((req.body || {}).ssid || ''), password = String((req.body || {}).password || '');
  if (!ssid) return res.status(400).json({ error: 'the hotspot needs a name (SSID)' });
  if (password.length < 8) return res.status(400).json({ error: 'the hotspot password must be at least 8 characters' });
  try {
    await applyHotspot({ ssid, password });
    saveHotspot({ ssid, password });
    moduleslog.log('piNetwork', 'config', `Hotspot set to "${ssid}"`);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

let disconnectedStreak = 0;
async function trySaved() {
  const nets = loadNetworks();
  for (let i = 0; i < nets.length; i++) {
    try { await root(['connection', 'up', PREFIX + i]); disconnectedStreak = 0; return nets[i].ssid; } catch (_) { /* next */ }
  }
  return null;
}

router.post('/connect-now', async (req, res) => {
  const got = await trySaved();
  if (got) { moduleslog.log('piNetwork', 'config', `Connected to "${got}"`); return res.json({ ok: true, connected: got }); }
  res.status(404).json({ error: 'none of the saved networks can be reached right now' });
});

// Watchdog, every 30 s: 4 checks (~2 min) without Wi-Fi -> hotspot up; on the
// hotspot -> keep trying the saved networks, which drops the hotspot when one connects.
const CHECK_MS = 30000, GRACE_CHECKS = 4;
async function watchdog() {
  if (!loadHotspot()) return;
  let wifi;
  try { wifi = (await deviceStatus()).find((d) => d.device === WIFI); } catch (_) { return; }
  if (!wifi) return;
  if (wifi.connection === HOTSPOT) {
    const got = await trySaved();
    if (got) moduleslog.log('piNetwork', 'config', `Back on "${got}" - hotspot off`);
    return;
  }
  if (wifi.state === 'connected') { disconnectedStreak = 0; return; }
  if (++disconnectedStreak >= GRACE_CHECKS) {
    try { await root(['connection', 'up', HOTSPOT]); moduleslog.log('piNetwork', 'config', 'No saved Wi-Fi reachable - hotspot on'); } catch (_) {}
  }
}
setInterval(() => { watchdog().catch(() => {}); }, CHECK_MS);

module.exports = router;
