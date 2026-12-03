// ADS-B module - ported from DreadMap's aircraft.js (1090MHz) + dump978.js (978MHz/UAT)
// + online.js (adsb.lol), combined into one module per Ke5ucy's Allmap's module spec (one
// manifest, one entry router, own public/ panel+script). Real ADS-B emitter category
// decode from the raw Mode-S feed (not an online lookup), and an adsb.lol online
// fallback for when no SDR is heard.
//
// Device ownership (RTL-SDR dongles) belongs entirely to the Radio Control module now
// - this module owns ZERO devices/gain settings of its own. You connect/name a radio
// over there, and here you just pick which already-connected radio to use for 1090MHz
// and which for 978MHz. Talked to purely over HTTP (the same host this request itself
// came in on), not required()'d directly - if Radio Control isn't enabled/mounted, that
// call just 404s like any other module-to-module dependency would, instead of force-
// loading it regardless of whether the user selected it.
//
// 1090MHz points dump1090.exe at `--device tcp://localhost:<port>` (dump1090's
// own built-in remote-RTLSDR-over-TCP support) instead of a local USB index. 978MHz
// points its existing rtl_tcp-output bridge at that same kind of port instead of
// spawning its own rtl_tcp.exe - Radio Control's rtl_tcp instance IS the one it reads
// from now.

const express = require('express');
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const https = require('https');
const os = require('os');
const router = express.Router();

const activitylog = require('../../activitylog');
const moduleslog = require('../../moduleslog');
const { isOffline } = require('../../offlinecheck');

const platform = require('../../platform');

// Windows: the bundled bin/*.exe. Linux: readsb (1090, fed IQ samples on stdin
// by a bridge from Radio Control's rtl_tcp - readsb has no rtl_tcp input of its
// own) and dump978 / uat2json, bundled in bin/linux/ or installed system-wide.
const BIN_DIR = path.join(__dirname, 'bin');
const DUMP1090_EXE = path.join(BIN_DIR, '1090', 'dump1090.exe');
const DUMP1090_CWD = platform.IS_LINUX ? __dirname : path.join(BIN_DIR, '1090');
const READSB = platform.tool(null, 'readsb', BIN_DIR);
const DUMP978_EXE = platform.tool(path.join(BIN_DIR, '978', 'dump978.exe'), 'dump978', BIN_DIR);
const UAT2JSON_EXE = platform.tool(path.join(BIN_DIR, '978', 'uat2json.exe'), 'uat2json', BIN_DIR);

const DATA_DIR = path.join(__dirname, 'data');
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');
const JSON_DIR = path.join(os.tmpdir(), 'allmap-uat978');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
try { fs.mkdirSync(JSON_DIR, { recursive: true }); } catch (_) {}

// Orphan safety net - a hard kill of a previous run (Task Manager, crash) skips
// node's own 'exit' handler, leaving these bound to whatever port they had open.
platform.killStray(platform.IS_LINUX ? ['readsb', 'dump978', 'uat2json'] : ['dump1090', 'dump978', 'uat2json']);

// Linux: connects to Radio Control's rtl_tcp for a radio, tunes it (rtl_tcp's
// own 5-byte commands: 0x01 frequency, 0x02 sample rate), drops rtl_tcp's
// 12-byte greeting and streams the 8-bit IQ samples into `sink` (a decoder's
// stdin). Reconnects while keepGoing() says so. Returns { destroy() }.
// hooks.onFlowing(): samples are arriving. hooks.onDead(): none for 10 s, or
// twice in a row rtl_tcp closed without sending any (dongle unplugged) - the
// bridge then stops; the caller asks Radio Control to re-open the radio.
function iqBridge(port, freqHz, rateHz, sink, keepGoing, digitalAgc, hooks) {
  hooks = hooks || {};
  let sock = null, retry = null, dead = false;
  let flowing = false, lastData = 0, emptyCloses = 0;
  const startedAt = Date.now();
  const cmd = (c, v) => { const b = Buffer.alloc(5); b[0] = c; b.writeUInt32BE(v >>> 0, 1); return b; };
  function giveUp() {
    if (dead) return;
    dead = true; flowing = false;
    clearInterval(watchdog); if (retry) clearTimeout(retry); if (sock) sock.destroy();
    if (hooks.onDead) hooks.onDead();
  }
  const watchdog = setInterval(() => {
    const quietFor = Date.now() - (lastData || startedAt);
    if (quietFor > (flowing ? 10000 : 15000)) giveUp();
  }, 2000);
  function open() {
    if (dead || !keepGoing()) return;
    let skipped = 0, gotSamples = false;
    sock = net.createConnection(port, '127.0.0.1');
    sock.on('connect', () => {
      sock.write(cmd(0x02, rateHz)); sock.write(cmd(0x01, freqHz));
      sock.write(cmd(0x08, digitalAgc ? 1 : 0)); // RTL2832 digital AGC (radio's ADS-B setting)
    });
    sock.on('data', (chunk) => {
      if (skipped < 12) { const n = Math.min(12 - skipped, chunk.length); skipped += n; chunk = chunk.subarray(n); }
      if (chunk.length) {
        gotSamples = true; lastData = Date.now(); emptyCloses = 0;
        if (!flowing) { flowing = true; if (hooks.onFlowing) hooks.onFlowing(); }
        if (sink.writable) sink.write(chunk);
      }
    });
    const again = () => {
      sock = null;
      if (dead) return;
      if (!gotSamples && ++emptyCloses >= 2) return giveUp();
      if (keepGoing()) retry = setTimeout(open, 500);
    };
    sock.on('error', () => {});
    sock.on('close', again);
  }
  sink.on('error', () => {});
  open();
  return { destroy() { dead = true; clearInterval(watchdog); if (retry) clearTimeout(retry); if (sock) sock.destroy(); } };
}

// Decoder settings come from the radio in Radio Control: its gain plus the
// ADS-B decoder options saved on it (radio.adsb). null/absent = default here.
const DUMP1090_DEFAULTS = { phaseEnhance: true, dcFilter: true }; // tested 2026-11-30: phase enhance ~doubled planes; DC filter off = no decodes at all
const READSB_DEFAULT_PREAMBLE = os.cpus().length >= 4 ? 42 : 58; // readsb's own fast-CPU / standard values

// Windows: dump1090 talks rtl_tcp itself and, on connect, sends the gain in
// its own dump1090.cfg to the dongle, overriding the gain Radio Control
// started rtl_tcp with. So right before dump1090 starts, the cfg gets the
// radio's Radio Control gain (0 = auto) and its decoder options.
const DUMP1090_CFG = path.join(BIN_DIR, '1090', 'dump1090.cfg');
function setCfgLine(cfg, key, val) {
  const re = new RegExp('^' + key.replace(/-/g, '\\-') + '[ \\t]*=.*$', 'm');
  return re.test(cfg) ? cfg.replace(re, `${key} = ${val}`) : cfg + `\n${key} = ${val}\n`;
}
function writeDump1090Cfg(radio, loc) {
  const o = (radio && radio.adsb) || {};
  const pick = (k) => (o[k] === true || o[k] === false ? o[k] : DUMP1090_DEFAULTS[k]);
  let cfg = fs.readFileSync(DUMP1090_CFG, 'utf8');
  cfg = setCfgLine(cfg, 'gain', radio && Number(radio.gain) > 0 ? String(Number(radio.gain)) : 'auto');
  cfg = setCfgLine(cfg, 'phase-enhance', pick('phaseEnhance'));
  cfg = setCfgLine(cfg, 'DC-filter', pick('dcFilter'));
  if (loc) cfg = setCfgLine(cfg, 'homepos', `${loc.lat},${loc.lon}`);
  fs.writeFileSync(DUMP1090_CFG, cfg);
}
// Linux: readsb's options from the same settings.
function readsbOptionArgs(radio, loc) {
  const o = (radio && radio.adsb) || {};
  const args = ['--preamble-threshold', String(o.preamble || READSB_DEFAULT_PREAMBLE)];
  if (loc) args.push('--lat', String(loc.lat), '--lon', String(loc.lon));
  return args;
}
// Receiver location for the decoder: typed in / picked on the map ('manual'),
// the GPS module's current fix ('gps' - only if that module is loaded, running
// and has a fix; rounded to ~1 km so GPS jitter doesn't restart anything), or
// none. GPS is its own optional module, reached over HTTP like any other.
const ownPort = () => parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100;
async function resolveLocation(radio) {
  const o = (radio && radio.adsb) || {};
  const src = o.locSource || (typeof o.lat === 'number' ? 'manual' : 'none');
  if (src === 'manual' && typeof o.lat === 'number' && typeof o.lon === 'number') return { lat: o.lat, lon: o.lon };
  if (src === 'gps') {
    try {
      const r = await fetch(`http://localhost:${ownPort()}/api/modules/gps/status`);
      const g = r.ok ? await r.json() : null;
      if (g && g.hasFix && typeof g.lat === 'number' && typeof g.lon === 'number') {
        return { lat: Math.round(g.lat * 100) / 100, lon: Math.round(g.lon * 100) / 100 };
      }
    } catch (_) {}
  }
  return null;
}
// What the running decoder was started with - a change (gain, port, location
// or any decoder option) restarts it (see the radio watcher below).
const decoderSig = (r, loc) => JSON.stringify([r.port, r.gain, r.ppm, r.biasT, r.adsb || null, loc || null]);

// ---------------------------------------------------------------------------
// Settings - just which Radio Control radio is picked for each band, plus the
// aircraft table's own stale-timeout. No device/gain settings at all here.
// ---------------------------------------------------------------------------
let settings = { staleSeconds: 60, radioId1090: undefined, radioId978: undefined };
try {
  const saved = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  settings = Object.assign(settings, saved);
} catch (_) { /* no saved settings yet */ }
function saveSettings(patch) {
  settings = Object.assign({}, settings, patch);
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); } catch (_) {}
}

let aircraftStaleMs = (settings.staleSeconds > 0 ? settings.staleSeconds : 60) * 1000;

// Fetches Radio Control's radio list over HTTP (same host this request came in
// on) - never required() directly, so a disabled/not-running Radio Control
// just means this 404s/rejects, same as any other module dependency.
async function fetchRadios(reqHost) {
  const r = await fetch(`http://${reqHost}/api/modules/radioControl/radios`);
  if (!r.ok) throw new Error(`Radio Control returned ${r.status} - is it enabled and running?`);
  const radios = await r.json();
  return radios.filter((x) => x.type === 'rtl-sdr');
}

// ---------------------------------------------------------------------------
// Shared aircraft table - both radios merge into this one Map, tagged by freq
// ---------------------------------------------------------------------------
let aircraftState = new Map(); // hex -> {hex, flight, lat, lon, validposition, altitude, speed, track, squawk, messages, lastSeenAt, freq, category}

function pruneStale() {
  const now = Date.now();
  for (const [hex, entry] of aircraftState) {
    if (now - entry.lastSeenAt > aircraftStaleMs) aircraftState.delete(hex);
  }
}

// ===========================================================================
// 1090MHz (dump1090) - SBS feed (position/altitude/speed/etc) + raw Mode-S
// feed (ADS-B emitter category only - SBS format never carries it)
// ===========================================================================
const SBS_PORT = 30003;
const RAW_PORT = 30002;
const SBS_RECONNECT_DELAY_MS = 1500;

let proc1090 = null;
let radioId1090 = null; // the Radio Control radio currently in use for 1090MHz
let port1090 = null; // that radio's rtl_tcp port when 1090 was started
let sig1090 = null; // its gain/port/decoder settings then
let wantRadioId1090 = null;
let starting1090 = false;
let lastError1090 = null;
// What the 1090 decoder is really doing, for the panel: 'stopped', 'starting',
// 'running' (dump1090 has stayed connected 15 s / readsb is getting samples),
// 'retrying' (it failed, trying again), 'waiting' (the radio isn't sending -
// unplugged? - Radio Control was asked to re-open it; restarts when it does).
let state1090 = 'stopped';
let fails1090 = 0; // decoder failures in a row
let lastReport1090 = 0;
const CRASH_RESTART_DELAY_MS = 3000;
const RUNNING_AFTER_MS = 15000;

// The radio stopped sending: drop its planes now, and ask Radio Control to
// re-open it (it restarts rtl_tcp; if the dongle is gone it shows the radio as
// not responding and keeps trying). The watcher below restarts the decoder on
// the radio's new port once it's back.
function radioLost1090(id, why) {
  disconnectSbs();
  disconnectRaw();
  state1090 = 'waiting';
  lastError1090 = why;
  if (Date.now() - lastReport1090 < 60000) return;
  lastReport1090 = Date.now();
  moduleslog.log('adsb', 'error', `1090MHz: no data from the radio (${why}) - asking Radio Control to re-open it`);
  fetch(`http://localhost:${ownPort()}/api/modules/radioControl/radios/${encodeURIComponent(id)}/not-responding`, { method: 'POST' }).catch(() => {});
}

let sbsSocket = null, sbsBuffer = '', sbsReconnectTimer = null;
let rawSocket = null, rawBuffer = '', rawReconnectTimer = null;
let restartTimer1090 = null;

function parseSbsLine(line) {
  const f = line.split(',');
  if (f[0] !== 'MSG') return;
  const hexRaw = f[4];
  if (!hexRaw) return;
  const hex = hexRaw.toLowerCase();

  let entry = aircraftState.get(hex);
  const isNew = !entry;
  if (!entry) {
    entry = { hex, flight: '', lat: 0, lon: 0, validposition: 0, altitude: undefined, speed: undefined, track: undefined, squawk: '', messages: 0, freq: '1090' };
    aircraftState.set(hex, entry);
  }
  entry.messages++;
  entry.lastSeenAt = Date.now();

  if (f[10] && f[10].trim()) entry.flight = f[10].trim();
  if (f[11] !== '' && f[11] !== undefined) entry.altitude = parseInt(f[11], 10);
  if (f[12] !== '' && f[12] !== undefined) entry.speed = Math.round(parseFloat(f[12]));
  if (f[13] !== '' && f[13] !== undefined) entry.track = Math.round(parseFloat(f[13]));
  if (f[14] !== '' && f[15] !== '' && f[14] !== undefined && f[15] !== undefined) {
    entry.lat = parseFloat(f[14]);
    entry.lon = parseFloat(f[15]);
    entry.validposition = 1;
  }
  if (f[17] && f[17].trim()) entry.squawk = f[17].trim();

  if (isNew) {
    const parts = [hex.toUpperCase() + (entry.flight ? ' (' + entry.flight + ')' : '')];
    if (entry.altitude !== undefined) parts.push(entry.altitude + 'ft');
    if (entry.speed !== undefined) parts.push(entry.speed + 'kt');
    if (entry.track !== undefined) parts.push('trk ' + entry.track + '°');
    if (entry.squawk) parts.push('squawk ' + entry.squawk);
    parts.push(entry.validposition ? 'pos ' + entry.lat.toFixed(4) + ',' + entry.lon.toFixed(4) : 'no position yet');
    activitylog.log('adsb', 'rx', parts.join(', ') + ' heard');
  }
}

function connectSbs() {
  if (sbsReconnectTimer) { clearTimeout(sbsReconnectTimer); sbsReconnectTimer = null; }
  if (radioId1090 === null) return;
  const sock = net.createConnection(SBS_PORT, 'localhost');
  sbsSocket = sock;
  sock.on('data', (chunk) => {
    sbsBuffer += chunk.toString('utf8');
    const lines = sbsBuffer.split('\n');
    sbsBuffer = lines.pop();
    lines.forEach((line) => { if (line.trim()) parseSbsLine(line); });
  });
  const scheduleReconnect = () => {
    if (sbsSocket === sock) sbsSocket = null;
    if (radioId1090 !== null) sbsReconnectTimer = setTimeout(connectSbs, SBS_RECONNECT_DELAY_MS);
  };
  sock.on('error', scheduleReconnect);
  sock.on('close', scheduleReconnect);
}

function disconnectSbs() {
  if (sbsReconnectTimer) { clearTimeout(sbsReconnectTimer); sbsReconnectTimer = null; }
  if (sbsSocket) { sbsSocket.destroy(); sbsSocket = null; }
  for (const [hex, entry] of aircraftState) {
    if (entry.freq === '1090') aircraftState.delete(hex);
  }
  sbsBuffer = '';
}

// DF17/18 Extended Squitter identification messages (type code 1-4) carry an emitter
// category in the first ME byte: top 3 bits = type code (which "set"), bottom 3 bits =
// category within that set. Standard ICAO/DO-260B ADS-B table, broadcast by the
// aircraft itself - not an online lookup.
function parseRawLine(line) {
  const m = /^\*([0-9a-fA-F]+);$/.exec(line.trim());
  if (!m || m[1].length < 14) return;
  const bytes = Buffer.from(m[1], 'hex');
  const df = bytes[0] >> 3;
  if (df !== 17 && df !== 18) return;
  const hex = bytes.slice(1, 4).toString('hex');
  const tc = bytes[4] >> 3;
  if (tc < 1 || tc > 4) return;
  const category = bytes[4] & 0x07;
  const setLetter = { 1: 'D', 2: 'C', 3: 'B', 4: 'A' }[tc];
  const entry = aircraftState.get(hex);
  if (entry) entry.category = setLetter + category;
}

function connectRaw() {
  if (rawReconnectTimer) { clearTimeout(rawReconnectTimer); rawReconnectTimer = null; }
  if (radioId1090 === null) return;
  const sock = net.createConnection(RAW_PORT, 'localhost');
  rawSocket = sock;
  sock.on('data', (chunk) => {
    rawBuffer += chunk.toString('latin1');
    const lines = rawBuffer.split('\n');
    rawBuffer = lines.pop();
    lines.forEach((line) => { if (line.trim()) parseRawLine(line); });
  });
  const scheduleReconnect = () => {
    if (rawSocket === sock) rawSocket = null;
    if (radioId1090 !== null) rawReconnectTimer = setTimeout(connectRaw, SBS_RECONNECT_DELAY_MS);
  };
  sock.on('error', scheduleReconnect);
  sock.on('close', scheduleReconnect);
}

function disconnectRaw() {
  if (rawReconnectTimer) { clearTimeout(rawReconnectTimer); rawReconnectTimer = null; }
  if (rawSocket) { rawSocket.destroy(); rawSocket = null; }
  rawBuffer = '';
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function killAndWait(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.killed || proc.exitCode !== null) return resolve();
    proc._intentionalKill = true;
    // readsb can take 30+ s to quit (stuck reader thread) - force it after 2 s.
    const force = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, 2000);
    proc.once('exit', () => { clearTimeout(force); resolve(); });
    try { proc.kill(); } catch (_) { clearTimeout(force); resolve(); }
  });
}

async function stopDump1090() {
  if (restartTimer1090) { clearTimeout(restartTimer1090); restartTimer1090 = null; }
  wantRadioId1090 = null;
  disconnectSbs();
  disconnectRaw();
  await killAndWait(proc1090);
  proc1090 = null;
  radioId1090 = null;
  state1090 = 'stopped';
  lastError1090 = null;
  fails1090 = 0;
}

async function startDump1090(id, port, isRetry, radio) {
  if (starting1090) return;
  starting1090 = true;
  try {
    if (restartTimer1090) { clearTimeout(restartTimer1090); restartTimer1090 = null; }
    wantRadioId1090 = id;
    if (!isRetry) fails1090 = 0;
    disconnectSbs();
    disconnectRaw();
    await killAndWait(proc1090);
    proc1090 = null;
    radioId1090 = null;
    if (wantRadioId1090 !== id) return;

    state1090 = 'starting';
    port1090 = port;
    const loc = await resolveLocation(radio);
    if (wantRadioId1090 !== id) return;
    sig1090 = radio ? decoderSig(radio, loc) : null;
    if (!platform.IS_LINUX) {
      try { writeDump1090Cfg(radio, loc); } catch (e) { moduleslog.log('adsb', 'error', `1090MHz: could not write dump1090's settings: ${e.message}`); }
      // This dump1090 build won't start without its route database at a fixed
      // place, %TEMP%\dump1090\standing-data\results\ (routes.bin, airports.bin).
      // Ke5ucy's Allmap ships them in bin\1090\standing-data and puts them there if missing.
      try {
        const want = path.join(os.tmpdir(), 'dump1090', 'standing-data', 'results');
        for (const f of ['routes.bin', 'airports.bin']) {
          const dst = path.join(want, f), src = path.join(BIN_DIR, '1090', 'standing-data', f);
          if (!fs.existsSync(dst) && fs.existsSync(src)) { fs.mkdirSync(want, { recursive: true }); fs.copyFileSync(src, dst); }
        }
      } catch (e) { moduleslog.log('adsb', 'error', `1090MHz: could not put dump1090's route files in place: ${e.message}`); }
    }
    let output = '';
    const proc = platform.IS_LINUX
      ? spawn(READSB, ['--device-type', 'ifile', '--ifile', '-', '--iformat', 'UC8', '--net',
          '--net-ro-port', String(RAW_PORT), '--net-sbs-port', String(SBS_PORT), '--quiet',
          ...readsbOptionArgs(radio, loc)],
          { cwd: DUMP1090_CWD, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(DUMP1090_EXE, ['--net', '--device', `tcp://localhost:${port}`], { cwd: DUMP1090_CWD, windowsHide: true });
    proc1090 = proc; // before the bridge: it keeps going only while this is the current 1090 process
    if (platform.IS_LINUX) {
      proc._bridge = iqBridge(port, 1090000000, 2400000, proc.stdin, () => proc1090 === proc, !!(radio && radio.adsb && radio.adsb.digitalAgc), {
        onFlowing: () => { if (proc1090 === proc) { state1090 = 'running'; lastError1090 = null; fails1090 = 0; } },
        onDead: () => { if (proc1090 === proc) radioLost1090(id, 'no samples from rtl_tcp'); }
      });
      proc.once('close', () => proc._bridge.destroy());
      proc.on('error', (e) => { output += e.message + '\n'; });
    }
    radioId1090 = id;
    if (!platform.IS_LINUX) {
      // dump1090 quits when it loses rtl_tcp, so still running after 15 s = connected.
      setTimeout(() => { if (proc1090 === proc && proc.exitCode === null) { state1090 = 'running'; lastError1090 = null; fails1090 = 0; } }, RUNNING_AFTER_MS);
    }
    proc.stdout.on('data', (d) => { console.log(`[adsb/dump1090] ${d.toString().trim()}`); output += d.toString(); });
    proc.stderr.on('data', (d) => { console.log(`[adsb/dump1090] ${d.toString().trim()}`); output += d.toString(); });
    setTimeout(() => { if (radioId1090 === id) { connectSbs(); connectRaw(); } }, 1000);

    proc.on('close', (code) => {
      if (proc._intentionalKill) return;
      const lines = output.trim().split('\n').filter(Boolean);
      lastError1090 = lines[lines.length - 1] || `dump1090 exited unexpectedly (code ${code})`;
      moduleslog.log('adsb', 'error', `1090MHz: ${lastError1090}`);
      if (proc1090 !== proc) return;
      proc1090 = null; radioId1090 = null;
      disconnectSbs(); // its planes go now, not after "drop after"
      disconnectRaw();
      if (wantRadioId1090 !== id) { state1090 = 'stopped'; return; }
      fails1090++;
      if (fails1090 >= 2 && Date.now() - lastReport1090 >= 60000) {
        radioLost1090(id, lastError1090); // the watcher restarts it once the radio is back
        return;
      }
      state1090 = 'retrying';
      restartTimer1090 = setTimeout(() => { startDump1090(id, port, true, radio); }, fails1090 >= 2 ? 10000 : CRASH_RESTART_DELAY_MS);
    });
  } finally {
    starting1090 = false;
  }
}

// ===========================================================================
// 978MHz (UAT) - reads from Radio Control's already-running rtl_tcp for the
// chosen radio -> dump978.exe -> uat2json.exe chain. Does not auto-start
// without a previously saved radio (unlike 1090, guessing a default risks
// fighting 1090 for the same radio).
// ===========================================================================
const RTL_TCP_HEADER_BYTES = 12;

let radioId978 = null;
let port978 = null; // that radio's rtl_tcp port when 978 was started
let demodProc = null, jsonProc = null, tcpClient978 = null;
let pollTimer978 = null, connectRetryTimer978 = null;
let lastError978 = null;
let starting978 = false;

function pollAircraftJson978() {
  fs.readFile(path.join(JSON_DIR, 'aircraft.json'), 'utf8', (err, data) => {
    if (err) return;
    let parsed;
    try { parsed = JSON.parse(data); } catch (_) { return; }
    const list = (parsed.aircraft || []).map((a) => ({
      hex: (a.hex || '').replace(/^~/, ''),
      flight: a.flight || '', squawk: a.squawk || '',
      altitude: a.altitude, speed: a.speed, track: a.track,
      lat: a.lat, lon: a.lon, messages: a.messages
    }));
    mergeUatAircraft(list);
  });
}

function mergeUatAircraft(list) {
  const now = Date.now();
  const seenHex = new Set();
  list.forEach((a) => {
    if (!a.hex) return;
    seenHex.add(a.hex);
    let entry = aircraftState.get(a.hex);
    if (!entry || entry.freq !== '978') {
      entry = { hex: a.hex, flight: '', lat: 0, lon: 0, validposition: 0, altitude: undefined, speed: undefined, track: undefined, squawk: '', messages: 0, freq: '978' };
      aircraftState.set(a.hex, entry);
    }
    entry.lastSeenAt = now;
    entry.messages = a.messages;
    if (a.flight) entry.flight = a.flight;
    if (a.squawk) entry.squawk = a.squawk;
    if (typeof a.altitude === 'number') entry.altitude = a.altitude;
    if (typeof a.speed === 'number') entry.speed = a.speed;
    if (typeof a.track === 'number') entry.track = a.track;
    if (typeof a.lat === 'number' && typeof a.lon === 'number') {
      entry.lat = a.lat;
      entry.lon = a.lon;
      entry.validposition = 1;
    }
  });
  for (const [hex, entry] of aircraftState) {
    if (entry.freq === '978' && !seenHex.has(hex) && now - entry.lastSeenAt > aircraftStaleMs) {
      aircraftState.delete(hex);
    }
  }
}

function stop978() {
  return new Promise((resolve) => {
    if (pollTimer978) { clearInterval(pollTimer978); pollTimer978 = null; }
    if (connectRetryTimer978) { clearTimeout(connectRetryTimer978); connectRetryTimer978 = null; }
    if (tcpClient978) { tcpClient978.destroy(); tcpClient978 = null; }
    const procs = [demodProc, jsonProc];
    demodProc = jsonProc = null;
    radioId978 = null;
    let remaining = procs.filter(Boolean).length;
    if (remaining === 0) return resolve();
    procs.forEach((p) => {
      if (!p) return;
      p.once('exit', () => { if (--remaining <= 0) resolve(); });
      try { p.kill(); } catch (_) { if (--remaining <= 0) resolve(); }
    });
  });
}

function connectTcpBridge978(id, port) {
  const sock = net.createConnection(port, '127.0.0.1');
  tcpClient978 = sock;
  let skippedHeader = false;
  sock.on('connect', () => {
    connectRetryTimer978 = null;
    if (platform.IS_LINUX) { // tune the dongle: sample rate 2.083334 MS/s (0x02), 978 MHz (0x01)
      const cmd = (c, v) => { const b = Buffer.alloc(5); b[0] = c; b.writeUInt32BE(v, 1); return b; };
      sock.write(cmd(0x02, 2083334)); sock.write(cmd(0x01, 978000000));
    }
  });
  sock.on('data', (chunk) => {
    if (!skippedHeader) {
      skippedHeader = true;
      chunk = chunk.slice(RTL_TCP_HEADER_BYTES);
    }
    if (demodProc && demodProc.stdin.writable) demodProc.stdin.write(chunk);
  });
  sock.on('error', () => {
    if (radioId978 === id) connectRetryTimer978 = setTimeout(() => connectTcpBridge978(id, port), 500);
  });
  sock.on('close', () => { if (tcpClient978 === sock) tcpClient978 = null; });
}

async function start978(id, port) {
  if (starting978) return;
  starting978 = true;
  try {
    await stop978();
    radioId978 = id;
    port978 = port;
    lastError978 = null;

    demodProc = spawn(DUMP978_EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    jsonProc = spawn(UAT2JSON_EXE, [JSON_DIR], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    demodProc.stdout.pipe(jsonProc.stdin);

    const stderrBuf = { dump978: '', uat2json: '' };
    demodProc.stderr.on('data', (d) => { stderrBuf.dump978 += d.toString(); });
    jsonProc.stderr.on('data', (d) => { stderrBuf.uat2json += d.toString(); });

    let settled = false;
    function nameAndBlame(label, code, signal) {
      if (settled || radioId978 !== id) return;
      settled = true;
      const lines = stderrBuf[label].trim().split('\n').filter(Boolean);
      lastError978 = (lines.length ? `${label}: ${lines[lines.length - 1]}` : `${label} exited unexpectedly (code ${code}, signal ${signal})`);
      moduleslog.log('adsb', 'error', `978MHz: ${lastError978}`);
      stop978();
    }
    [['dump978', demodProc], ['uat2json', jsonProc]].forEach(([label, p]) => {
      p.on('error', (err) => {
        if (radioId978 !== id) return;
        lastError978 = `${label}: ${err.message || err}`;
        moduleslog.log('adsb', 'error', `978MHz: ${lastError978}`);
      });
      p.on('close', (code, signal) => nameAndBlame(label, code, signal));
    });

    connectTcpBridge978(id, port);
    pollTimer978 = setInterval(pollAircraftJson978, 1000);
    moduleslog.log('adsb', 'config', `978MHz (UAT) started, reading from Radio Control's radio on port ${port}`);
  } finally {
    starting978 = false;
  }
}

// ---------------------------------------------------------------------------
// Boot - reconnect whatever was last selected, if Radio Control already has
// that radio connected. Not a change to the "modules don't auto-start"
// principle beyond what this module already did before - left as a separate,
// later change (per direct instruction).
// ---------------------------------------------------------------------------
// At boot the web server isn't listening yet and Radio Control may still be
// starting / reconnecting its radios, so keep trying (every 5 s for up to
// 3 minutes) until each saved radio is found connected and started.
const BOOT_RETRY_MS = 5000, BOOT_RETRY_FOR_MS = 180000;
async function bootReconnect(startedAt) {
  if (!moduleOn) return;
  // No req object to read a host from at boot time - Radio Control is always
  // the same process, so localhost + this module's own known port works.
  // (webserver.js listens on a port passed as argv[2]; read the same way.)
  const ownPort = parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100;
  const host = `localhost:${ownPort}`;
  const want1090 = settings.radioId1090 && !radioId1090 && !wantRadioId1090; // wantRadioId1090 set = already starting / retrying on its own
  const want978 = settings.radioId978 && !radioId978;
  if (!want1090 && !want978) return; // nothing saved, or already running (picked by hand meanwhile)
  const giveUp = Date.now() - startedAt > BOOT_RETRY_FOR_MS;
  let radios = null;
  try { radios = await fetchRadios(host); } catch (_) { /* server or Radio Control not up yet */ }
  if (radios) {
    const ready = (id) => radios.find((x) => x.id === id && x.connected !== false);
    if (want1090) {
      const r = ready(settings.radioId1090);
      if (r) startDump1090(r.id, r.port, false, r);
      else if (giveUp) moduleslog.log('adsb', 'error', `1090MHz: previously-selected radio is no longer connected in Radio Control`);
    }
    if (want978) {
      const r = ready(settings.radioId978);
      if (r) start978(r.id, r.port);
      else if (giveUp) moduleslog.log('adsb', 'error', `978MHz: previously-selected radio is no longer connected in Radio Control`);
    }
  } else if (giveUp) {
    moduleslog.log('adsb', 'error', 'Could not reach Radio Control to reconnect the saved radios - is it loaded and running?');
  }
  if (!giveUp && ((settings.radioId1090 && !radioId1090 && !wantRadioId1090) || (settings.radioId978 && !radioId978))) {
    setTimeout(() => bootReconnect(startedAt), BOOT_RETRY_MS);
  }
}

// Module Manager Start / Stop. Stopping ADS-B stops its decoders and drops
// their planes; the saved 1090 / 978 radios are kept and started again on
// Start. Nothing is started at boot unless the module is running.
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
let moduleOn = false;
async function checkRunning() {
  try {
    const mods = await (await fetch(`${OWN}/api/modules`)).json();
    const me = mods.find((x) => x.id === 'adsb');
    const now = !!(me && me.running);
    if (now === moduleOn) return;
    moduleOn = now;
    if (now) { bootReconnect(Date.now()); return; }
    await stopDump1090();
    await stop978();
    for (const [hex, entry] of aircraftState) if (entry.freq === '978') aircraftState.delete(hex);
    moduleslog.log('adsb', 'config', 'Stopped - decoders closed');
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

// Radio Control re-opens a radio on a NEW rtl_tcp port whenever it's edited
// (gain, device) or disconnected/reconnected. Follow it: every 5 s, if the
// radio in use for 1090/978 is connected on a different port than the one
// its decoder was started with, restart that decoder on the new port.
setInterval(async () => {
  const id1090 = radioId1090 || wantRadioId1090, id978 = radioId978;
  if (!moduleOn || (!id1090 && !id978)) return;
  const ownPort = parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100;
  let radios;
  try { radios = await fetchRadios(`localhost:${ownPort}`); } catch (_) { return; }
  const now = (id) => radios.find((x) => x.id === id && x.connected !== false && x.port);
  const r1 = id1090 && now(id1090);
  const loc1 = r1 ? await resolveLocation(r1) : null;
  if (r1 && !starting1090 && (r1.port !== port1090 || decoderSig(r1, loc1) !== sig1090)) {
    moduleslog.log('adsb', 'config', r1.port !== port1090
      ? `1090MHz: radio "${r1.name}" moved to port ${r1.port} - following it`
      : `1090MHz: radio "${r1.name}" settings changed - restarting the decoder with them`);
    startDump1090(r1.id, r1.port, false, r1);
  }
  const r2 = id978 && now(id978);
  if (r2 && r2.port !== port978 && !starting978) {
    moduleslog.log('adsb', 'config', `978MHz: radio "${r2.name}" moved to port ${r2.port} - following it`);
    start978(r2.id, r2.port);
  }
}, 5000);

// ---------------------------------------------------------------------------
// Online (adsb.lol) - supplements the local SDR feed, only hit when the
// frontend's online toggle is on. Switched from OpenSky in DreadMap: OpenSky's
// category field was "no info" for ~93% of traffic, while adsb.lol has real
// categories for 99%+, so online-sourced planes get accurate icons too.
// ---------------------------------------------------------------------------
// adsb.lol's TLS handshake sometimes takes ~14 s (measured with curl directly,
// so it's their end); a request on an already-open connection takes < 1 s. So
// keep one connection open and reuse it - the panel polls every 5 s, which
// keeps it alive - and allow 20 s so a slow handshake finishes instead of
// being killed and started over. IPv4 only (it also publishes IPv6, and this
// network has no IPv6 internet).
const onlineAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 30000, maxSockets: 2, timeout: 120000 });
function getJsonIPv4(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const rq = https.get(url, { agent: onlineAgent, family: 4, headers: { Accept: 'application/json' } }, (r) => {
      if (r.statusCode !== 200) { r.resume(); return reject(Object.assign(new Error(`adsb.lol returned ${r.statusCode}`), { status: r.statusCode })); }
      let body = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { body += c; });
      r.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
      r.on('error', reject);
    });
    const timer = setTimeout(() => rq.destroy(new Error('adsb.lol timed out')), timeoutMs);
    rq.on('close', () => clearTimeout(timer));
    rq.on('error', reject);
  });
}

router.get('/online', async (req, res) => {
  // Never attempt this network call at all while offline, regardless of
  // whether the frontend's own online-data toggle is checked.
  if (isOffline()) return res.json([]);
  const { lamin, lomin, lamax, lomax } = req.query;
  if (!lamin || !lomin || !lamax || !lomax) return res.json([]);
  const lat = (parseFloat(lamin) + parseFloat(lamax)) / 2;
  const lon = (parseFloat(lomin) + parseFloat(lomax)) / 2;
  const latNm = (parseFloat(lamax) - lat) * 60;
  const lonNm = (parseFloat(lomax) - lon) * 60 * Math.cos(lat * Math.PI / 180);
  const dist = Math.min(250, Math.max(1, Math.round(Math.sqrt(latNm * latNm + lonNm * lonNm))));
  const url = `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}`;
  try {
    const data = await getJsonIPv4(url, 20000);
    const planes = (data.ac || [])
      .filter((a) => typeof a.lat === 'number' && typeof a.lon === 'number')
      .map((a) => ({
        hex: a.hex,
        flight: (a.flight || '').trim(),
        lon: a.lon,
        lat: a.lat,
        altitude: a.alt_baro === 'ground' ? undefined : a.alt_baro,
        speed: a.gs !== undefined ? Math.round(a.gs) : undefined,
        track: a.track !== undefined ? Math.round(a.track) : undefined,
        onGround: a.alt_baro === 'ground',
        category: a.category
      }));
    res.json(planes);
  } catch (err) {
    res.status(err.status || 502).json({ error: String(err.message || err) });
  }
});

// ---------------------------------------------------------------------------
// Radios (proxied from Radio Control, filtered to usable types) + aircraft data
// ---------------------------------------------------------------------------
router.get('/radios', async (req, res) => {
  try {
    res.json(await fetchRadios(req.get('host')));
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

router.get('/data', (req, res) => {
  pruneStale();
  res.json(Array.from(aircraftState.values()));
});

router.get('/status1090', (req, res) => {
  res.json({ radioId: radioId1090 || wantRadioId1090, state: (radioId1090 || wantRadioId1090) ? state1090 : 'stopped', staleSeconds: aircraftStaleMs / 1000, lastError: lastError1090 });
});

router.post('/stale-timeout', (req, res) => {
  const seconds = parseFloat(req.body.seconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return res.status(400).json({ error: 'seconds must be a positive number' });
  aircraftStaleMs = seconds * 1000;
  saveSettings({ staleSeconds: seconds });
  moduleslog.log('adsb', 'config', `Aircraft drop-from-table timeout changed to ${seconds}s`);
  res.json({ accepted: true, staleSeconds: seconds });
});

// ---------------------------------------------------------------------------
// Alerts: rules saved here (settings.json "alerts"), checked and played in the
// browser. Uploaded sounds live in data/sounds/.
// ---------------------------------------------------------------------------
const SOUNDS_DIR = path.join(DATA_DIR, 'sounds');
const BUILTIN_SOUNDS = ['chime', 'beep', 'double', 'ping', 'siren'];
const ALERT_CATS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'B1', 'B2', 'B3', 'B6', 'C1', 'C2'];
function listSounds() {
  try { return fs.readdirSync(SOUNDS_DIR).filter((f) => /\.(wav|mp3)$/i.test(f)).sort(); } catch (_) { return []; }
}
function cleanAlert(a) {
  a = a && typeof a === 'object' ? a : {};
  const num = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  const sounds = listSounds();
  let sound = String(a.sound || '');
  if (!(sound === '' || (sound.startsWith('builtin:') && BUILTIN_SOUNDS.includes(sound.slice(8))) || (sound.startsWith('file:') && sounds.includes(sound.slice(5))))) sound = '';
  return {
    id: String(a.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 20) || Math.random().toString(36).slice(2, 10),
    on: a.on !== false,
    name: String(a.name || '').slice(0, 40),
    calls: (Array.isArray(a.calls) ? a.calls : String(a.calls || '').split(/[\s,]+/)).map((c) => String(c).toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean).slice(0, 100),
    freqs: (Array.isArray(a.freqs) ? a.freqs : []).map(String).filter((f) => f === '1090' || f === '978'),
    cats: (Array.isArray(a.cats) ? a.cats : []).map(String).filter((c) => ALERT_CATS.includes(c)),
    altMode: ['above', 'below', 'between'].includes(a.altMode) ? a.altMode : '',
    altA: num(a.altA),
    altB: num(a.altB),
    sound,
    glow: !!a.glow,
    color: /^#[0-9a-f]{6}$/i.test(String(a.color || '')) ? String(a.color).toLowerCase() : '#ff5050'
  };
}
router.get('/alerts', (req, res) => {
  res.json({ alerts: Array.isArray(settings.alerts) ? settings.alerts : [], sounds: listSounds(), builtin: BUILTIN_SOUNDS });
});
router.put('/alerts', (req, res) => {
  const list = Array.isArray((req.body || {}).alerts) ? req.body.alerts.slice(0, 50).map(cleanAlert) : null;
  if (!list) return res.status(400).json({ error: 'alerts must be a list' });
  saveSettings({ alerts: list });
  moduleslog.log('adsb', 'config', `Alerts saved (${list.length})`);
  res.json({ alerts: list, sounds: listSounds(), builtin: BUILTIN_SOUNDS });
});
router.post('/sounds', express.raw({ type: '*/*', limit: '10mb' }), (req, res) => {
  const name = path.basename(String(req.query.name || '')).replace(/[^\w.\- ]/g, '_');
  if (!/\.(wav|mp3)$/i.test(name)) return res.status(400).json({ error: 'pick a .wav or .mp3 file' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'empty file' });
  try {
    fs.mkdirSync(SOUNDS_DIR, { recursive: true });
    fs.writeFileSync(path.join(SOUNDS_DIR, name), req.body);
  } catch (e) { return res.status(500).json({ error: e.message }); }
  moduleslog.log('adsb', 'config', `Alert sound uploaded: ${name}`);
  res.json({ name, sounds: listSounds() });
});
router.get('/sounds/:name', (req, res) => {
  const name = path.basename(req.params.name);
  if (!listSounds().includes(name)) return res.status(404).end();
  res.sendFile(path.join(SOUNDS_DIR, name));
});

router.post('/select1090', async (req, res) => {
  const radioId = req.body.radioId;
  let radios;
  try { radios = await fetchRadios(req.get('host')); } catch (e) { return res.status(502).json({ error: e.message }); }
  const radio = radios.find((r) => r.id === radioId);
  if (!radio) return res.status(400).json({ error: 'unknown radio - is it still connected in Radio Control?' });
  if (radioId978 === radioId) {
    return res.status(400).json({ error: 'that radio is already in use for 978MHz - pick a different one' });
  }
  startDump1090(radio.id, radio.port, false, radio);
  saveSettings({ radioId1090: radio.id });
  moduleslog.log('adsb', 'config', `1090MHz now using radio "${radio.name}"`);
  res.json({ accepted: true, radioId: radio.id });
});

router.post('/release1090', async (req, res) => {
  await stopDump1090();
  saveSettings({ radioId1090: null });
  res.json({ radioId: null });
});

router.get('/status978', (req, res) => {
  res.json({ radioId: radioId978, lastError: lastError978 });
});

router.post('/select978', async (req, res) => {
  const radioId = req.body.radioId;
  let radios;
  try { radios = await fetchRadios(req.get('host')); } catch (e) { return res.status(502).json({ error: e.message }); }
  const radio = radios.find((r) => r.id === radioId);
  if (!radio) return res.status(400).json({ error: 'unknown radio - is it still connected in Radio Control?' });
  if (radioId1090 === radioId) {
    return res.status(400).json({ error: 'that radio is already in use for 1090MHz - pick a different one' });
  }
  try {
    await start978(radio.id, radio.port);
    saveSettings({ radioId978: radio.id });
    res.json({ accepted: true, radioId: radio.id });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

router.post('/release978', async (req, res) => {
  await stop978();
  saveSettings({ radioId978: null });
  moduleslog.log('adsb', 'config', '978MHz (UAT) released');
  res.json({ radioId: null });
});

process.on('exit', () => { stopDump1090(); stop978(); });

module.exports = router;
