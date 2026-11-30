// Pi Status (Linux / Raspberry Pi only) - ported from DreadMap Pi's pi.js.
// Model, OS, uptime, addresses, CPU temperature and load, throttling, fan,
// RAM / swap, SD card, plus Reboot and Shut down.
//
// Fan: whichever is present -
//   - the Pi 5's stock fan (kernel cooling_device0, levels 0-4). The kernel's
//     own thermal governor keeps re-deciding the level, so a manual setting is
//     re-written every 500 ms until Auto is picked again; going back to Auto
//     writes the level the governor should be at for the current temperature
//     once (it doesn't reliably step back down by itself).
//   - an Argon FAN HAT (I2C bus 1, address 0x1a, one byte = 0-100 %). Nothing
//     drives it on its own, so Auto here is our own temperature curve.
// The chosen fan setting is saved and applied again after a restart.
//
// Root is needed for the stock fan level, reboot and shut down - the install
// script adds sudoers rules for exactly those commands (sudo -n, never asks).
//
// Exposes: GET /stats, POST /fan {level|percent: n|'auto'}, POST /reboot, POST /shutdown

const express = require('express');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const router = express.Router();
const moduleslog = require('../../moduleslog');

const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
let saved = { stockFanLevel: null, argonPercent: null };
try { saved = Object.assign(saved, JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))); } catch (_) {}
function persist() { try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(saved, null, 2)); } catch (_) {} }

const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } };

function readTempC() {
  const raw = readText('/sys/class/thermal/thermal_zone0/temp');
  return raw ? parseInt(raw.trim(), 10) / 1000 : null;
}

// ---- stock fan (cooling_device0)
const STOCK_CUR = '/sys/class/thermal/cooling_device0/cur_state';
const STOCK_MAX = '/sys/class/thermal/cooling_device0/max_state';
const FAN_TRIPS_C = [50, 60, 67.5, 75]; // Pi 5 stock trip points for levels 1-4
function correctLevelForTemp(t) { let l = 0; FAN_TRIPS_C.forEach((trip, i) => { if (t >= trip) l = i + 1; }); return l; }
function writeStockLevel(level) {
  const p = spawn('sudo', ['-n', '/usr/bin/tee', STOCK_CUR], { stdio: ['pipe', 'ignore', 'ignore'] });
  p.on('error', () => {});
  p.stdin.end(String(level) + '\n');
}
let stockTimer = null;
function setStockLevel(level) { // null = Auto
  if (stockTimer) { clearInterval(stockTimer); stockTimer = null; }
  saved.stockFanLevel = level; persist();
  if (level === null) { const t = readTempC(); if (t != null) writeStockLevel(correctLevelForTemp(t)); return; }
  writeStockLevel(level);
  stockTimer = setInterval(() => writeStockLevel(level), 500);
}
function fanRpm() {
  try {
    const base = '/sys/devices/platform/cooling_fan/hwmon';
    for (const d of fs.readdirSync(base)) {
      const v = readText(path.join(base, d, 'fan1_input'));
      if (v != null) return parseInt(v.trim(), 10);
    }
  } catch (_) {}
  return null;
}
function stockFanState() {
  const cur = readText(STOCK_CUR), max = readText(STOCK_MAX);
  if (cur == null || max == null) return null;
  const c = parseInt(cur, 10), m = parseInt(max, 10);
  return { kind: 'stock', level: c, maxLevel: m, pct: m > 0 ? Math.round((c / m) * 100) : 0, rpm: fanRpm(), setting: saved.stockFanLevel };
}

// ---- Argon FAN HAT
const ARGON_BUS = '1', ARGON_ADDR = '0x1a';
const ARGON_CURVE = [{ t: 45, p: 20 }, { t: 55, p: 40 }, { t: 65, p: 70 }, { t: 75, p: 100 }];
let argonAvailable = null, argonPercent = null, argonTimer = null;
function argonCurve(t) {
  if (t <= ARGON_CURVE[0].t) return ARGON_CURVE[0].p;
  for (let i = 1; i < ARGON_CURVE.length; i++) {
    if (t <= ARGON_CURVE[i].t) { const a = ARGON_CURVE[i - 1], b = ARGON_CURVE[i]; return Math.round(a.p + (t - a.t) / (b.t - a.t) * (b.p - a.p)); }
  }
  return 100;
}
function writeArgon(pct) {
  const v = Math.max(0, Math.min(100, Math.round(pct)));
  execFile('/usr/sbin/i2cset', ['-y', ARGON_BUS, ARGON_ADDR, String(v)], (err) => { if (!err) argonPercent = v; });
}
function setArgon(pct) { // null = Auto (our curve)
  if (argonTimer) { clearInterval(argonTimer); argonTimer = null; }
  saved.argonPercent = pct; persist();
  if (pct === null) { const t = readTempC(); if (t != null) writeArgon(argonCurve(t)); return; }
  writeArgon(pct);
  argonTimer = setInterval(() => writeArgon(pct), 2000);
}
execFile('/usr/sbin/i2cdetect', ['-y', ARGON_BUS], (err, out) => {
  argonAvailable = !err && /\b1a\b/.test(out || '');
  if (argonAvailable) setArgon(saved.argonPercent);
});
setInterval(() => { // Argon auto curve
  if (argonAvailable !== true || saved.argonPercent !== null) return;
  const t = readTempC(); if (t != null) writeArgon(argonCurve(t));
}, 5000);
if (saved.stockFanLevel !== null && stockFanState()) setStockLevel(saved.stockFanLevel);

// ---- CPU % since the previous /stats call (like top), not a 1-minute average
let lastCpu = null;
function cpuPct() {
  let idle = 0, total = 0;
  os.cpus().forEach((c) => { Object.values(c.times).forEach((t) => { total += t; }); idle += c.times.idle; });
  let pct = null;
  if (lastCpu && total > lastCpu.total) pct = Math.round((1 - (idle - lastCpu.idle) / (total - lastCpu.total)) * 100);
  lastCpu = { idle, total };
  return pct;
}

function memInfo() {
  const txt = readText('/proc/meminfo') || '';
  const kb = (k) => { const m = new RegExp('^' + k + ':\\s+(\\d+)', 'm').exec(txt); return m ? parseInt(m[1], 10) * 1024 : null; };
  return { totalBytes: kb('MemTotal'), availableBytes: kb('MemAvailable'), swapTotalBytes: kb('SwapTotal'), swapFreeBytes: kb('SwapFree') };
}

function osName() {
  const txt = readText('/etc/os-release') || '';
  const m = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(txt);
  return m ? m[1] : os.type();
}

function addresses() {
  const out = [];
  Object.entries(os.networkInterfaces()).forEach(([name, list]) => {
    (list || []).forEach((a) => { if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address }); });
  });
  return out;
}

// vcgencmd get_throttled bits: 0 under-voltage now, 1 frequency capped now,
// 2 throttled now, 3 soft temperature limit now; 16-19 = the same "since boot".
function throttled(cb) {
  execFile('vcgencmd', ['get_throttled'], { timeout: 3000 }, (err, out) => {
    const m = /0x([0-9a-f]+)/i.exec(out || '');
    if (err || !m) return cb(null);
    const v = parseInt(m[1], 16);
    const names = ['Under-voltage', 'Frequency capped', 'Throttled', 'Temperature limit'];
    cb({ raw: '0x' + m[1], now: names.filter((_, i) => v & (1 << i)), sinceBoot: names.filter((_, i) => v & (1 << (16 + i))) });
  });
}

router.get('/stats', (req, res) => {
  execFile('df', ['-B1', '/'], (err, dfOut) => {
    let sd = { totalBytes: null, usedBytes: null };
    const line = !err && dfOut.trim().split('\n')[1];
    if (line) { const p = line.split(/\s+/); sd = { totalBytes: parseInt(p[1], 10), usedBytes: parseInt(p[2], 10) }; }
    throttled((thr) => {
      res.json({
        model: (readText('/proc/device-tree/model') || '').replace(/\0/g, '').trim() || null,
        os: osName(), kernel: os.release(), hostname: os.hostname(),
        uptimeSeconds: os.uptime(), addresses: addresses(),
        tempC: readTempC(), cpuPct: cpuPct(), loadAvg: os.loadavg(), cores: os.cpus().length,
        throttled: thr,
        fan: stockFanState() || (argonAvailable ? { kind: 'argon', pct: argonPercent, setting: saved.argonPercent } : null),
        mem: memInfo(), sd
      });
    });
  });
});

router.post('/fan', (req, res) => {
  const b = req.body || {};
  if (stockFanState()) {
    const level = b.level === 'auto' || b.level == null ? null : parseInt(b.level, 10);
    if (level !== null && (isNaN(level) || level < 0 || level > 4)) return res.status(400).json({ error: 'level must be 0-4 or "auto"' });
    setStockLevel(level);
    moduleslog.log('piStatus', 'config', `Fan: ${level === null ? 'Auto' : 'level ' + level}`);
    return res.json({ ok: true, setting: level });
  }
  if (argonAvailable) {
    const pct = b.percent === 'auto' || b.percent == null ? null : parseInt(b.percent, 10);
    if (pct !== null && (isNaN(pct) || pct < 0 || pct > 100)) return res.status(400).json({ error: 'percent must be 0-100 or "auto"' });
    setArgon(pct);
    moduleslog.log('piStatus', 'config', `Fan: ${pct === null ? 'Auto' : pct + ' %'}`);
    return res.json({ ok: true, setting: pct });
  }
  res.status(404).json({ error: 'no fan found' });
});

function power(cmd, label, res) {
  moduleslog.log('piStatus', 'config', label);
  res.json({ ok: true });
  setTimeout(() => execFile('sudo', ['-n', cmd], (err) => { if (err) moduleslog.log('piStatus', 'error', `${label} failed: ${err.message}`); }), 300);
}
router.post('/reboot', (req, res) => power('/usr/sbin/reboot', 'Reboot', res));
router.post('/shutdown', (req, res) => power('/usr/sbin/poweroff', 'Shut down', res));

module.exports = router;
