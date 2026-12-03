// Radio Control module - owns full control over physical radios so no other
// module needs its own device-picker/gain UI. A radio only ever ENTERS the
// list once it's actually been connected - there is still no "add an
// unconfigured radio" flow. Once it's in the list though, it stays there as
// a saved config even after you disconnect it: Disconnect releases the live
// connection (device/port freed) without forgetting the radio; Reconnect
// re-establishes it later without re-entering everything; Delete is the only
// thing that actually forgets it. This module has ZERO
// awareness of what a radio will be used for (1090 ADS-B vs 978 UAT vs
// APRS/CAT control vs anything else) - that's entirely up to whichever module
// later asks for its raw samples/bytes.
//
// Two radio types, each with its own idea of "full control":
//
//  - 'rtl-sdr': spawns rtl_tcp.exe bound to the chosen device index, serving
//    raw I/Q samples over a plain TCP socket on a port assigned per radio.
//    rtl_tcp is rtl-sdr's own standard tool for exactly this - decoupling
//    "who owns the USB device" from "who decodes the samples" - so a
//    consuming module (e.g. a fork of dump1090 with `--device tcp://host:port`
//    support) just points at that port instead of ever touching the device
//    directly.
//  - 'serial': opens the chosen COM port directly (via the `serialport`
//    library) at the chosen baud rate, and runs a plain raw-byte TCP
//    passthrough server next to it - bytes in from a TCP client go out to the
//    serial device, bytes back from the device go out to the TCP client. Same
//    idea as rtl_tcp, just for CAT-controlled radios (DigiRig, QDX, etc.)
//    instead of SDR dongles - no serial port is ever touched by any module
//    other than this one.
//
// This module never runs a decoder/protocol handler itself, for either type.
//
// Exposes: GET /devices?type=rtl-sdr|serial, GET /radios, POST /radios, DELETE /radios/:id

const express = require('express');
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { SerialPort } = require('serialport');
const router = express.Router();

const moduleslog = require('../../moduleslog');
const platform = require('../../platform');

// Windows: the bundled bin/rtlsdr/*.exe. Linux: the rtl-sdr package's rtl_tcp / rtl_test.
const BIN_DIR = path.join(__dirname, 'bin', 'rtlsdr');
const RTL_TCP_EXE = platform.tool(path.join(BIN_DIR, 'rtl_tcp.exe'), 'rtl_tcp', path.join(__dirname, 'bin'));
const RTL_TEST_EXE = platform.tool(path.join(BIN_DIR, 'rtl_test.exe'), 'rtl_test', path.join(__dirname, 'bin'));
const RTL_CWD = platform.IS_LINUX ? __dirname : BIN_DIR;

const DATA_DIR = path.join(__dirname, 'data');
const RADIOS_PATH = path.join(DATA_DIR, 'radios.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// Per-radio-model CAT presets live as standalone JSON files here, not as a
// hardcoded list in this file - drop a new <model>.json in to add a model to
// the picker, delete one to remove it. Re-read on every request so adding or
// removing a file takes effect without a restart.
const CAT_PROFILES_DIR = path.join(__dirname, 'catProfiles');
if (!fs.existsSync(CAT_PROFILES_DIR)) fs.mkdirSync(CAT_PROFILES_DIR, { recursive: true });

function listCatProfiles() {
  let files = [];
  try { files = fs.readdirSync(CAT_PROFILES_DIR).filter((f) => f.endsWith('.json')); } catch (_) { return []; }
  return files.map((f) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(CAT_PROFILES_DIR, f), 'utf8'));
      return { id: f.replace(/\.json$/, ''), ...data };
    } catch (e) {
      return null;
    }
  }).filter(Boolean);
}

// Orphan safety net - a hard kill of a previous run leaves these bound to
// whatever device they had open.
platform.killStray(['rtl_tcp', 'rtl_test']);

const TCP_BASE_PORT = 1300; // offset from rtlsdr's own default (1234) and the ADS-B module's 978-chain port (1235), so none can ever collide
let nextPort = TCP_BASE_PORT;

// radios: [{ id, name, type: 'rtl-sdr'|'serial', port, ...type-specific fields }]
// - persisted, but the live connection for each one is kept in a separate
// in-memory Map (a process/socket can't survive a JSON file, and shouldn't be
// assumed alive just because the file says so - see reconnectAll() below).
let radios = [];
try {
  const saved = JSON.parse(fs.readFileSync(RADIOS_PATH, 'utf8'));
  if (Array.isArray(saved)) radios = saved;
} catch (_) { /* no saved radios yet */ }
// wantConnected: what the user chose (Disconnect = false, Connect/add = true).
// Startup only reconnects radios the user wants connected; a radio that drops
// on its own (unplugged) keeps its choice. Radios saved before this field
// existed start from the connected state they were saved with.
radios.forEach((r) => { if (r.type !== 'soundcard' && typeof r.wantConnected !== 'boolean') r.wantConnected = !!r.connected; });

function persist() {
  try { fs.writeFileSync(RADIOS_PATH, JSON.stringify(radios, null, 2)); } catch (_) {}
}

const liveConnections = new Map(); // radio id -> { type, stop: () => Promise, onExit: (cb) => void }

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// --- RTL-SDR ---

function identifySdrDevices() {
  let out = '';
  try {
    out = execFileSync(RTL_TEST_EXE, ['-d', '99'], { cwd: RTL_CWD, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  } catch (err) {
    out = (err.stdout || '') + (err.stderr || '');
  }
  const devices = [];
  // "  0:  Nooelec, NESDR Nano 3, SN: stx:1090:0". A dongle another program
  // has open (Windows) lists with blank names ("  1:  , , SN: ?") - kept, but
  // marked unreadable, so it can't be mistaken for anything.
  const lineRe = /^\s*(\d+):\s+([^,\r\n]*),\s*([^,\r\n]*),\s*SN:\s*([^\r\n]*)/gm;
  let m;
  while ((m = lineRe.exec(out))) {
    const d = { index: parseInt(m[1], 10), manufacturer: m[2].trim(), product: m[3].trim(), serial: m[4].trim() };
    d.readable = !!(d.manufacturer || d.product) && /^[\x20-\x7e]*$/.test(d.serial);
    devices.push(d);
  }
  return devices;
}

// Which dongle a saved RTL-SDR radio is: its USB manufacturer / product /
// serial (radio.usb). Slot numbers (-d 0, 1 ...) shift when a dongle is
// unplugged or moved, so the radio's dongle is looked up by these each time
// it's opened - a radio never opens another dongle that took its slot.
const usbIdOf = (d) => ({ manufacturer: d.manufacturer, product: d.product, serial: d.serial });
const sameUsb = (a, b) => !!(a && b) && a.manufacturer === b.manufacturer && a.product === b.product && a.serial === b.serial;
function resolveRtlIndex(radio) {
  const devices = identifySdrDevices();
  if (!radio.usb) {
    // Saved before radios remembered their dongle: take the one in its slot
    // now, if it can be read, and remember it from here on.
    const d = devices.find((x) => x.index === radio.deviceIndex && x.readable);
    if (!d) throw new Error(`no dongle in slot ${radio.deviceIndex}`);
    radio.usb = usbIdOf(d);
    return d.index;
  }
  const matches = devices.filter((x) => x.readable && sameUsb(usbIdOf(x), radio.usb));
  if (!matches.length) throw new Error(`its dongle (${radio.usb.product || '?'}, SN ${radio.usb.serial || '?'}) isn't plugged in, or another program has it open`);
  const m = matches.find((x) => x.index === radio.deviceIndex) || matches[0];
  radio.deviceIndex = m.index;
  return m.index;
}

// ppm: frequency correction (the dongle's crystal error); biasT: 4.5 V up the
// coax for a powered LNA/filter (only dongles that have it - never with an
// antenna or splitter that shorts DC).
async function connectRtlSdr(deviceIndex, gain, ppm, biasT) {
  const port = nextPort++;
  const args = ['-d', String(deviceIndex), '-g', String(gain), '-p', String(port)];
  if (Number.isFinite(ppm) && ppm !== 0) args.push('-P', String(Math.round(ppm)));
  if (biasT === true) args.push('-T');
  const proc = spawn(RTL_TCP_EXE, args,
    { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, cwd: RTL_CWD });

  let stderrBuf = '';
  proc.stderr.on('data', (d) => { stderrBuf += d.toString(); });
  let exited = false;
  proc.once('exit', () => { exited = true; });

  // rtl_tcp has no "ready" signal - give it a moment to either bind its
  // listening socket or die trying (wrong/busy device, bad gain value, etc.)
  // before reporting success.
  await sleep(800);
  if (exited) {
    const lines = stderrBuf.trim().split('\n').filter(Boolean);
    throw new Error(lines[lines.length - 1] || 'rtl_tcp exited immediately');
  }

  return {
    port,
    conn: {
      type: 'rtl-sdr',
      // rtl_tcp (Linux) often ignores the normal stop signal, which left a
      // gain change / disconnect stuck waiting forever - force-kill it if it
      // hasn't quit within 1.5 s.
      stop: () => new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
        const force = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, 1500);
        proc.once('exit', () => { clearTimeout(force); resolve(); });
        try { proc.kill(); } catch (_) { clearTimeout(force); resolve(); }
      }),
      // Server shutting down: no time to wait, kill it outright.
      killNow: () => { try { proc.kill('SIGKILL'); } catch (_) {} },
      onExit: (cb) => proc.once('exit', cb)
    }
  };
}

// --- Serial (CAT-controlled radios: DigiRig, QDX, etc.) ---

async function identifySerialDevices() {
  const ports = await SerialPort.list();
  return ports.map((p) => {
    // Linux: /dev/ttyUSB0-style names can swap between boots, so use the
    // stable /dev/serial/by-id/<name> link when there is one.
    let portPath = p.path, friendly = p.friendlyName || '';
    if (platform.IS_LINUX && p.pnpId) {
      const byId = path.join('/dev/serial/by-id', p.pnpId);
      if (fs.existsSync(byId)) portPath = byId;
      if (!friendly) friendly = p.pnpId.replace(/^usb-/, '').replace(/_/g, ' ') + ' (' + path.basename(p.path) + ')';
    }
    return { path: portPath, manufacturer: p.manufacturer || '', friendlyName: friendly, serial: p.serialNumber || '' };
  });
}

async function connectSerial(comPath, baudRate, stopBits, reusePort) {
  const port = reusePort || nextPort++; // reusePort: reopening the same COM port keeps its TCP passthrough port
  // stopBits comes from the radio's CAT profile ("stopBits": 2 for the
  // FT-857/817 family, whose manual and Hamlib both specify 8N2); 1 otherwise.
  const serial = new SerialPort({ path: comPath, baudRate, stopBits: stopBits === 2 ? 2 : 1, autoOpen: false });

  await new Promise((resolve, reject) => {
    serial.open((err) => { if (err) reject(err); else resolve(); });
  });

  // Explicit rest state: DTR high, RTS low. Several radios (e.g. (tr)uSDX,
  // whose DTR line is wired straight to its microcontroller's reset pin)
  // depend on DTR being asserted HIGH just to run at all, not just to flash
  // firmware - left unset, some serial drivers leave it low/floating on
  // open, which holds a radio like that in permanent reset and makes it
  // deaf to every CAT command, not just one. RTS low is the normal
  // not-transmitting rest state for any radio that keys PTT off that line.
  await new Promise((resolve) => { serial.set({ dtr: true, rts: false }, () => resolve()); });

  const clients = new Set();
  serial.on('data', (chunk) => { clients.forEach((sock) => sock.write(chunk)); });
  let serialError = null;
  serial.on('error', (err) => { serialError = err; });

  // Passive status cache - a persistent listener (coexists fine with the
  // per-command listeners sendCatRaw temporarily adds; multiple 'data'
  // listeners all just see the same bytes, independently) that watches for
  // an IF; frame and parses it. This is what AI (Auto Information) mode is
  // for: once a profile turns it on, the radio pushes an IF; frame on its
  // own whenever something changes, so the virtual radio's live display can
  // read this cache (near-instant, no serial round-trip at all) instead of
  // sending its own getFrequency/getMode CAT commands into the same queue
  // everything else shares.
  let statusCache = {};
  let rxBuf = '';
  serial.on('data', (chunk) => {
    rxBuf += chunk.toString('latin1');
    let idx;
    while ((idx = rxBuf.indexOf(';')) !== -1) {
      const frame = rxBuf.slice(0, idx);
      rxBuf = rxBuf.slice(idx + 1);
      // IF; answer layout (Yaesu/Kenwood-family): "IF" + P1(3) + P2(9, VFO-A
      // Hz) + P3(5, clarifier) + P4(1) + P5(1) + P6(1, mode hex) + P7(1) +
      // P8(1) + P9(2) + P10(1) = 27 chars before the terminator. Older
      // radios (FT-950, FT-450) send an 8-digit P2, so 26 chars.
      if (frame.length >= 26 && frame.slice(0, 2).toUpperCase() === 'IF') {
        const digits = frame.length === 26 ? 8 : 9;
        const freqHz = parseInt(frame.slice(5, 5 + digits), 10);
        const modeCode = frame[12 + digits];
        if (!isNaN(freqHz)) statusCache = { freqHz, modeCode, updatedAt: Date.now() };
      }
    }
    if (rxBuf.length > 4096) rxBuf = ''; // guard against unbounded growth if garbage with no ';' ever arrives
  });

  const server = net.createServer((sock) => {
    clients.add(sock);
    sock.on('data', (chunk) => { if (serial.isOpen) serial.write(chunk); });
    sock.on('close', () => clients.delete(sock));
    sock.on('error', () => clients.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  let exitCbs = [];
  serial.once('close', () => { exitCbs.forEach((cb) => cb()); });

  return {
    port,
    conn: {
      type: 'serial',
      serial,
      getStatus: () => statusCache,
      stop: () => new Promise((resolve) => {
        server.close();
        clients.forEach((sock) => sock.destroy());
        if (!serial.isOpen) return resolve();
        serial.close(() => resolve());
      }),
      onExit: (cb) => exitCbs.push(cb)
    }
  };
}

function getCatProfile(radio) {
  if (!radio.catProfile) return null;
  return listCatProfiles().find((p) => p.id === radio.catProfile) || null;
}

// Fills a template like "FA{hz:9};" from { hz: 14250000 } -> "FA014250000;"
// - :N means zero-pad to N digits. Used for the ASCII CAT profiles' set*
// commands, which are templates rather than fixed strings (unlike pttOn/Off,
// getFrequency, etc. which are already-complete command strings).
function fillCatTemplate(template, vars) {
  return template.replace(/\{(\w+)(?::(\d+))?\}/g, (_, key, width) => {
    let v = String(vars[key]);
    if (width) v = v.padStart(parseInt(width, 10), '0');
    return v;
  });
}

// Writes a CAT command straight to the radio's own serial connection
// (bypassing nothing - the TCP passthrough clients still see the same bytes,
// this just also writes directly and optionally waits for a reply). Used by
// both PTT-by-CAT and the manual "send a CAT command" test route - neither
// hardcodes a single byte of any radio's actual command set; that all comes
// from the profile JSON picked for this radio.
//
// Queued per radio: the virtual radio panel polls several things (VFO-A,
// VFO-B, mode, S-meter, SWR, ...) on independent timers, all sharing the
// same serial connection. Without serializing them, two commands in flight
// at once would both listen on the same 'data' events and could each
// resolve with the other's reply - a real bug that looked like the meters
// "randomly fluctuating" when it was actually cross-talk between concurrent
// polls, not an actual changing reading.
const catQueues = new Map(); // COM port (serial radios) -> promise chain: one queue per port, since radios on it share the wire

function sendCatRaw(radio, payload, opts) {
  const key = (radio.type === 'serial' || radio.type === 'digirig') ? 'port:' + (radioPortPath.get(radio.id) || radio.comPath) : radio.id;
  const prev = catQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => { await ensureLineSettings(radio); return sendCatRawInner(radio, payload, opts); });
  catQueues.set(key, next.catch(() => {}));
  return next;
}

function sendCatRawInner(radio, payload, { expectResponse = false, timeoutMs = 1200, expectBytes = 0 } = {}) {
  const conn = liveConnections.get(radio.id);
  if (!conn || !conn.serial || !conn.serial.isOpen) throw new Error('radio not connected');
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let timer = null;
    function finish() {
      conn.serial.removeListener('data', onData);
      resolve(buf);
    }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (expectResponse) {
        clearTimeout(timer);
        // Binary radios reply with a known number of bytes - stop the moment
        // they're all here instead of waiting out a quiet window. Text radios
        // (no expectBytes) still use the 150 ms quiet window.
        if (expectBytes && buf.length >= expectBytes) return finish();
        timer = setTimeout(finish, 150); // short quiet window so a multi-chunk reply is fully gathered
      }
    }
    if (expectResponse) conn.serial.on('data', onData);
    conn.serial.write(payload, (err) => {
      if (err) { if (expectResponse) conn.serial.removeListener('data', onData); return reject(err); }
      if (!expectResponse) return resolve(null);
      timer = setTimeout(finish, timeoutMs);
    });
  });
}

// Resolves a named logical command ('pttOn', 'getFrequency', 'setFrequency',
// 'getMode', 'setMode', ...) against a profile's catCommands block into the
// actual bytes/string to send, and whether a reply should be waited for.
// Nothing here is radio-specific - it's just following whatever shape that
// profile's JSON declares (ascii-semicolon templates, or binary-5byte hex
// arrays for the older Yaesu protocol).
function profileStopBits(catProfileId) {
  if (!catProfileId) return 1;
  const p = listCatProfiles().find((x) => x.id === catProfileId);
  return p && p.stopBits === 2 ? 2 : 1;
}

// Turns a binary reply into a value per the profile's "<cmd>Decode" spec, so
// the panel gets a plain number/name instead of parsing bytes itself:
//   {"type":"bcd","from":0,"length":4,"multiplier":10} -> number (e.g. Hz)
//   {"type":"byteMap","index":4,"map":"modeValues"}    -> name whose hex code matches
//     optional "mask": "0x7F" -> compare only those bits (FT-817: bit 7 = narrow flag)
//   {"type":"nibble","index":0}                        -> low 4 bits (0-15)
//     optional "high": true -> the high 4 bits instead (FT-817/857 TX metering BD: SWR)
// "tx" in a spec says whether the reply shows the radio transmitting (see txFromReply).
function decodeBinaryReply(buf, spec, cc) {
  if (!buf || !spec) return null;
  if (spec.type === 'bcd') {
    const from = spec.from || 0, len = spec.length || 4;
    if (buf.length < from + len) return null;
    let n = 0;
    for (let i = from; i < from + len; i++) {
      const hi = buf[i] >> 4, lo = buf[i] & 15;
      if (hi > 9 || lo > 9) return null;
      n = n * 100 + hi * 10 + lo;
    }
    return n * (spec.multiplier || 1);
  }
  if (spec.type === 'byteMap') {
    if (buf.length <= spec.index) return null;
    const map = cc[spec.map] || {};
    const b = spec.mask ? buf[spec.index] & parseInt(spec.mask, 16) : buf[spec.index];
    const name = Object.keys(map).find((k) => parseInt(map[k], 16) === b);
    return name || ('0x' + b.toString(16).padStart(2, '0'));
  }
  if (spec.type === 'nibble') {
    if (buf.length <= (spec.index || 0)) return null;
    const b = buf[spec.index || 0];
    // "zeroWhenBitSet": n -> report 0 while bit n is 1. FT-857 TX status
    // (F7): bit 7 = 1 means PTT off, and the power nibble is garbage (reads
    // 15) then - Hamlib likewise only trusts it while transmitting.
    if (Number.isInteger(spec.zeroWhenBitSet) && ((b >> spec.zeroWhenBitSet) & 1) === 1) return 0;
    return spec.high ? (b >> 4) & 15 : b & 15;
  }
  return null;
}

// Whether a binary reply shows the radio transmitting, per the spec's "tx":
//   {"bitClear": 7}       -> transmitting while bit 7 of byte 0 is 0 (FT-857 TX status F7)
//   {"byteEquals": "0xFF"} -> transmitting when byte 0 is FF (FT-817/857 RX status E7 answers
//                            FF while transmitting - its S-meter nibble then reads 15)
//   {"minBytes": 2}       -> transmitting when at least 2 bytes came (TX metering BD: 2 bytes
//                            in transmit, 1 in receive)
// undefined = the spec doesn't say. The virtual radio uses it to blank the S-meter in
// transmit and the SWR meter in receive.
function txFromReply(buf, spec) {
  const t = spec && spec.tx;
  if (!t || !buf) return undefined;
  if (Number.isInteger(t.minBytes)) return buf.length >= t.minBytes;
  if (!buf.length) return undefined;
  if (t.byteEquals) return buf[0] === parseInt(t.byteEquals, 16);
  if (Number.isInteger(t.bitClear)) return ((buf[0] >> t.bitClear) & 1) === 0;
  return undefined;
}

function resolveCatCommand(profile, command, value) {
  const cc = profile && profile.catCommands;
  if (!cc) throw new Error(`"${profile ? profile.id : '(none)'}" has no catCommands defined`);

  // Generic by design: a profile author adds whatever key they want
  // (getSMeter, splitOn, lockOff, swapVfo, ...) and it's immediately usable
  // here with zero code changes - nothing about any specific radio or
  // command is hardcoded. A plain string field is a fixed command; a
  // "<name>Template" field takes a value (frequency, power level, etc.);
  // "setMode" specifically looks up modeValues since a mode is a named
  // choice, not a number.
  if (cc.format === 'ascii-semicolon') {
    if (typeof cc[command] === 'string') {
      return { payload: cc[command], expectResponse: /^(get|read)/i.test(command) };
    }
    const templateKey = command + 'Template';
    if (typeof cc[templateKey] === 'string') {
      if (command === 'setMode') {
        const code = cc.modeValues && cc.modeValues[value];
        if (!code) throw new Error(`unknown mode "${value}" for this profile`);
        return { payload: fillCatTemplate(cc[templateKey], { mode: code }), expectResponse: false };
      }
      const vmap = cc[command + 'Values'];
      const v = vmap && vmap[value] !== undefined ? vmap[value] : value;
      return { payload: fillCatTemplate(cc[templateKey], { hz: v, value: v }), expectResponse: false };
    }
    throw new Error(`"${command}" is not defined for this profile`);
  }

  if (cc.format === 'binary-5byte') {
    const decode = cc[command + 'Decode'] || null;
    const bytesKey = command + 'Bytes';
    // "ackMs": radios like the FT-857 answer every SET command with a 1-byte
    // ack (00 accepted / F0 rejected). If nobody waits for it, that byte lands
    // in front of the NEXT command's reply and shifts its decode. With ackMs
    // set, set commands wait (that long at most) for their own ack, exactly
    // as Hamlib does with read_ack after every send.
    const ackMs = Number(cc.ackMs) || 0;
    const isGet = /^(get|read)/i.test(command);
    if (Array.isArray(cc[bytesKey])) {
      const expectBytes = isGet ? ((decode && decode.replyBytes) || 0) : (ackMs > 0 ? 1 : 0);
      // a decode "timeoutMs" shortens the wait for replies that are sometimes shorter than
      // replyBytes (TX metering: 1 byte in receive) - otherwise every poll would wait out the full timeout
      return { payload: Buffer.from(cc[bytesKey].map((h) => parseInt(h, 16))), expectResponse: isGet || ackMs > 0, timeoutMs: isGet ? ((decode && decode.timeoutMs) || undefined) : ackMs, expectBytes, decode, isAck: !isGet && ackMs > 0 };
    }
    // "<name>BytesTemplate": an array of literal hex bytes plus tokens:
    //   "{freqBcd}" -> the value (Hz) divided by "<name>UnitHz" (default 10),
    //                  written as 8 BCD digits = 4 bytes, most significant
    //                  first (FT-857/817 Set Frequency, e.g. 14.23456 MHz ->
    //                  01 42 34 56)
    //   "{mode}"    -> modeValues[value] (a hex byte like "0x01")
    //   "{map}"     -> "<name>Values"[value] as a hex byte (dropdown choices)
    //   "{bcd4}"    -> 4 BCD digits = 2 bytes: "<name>Values"[value] if that
    //                  is a digit string (e.g. CTCSS "0885" = 88.5 Hz, DCS
    //                  "0023"), else |value| / "<name>UnitHz" (default 10)
    //   "{sign}"    -> 0x00 for value >= 0, 0x01 for negative (clarifier)
    // "<name>Values" may also hold plain numbers for "{freqBcd}" (named
    // presets such as "600 kHz": "600000").
    const tplKey = command + 'BytesTemplate';
    if (Array.isArray(cc[tplKey])) {
      const vmap = cc[command + 'Values'];
      const unit = Number(cc[command + 'UnitHz']) || 10;
      const numeric = () => {
        const v = vmap && vmap[value] !== undefined ? Number(vmap[value]) : Number(value);
        if (!Number.isFinite(v)) throw new Error(`"${value}" is not a valid value for ${command}`);
        return v;
      };
      const pushBcd = (digits) => { for (let i = 0; i < digits.length; i += 2) out.push((parseInt(digits[i], 10) << 4) | parseInt(digits[i + 1], 10)); };
      const out = [];
      cc[tplKey].forEach((tok) => {
        if (tok === '{freqBcd}') {
          const n = Math.round(numeric() / unit);
          if (!Number.isFinite(n) || n < 0 || n > 99999999) throw new Error(`frequency ${value} out of range`);
          pushBcd(String(n).padStart(8, '0'));
        } else if (tok === '{bcd4}') {
          let digits;
          if (vmap && typeof vmap[value] === 'string' && /^\d{4}$/.test(vmap[value])) digits = vmap[value];
          else {
            const n = Math.round(Math.abs(numeric()) / unit);
            if (n > 9999) throw new Error(`${value} out of range for ${command}`);
            digits = String(n).padStart(4, '0');
          }
          pushBcd(digits);
        } else if (tok === '{sign}') {
          out.push(numeric() < 0 ? 0x01 : 0x00);
        } else if (tok === '{map}') {
          if (!vmap || vmap[value] === undefined) throw new Error(`unknown choice "${value}" for ${command}`);
          out.push(parseInt(vmap[value], 16));
        } else if (tok === '{mode}') {
          const code = cc.modeValues && cc.modeValues[value];
          if (!code) throw new Error(`unknown mode "${value}" for this profile`);
          out.push(parseInt(code, 16));
        } else {
          out.push(parseInt(tok, 16));
        }
      });
      return { payload: Buffer.from(out), expectResponse: ackMs > 0, timeoutMs: ackMs || undefined, expectBytes: ackMs > 0 ? 1 : 0, decode: null, isAck: ackMs > 0 };
    }
    throw new Error(`"${command}" is not defined for this profile`);
  }

  throw new Error(`unsupported CAT format "${cc.format}"`);
}

// PTT: 'rts' and 'dtr' key the radio by toggling that serial line (what
// DigiRig and most CAT-capable radios use for hardware PTT); 'cat' sends the
// radio's own profile-defined PTT command over the same serial connection
// instead of touching a line at all; 'vox' means the radio keys itself off
// the audio signal alone - there is no line or command to send, so this is a
// no-op kept only so the UI has something to show/select.
async function setPtt(radio, on) {
  if (!radio || (radio.type !== 'serial' && radio.type !== 'digirig')) throw new Error('PTT only applies to serial/digirig radios');
  if (radio.pttMethod === 'vox' || !radio.pttMethod) return; // nothing to toggle

  if (radio.pttMethod === 'cat') {
    const profile = getCatProfile(radio);
    if (!profile) throw new Error('this radio has no CAT profile selected');
    const { payload, expectResponse, timeoutMs, expectBytes } = resolveCatCommand(profile, on ? 'pttOn' : 'pttOff');
    await sendCatRaw(radio, payload, { expectResponse, timeoutMs, expectBytes }); // consumes the ack on radios that send one
    return;
  }

  const conn = liveConnections.get(radio.id);
  if (!conn || !conn.serial || !conn.serial.isOpen) throw new Error('radio not connected');
  const opts = radio.pttMethod === 'dtr' ? { dtr: !!on } : { rts: !!on };
  conn.serial.set(opts);
}

function disconnectConnection(conn) {
  if (!conn) return Promise.resolve();
  return conn.stop();
}

// A COM port belongs to the interface (the DigiRig / CAT cable), not to a
// radio. Radios are just config on that interface - CAT profile, baud rate,
// PTT method - and any number can be saved on the same COM port. The port is
// opened once for the interface (one CAT queue, one TCP passthrough port) and
// stays open while any radio on it is connected; switching radios never
// closes it. Only one radio is physically on the interface at a time; the
// radio a command is for has its baud/stop bits applied to the port first
// (see ensureLineSettings).
function isSerialLikeRadio(r) { return r.type === 'serial' || r.type === 'digirig'; }
const sharedPorts = new Map(); // comPath -> { conn, port, baudRate, stopBits, users: Set<radio id>, opening }
const radioPortPath = new Map(); // radio id -> comPath it currently uses (survives an edit of radio.comPath)

function watchSharedPort(comPath, sp, conn) {
  conn.onExit(() => { if (sharedPorts.get(comPath) === sp && sp.conn === conn) sharedPorts.delete(comPath); });
}

async function acquirePort(radio) {
  const comPath = radio.comPath;
  let sp = sharedPorts.get(comPath);
  if (!sp) {
    const stopBits = profileStopBits(radio.catProfile);
    const baud = parseInt(radio.baudRate, 10) || 9600;
    sp = { conn: null, port: null, baudRate: baud, stopBits, users: new Set(), opening: null };
    sp.opening = connectSerial(comPath, baud, stopBits);
    sharedPorts.set(comPath, sp);
    try {
      const r = await sp.opening;
      sp.conn = r.conn; sp.port = r.port;
      watchSharedPort(comPath, sp, r.conn);
    } catch (e) {
      if (sharedPorts.get(comPath) === sp) sharedPorts.delete(comPath);
      throw e;
    }
  } else if (!sp.conn) {
    await sp.opening; // the port is being opened right now (another radio on it, or a reopen)
    if (!sp.conn) throw new Error(`${comPath} could not be opened`);
  }
  sp.users.add(radio.id);
  radioPortPath.set(radio.id, comPath);
  return { port: sp.port, conn: sp.conn };
}

// The radio stops using its port; the port closes when nobody uses it.
async function releaseRadioPort(radio) {
  const comPath = radioPortPath.get(radio.id);
  radioPortPath.delete(radio.id);
  liveConnections.delete(radio.id); // first, so the port closing isn't logged as an unexpected disconnect
  const sp = comPath && sharedPorts.get(comPath);
  if (!sp) return;
  sp.users.delete(radio.id);
  if (sp.users.size === 0) {
    sharedPorts.delete(comPath);
    await disconnectConnection(sp.conn);
  }
}

// Before a radio's CAT command: put the shared port at that radio's baud
// rate and stop bits. Baud changes in place; stop bits need the port
// reopened (same TCP passthrough port), and every radio on it is moved to
// the new connection.
async function ensureLineSettings(radio) {
  if (!isSerialLikeRadio(radio)) return;
  const comPath = radioPortPath.get(radio.id);
  const sp = comPath && sharedPorts.get(comPath);
  if (!sp || !sp.conn) return;
  const wantBaud = parseInt(radio.baudRate, 10) || 9600;
  const wantStop = profileStopBits(radio.catProfile);
  if (wantStop !== sp.stopBits) {
    const users = [...sp.users];
    users.forEach((id) => liveConnections.delete(id));
    const old = sp.conn;
    sp.conn = null; // so the old connection closing isn't taken as the port going away, and acquirePort waits
    sp.opening = (async () => { await disconnectConnection(old); return connectSerial(comPath, wantBaud, wantStop, sp.port); })();
    let r;
    try {
      r = await sp.opening;
    } catch (e) {
      if (sharedPorts.get(comPath) === sp) sharedPorts.delete(comPath);
      users.forEach((id) => { radioPortPath.delete(id); const u = radios.find((x) => x.id === id); if (u) { u.connected = false; delete u.port; } });
      persist();
      moduleslog.log('radioControl', 'error', `Reopening ${comPath} for "${radio.name}" (stop bits ${wantStop}) failed: ${e.message}`);
      throw e;
    }
    sp.conn = r.conn; sp.port = r.port; sp.baudRate = wantBaud; sp.stopBits = wantStop;
    watchSharedPort(comPath, sp, r.conn);
    users.forEach((id) => {
      liveConnections.set(id, r.conn); wireConnExit(id, r.conn);
      const u = radios.find((x) => x.id === id); if (u) u.port = r.port;
    });
    return;
  }
  if (wantBaud !== sp.baudRate) {
    await new Promise((resolve, reject) => sp.conn.serial.update({ baudRate: wantBaud }, (err) => (err ? reject(err) : resolve())));
    sp.baudRate = wantBaud;
  }
}

// Reconnect every persisted radio at boot - a restart shouldn't silently
// orphan radios other modules were already pointed at. The previous process's
// own rtl_tcp/serial handle can take a moment to actually release the device
// after it's killed, so a failure gets retried a few times before the radio
// is given up on and dropped from the list (see the "no unconnected radio
// ever" rule) - a transient race on restart shouldn't permanently wipe it.
const RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 1500;

async function reconnectOne(r) {
  const isSerialLike = r.type === 'serial' || r.type === 'digirig';
  if (r.type === 'soundcard') return { port: undefined, conn: null }; // nothing to reconnect
  for (let attempt = 1; attempt <= RECONNECT_ATTEMPTS; attempt++) {
    try {
      return isSerialLike
        ? await acquirePort(r)
        : await connectRtlSdr(resolveRtlIndex(r), r.gain, r.ppm, r.biasT);
    } catch (e) {
      if (attempt === RECONNECT_ATTEMPTS) throw e;
      await sleep(RECONNECT_DELAY_MS);
    }
  }
}

// A radio that fails to reconnect at boot (device unplugged, port busy,
// etc.) is kept in the saved list, just marked disconnected - matching the
// same "Disconnect keeps the config" behavior as the explicit button, not
// treated as a reason to forget it. Soundcard radios have nothing to
// reconnect and are always considered connected.
async function reconnectAll() {
  for (const r of radios) {
    if ((r.type === 'serial' || r.type === 'digirig') && !r.pttMethod) r.pttMethod = 'vox'; // backward-compat default for radios saved before this field existed
    if (r.type === 'soundcard') { r.connected = true; continue; }
    if (r.wantConnected === false) { r.connected = false; delete r.port; continue; } // disconnected by the user - stays that way
    try {
      const result = await reconnectOne(r);
      r.port = result.port;
      r.connected = true;
      liveConnections.set(r.id, result.conn);
      wireConnExit(r.id, result.conn);
      console.log(`[radioControl] reconnected "${r.name}" on port ${r.port}`);
    } catch (e) {
      r.connected = false;
      moduleslog.log('radioControl', 'error', `Could not reconnect "${r.name}" on restart after ${RECONNECT_ATTEMPTS} attempts - kept as disconnected: ${e.message}`);
    }
  }
  persist();
}

function wireConnExit(id, conn) {
  conn.onExit(() => {
    if (liveConnections.get(id) !== conn) return; // superseded already
    liveConnections.delete(id);
    const r = radios.find((x) => x.id === id);
    if (r) {
      r.connected = false;
      moduleslog.log('radioControl', 'error', `Radio "${r.name}" disconnected unexpectedly`);
      persist();
      if (r.type === 'rtl-sdr' && r.wantConnected !== false && !rtlLost.has(r.id)) rtlRetryLater(r); // e.g. unplugged: reconnect when it's back
    }
  });
}

// An RTL-SDR dongle that stops sending (unplugged): a module using the radio
// reports it (POST /radios/:id/not-responding), or its rtl_tcp quits. Its
// rtl_tcp is restarted; while the dongle is gone that fails, the radio shows
// as not responding, and it's tried again every 10 s until the dongle is back
// - or the user disconnects or deletes the radio.
const RTL_RETRY_MS = 10000;
const rtlLost = new Map(); // radio id -> retry timer (null while a re-open is running)
async function reopenRtl(radio) {
  const conn = liveConnections.get(radio.id);
  liveConnections.delete(radio.id);
  if (conn) await disconnectConnection(conn);
  try {
    const result = await connectRtlSdr(resolveRtlIndex(radio), radio.gain, radio.ppm, radio.biasT);
    if (!moduleOn) { await disconnectConnection(result.conn); throw new Error('module stopped'); }
    radio.port = result.port;
    radio.connected = true;
    liveConnections.set(radio.id, result.conn);
    wireConnExit(radio.id, result.conn);
    return true;
  } catch (_) {
    radio.connected = false;
    delete radio.port;
    return false;
  } finally {
    persist();
  }
}
function rtlRetryLater(radio) {
  if (!moduleOn) { rtlLost.delete(radio.id); return; }
  if (rtlLost.get(radio.id)) return; // already scheduled
  rtlLost.set(radio.id, setTimeout(async () => {
    rtlLost.set(radio.id, null);
    const r = radios.find((x) => x.id === radio.id);
    if (!r || r.wantConnected === false || r.connected) { rtlLost.delete(radio.id); return; }
    if (await reopenRtl(r)) {
      rtlLost.delete(r.id);
      moduleslog.log('radioControl', 'config', `"${r.name}" is back - connected on port ${r.port}`);
    } else rtlRetryLater(r);
  }, RTL_RETRY_MS));
}
async function rtlNotResponding(radio, why) {
  if (!moduleOn || radio.type !== 'rtl-sdr' || radio.wantConnected === false || rtlLost.has(radio.id)) return;
  rtlLost.set(radio.id, null);
  if (await reopenRtl(radio)) {
    rtlLost.delete(radio.id);
    moduleslog.log('radioControl', 'config', `"${radio.name}" ${why} - restarted it, now on port ${radio.port}`);
    return;
  }
  moduleslog.log('radioControl', 'error', `"${radio.name}" ${why} and can't be opened (unplugged?) - shown as not responding, trying again every 10 s`);
  rtlRetryLater(radio);
}

// Module Manager Start / Stop. Stopping Radio Control closes every radio it
// opened (rtl_tcp, COM ports), so nothing keeps using them - ADS-B, APRS etc.
// stop getting data. Which radios the user wants connected (wantConnected) is
// kept, and Start opens those again. Nothing is opened at boot unless the
// module is running.
const OWN = `http://localhost:${parseInt(process.env.ALLMAP_PORT, 10) || parseInt(process.argv[2], 10) || 3100}`;
let moduleOn = false;
let lifecycle = Promise.resolve(); // opening and closing never overlap
async function closeAll() {
  for (const t of rtlLost.values()) if (t) clearTimeout(t);
  rtlLost.clear();
  for (const r of radios) {
    if (r.type === 'soundcard') continue;
    if (isSerialLikeRadio(r)) await releaseRadioPort(r);
    else {
      const conn = liveConnections.get(r.id);
      liveConnections.delete(r.id); // first, so it isn't logged as an unexpected disconnect
      await disconnectConnection(conn);
    }
    r.connected = false;
    delete r.port;
  }
  persist();
}
async function checkRunning() {
  try {
    const mods = await (await fetch(`${OWN}/api/modules`)).json();
    const me = mods.find((x) => x.id === 'radioControl');
    const now = !!(me && me.running);
    if (now === moduleOn) return;
    moduleOn = now;
    lifecycle = lifecycle.then(() => (now ? reconnectAll() : closeAll()))
      .then(() => moduleslog.log('radioControl', 'config', now ? 'Started - radios opened' : 'Stopped - all radios closed'))
      .catch((e) => moduleslog.log('radioControl', 'error', `${now ? 'Start' : 'Stop'}: ${e.message}`));
  } catch (_) { /* server still starting */ }
}
setInterval(checkRunning, 3000);
setTimeout(checkRunning, 1500);

router.get('/devices', async (req, res) => {
  const type = req.query.type || 'rtl-sdr';
  if (type === 'serial') return res.json(await identifySerialDevices());
  if (type === 'rtl-sdr') return res.json(identifySdrDevices());
  res.status(400).json({ error: 'unsupported radio type' });
});

router.get('/radios', (req, res) => {
  res.json(radios.map((r) => (rtlLost.has(r.id) ? Object.assign({}, r, { notResponding: true }) : r)));
});

// A module using an RTL-SDR radio gets no samples from it (e.g. ADS-B).
router.post('/radios/:id/not-responding', (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  if (radio.type !== 'rtl-sdr') return res.status(400).json({ error: 'only RTL-SDR radios' });
  rtlNotResponding(radio, 'stopped sending samples');
  res.json({ accepted: true });
});

// The passive status cache (populated by connectSerial's IF; frame parser,
// typically fed by AI/Auto-Information push mode) - reading this costs
// nothing on the actual serial connection, unlike /cat which always writes
// a real command and waits. Empty {} for a radio whose profile never turns
// AI on or that isn't a serial radio at all.
router.get('/radios/:id/status', (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  const conn = liveConnections.get(radio.id);
  res.json(conn && conn.getStatus ? conn.getStatus() : {});
});

router.get('/catProfiles', (req, res) => {
  res.json(listCatProfiles());
});

router.post('/radios', async (req, res) => {
  const { name, type } = req.body || {};
  if (!name || typeof name !== 'string') return res.status(400).json({ error: 'name is required' });

  if (type === 'rtl-sdr') {
    const index = parseInt(req.body.deviceIndex, 10);
    if (isNaN(index)) return res.status(400).json({ error: 'deviceIndex is required' });
    const gainVal = Number.isFinite(parseFloat(req.body.gain)) ? parseFloat(req.body.gain) : 0;
    const dev = identifySdrDevices().find((d) => d.index === index);
    if (!dev || !dev.readable) return res.status(400).json({ error: 'that dongle is not plugged in, or another program has it open' });
    if (radios.some((r) => r.type === 'rtl-sdr' && (r.usb ? sameUsb(r.usb, usbIdOf(dev)) : r.deviceIndex === index))) {
      return res.status(400).json({ error: 'that dongle is already saved as another radio' });
    }
    try {
      const { port, conn } = await connectRtlSdr(index, gainVal);
      const radio = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), name, type: 'rtl-sdr', deviceIndex: index, usb: usbIdOf(dev), gain: gainVal, port, connected: true, wantConnected: true };
      liveConnections.set(radio.id, conn);
      wireConnExit(radio.id, conn);
      radios.push(radio);
      persist();
      moduleslog.log('radioControl', 'config', `Connected radio "${name}" (device ${index}) on port ${port}`);
      return res.json(radio);
    } catch (e) {
      moduleslog.log('radioControl', 'error', `Failed to connect device ${index} as "${name}": ${e.message}`);
      return res.status(500).json({ error: e.message });
    }
  }

  if (type === 'serial' || type === 'digirig') {
    const comPath = req.body.comPath;
    if (!comPath || typeof comPath !== 'string') return res.status(400).json({ error: 'comPath is required' });
    const baudRate = parseInt(req.body.baudRate, 10) || 9600;
    const pttMethod = ['rts', 'dtr', 'vox', 'cat'].includes(req.body.pttMethod) ? req.body.pttMethod : 'vox';
    const catProfile = typeof req.body.catProfile === 'string' && req.body.catProfile ? req.body.catProfile : null;
    try {
      // Same COM port as other saved radios (e.g. one DigiRig, several radios) is fine - it's opened once and used by all of them.
      const radio = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), name, type, comPath, baudRate, pttMethod, catProfile, connected: true, wantConnected: true };
      const { port, conn } = await acquirePort(radio);
      radio.port = port;
      liveConnections.set(radio.id, conn);
      wireConnExit(radio.id, conn);
      radios.push(radio);
      persist();
      moduleslog.log('radioControl', 'config', `Connected radio "${name}" (${comPath} @ ${baudRate}) on port ${port}`);
      return res.json(radio);
    } catch (e) {
      moduleslog.log('radioControl', 'error', `Failed to connect ${comPath} as "${name}": ${e.message}`);
      return res.status(500).json({ error: e.message });
    }
  }

  if (type === 'soundcard') {
    // No serial port, no CAT, no TCP passthrough - the radio is keyed purely
    // by VOX off whatever audio a consuming module plays/records through the
    // OS's own sound device. Nothing here to open or hold a handle on; this
    // module just gives it a name/id so other modules can pick it like any
    // other radio.
    const radio = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), name, type: 'soundcard', pttMethod: 'vox', connected: true };
    radios.push(radio);
    persist();
    moduleslog.log('radioControl', 'config', `Added soundcard/VOX radio "${name}"`);
    return res.json(radio);
  }

  res.status(400).json({ error: 'unsupported radio type' });
});

router.post('/radios/:id/ptt', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  try {
    await setPtt(radio, !!(req.body || {}).on);
    res.json({ ok: true, pttMethod: radio.pttMethod });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Generic CAT command send/query, driven entirely by whatever catCommands
// this radio's profile declares - command is a logical name ('pttOn',
// 'getFrequency', 'setFrequency', 'getMode', 'setMode', 'lockOn', ...), not a
// raw byte string, so this route works unchanged for any future profile.
// This is also what powers the panel's "Test connection" button.
router.post('/radios/:id/cat', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  if (radio.type !== 'serial' && radio.type !== 'digirig') return res.status(400).json({ error: 'CAT only applies to serial/digirig radios' });
  const profile = getCatProfile(radio);
  if (!profile) return res.status(400).json({ error: 'this radio has no CAT profile selected' });

  const { command, value } = req.body || {};
  if (!command) return res.status(400).json({ error: 'command is required' });

  try {
    const { payload, expectResponse, timeoutMs, expectBytes, decode, isAck } = resolveCatCommand(profile, command, value);
    const result = await sendCatRaw(radio, payload, { expectResponse, timeoutMs, expectBytes });
    const response = result == null ? null : { hex: result.toString('hex'), ascii: result.toString('latin1') };
    if (response && decode) {
      const tx = txFromReply(result, decode);
      if (tx !== undefined) response.tx = tx;
      // an S-meter reply made while transmitting is not a reading - no value then
      const v = decode.tx && decode.tx.byteEquals && tx ? null : decodeBinaryReply(result, decode, profile.catCommands);
      if (v !== null) response.value = v;
    }
    if (isAck && result && result.length && result[0] === 0xf0) {
      return res.status(409).json({ error: 'radio rejected the command (ack F0)', sent: payload.toString('hex'), response });
    }
    res.json({ ok: true, sent: Buffer.isBuffer(payload) ? payload.toString('hex') : payload, response });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Releases the live connection but keeps the radio as a saved config -
// the device/port is free for other software to use, and the radio stays
// in the list (marked disconnected) so it can be reconnected later without
// re-entering its port/baud/profile.
router.post('/radios/:id/disconnect', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  if (radio.type === 'soundcard') return res.status(400).json({ error: 'soundcard radios have nothing to disconnect' });
  if (isSerialLikeRadio(radio)) {
    await releaseRadioPort(radio); // the COM port stays open while other radios on it are connected
  } else {
    const conn = liveConnections.get(radio.id);
    liveConnections.delete(radio.id);
    await disconnectConnection(conn);
  }
  radio.connected = false;
  radio.wantConnected = false; // remembered: not reconnected on restart
  delete radio.port;
  persist();
  moduleslog.log('radioControl', 'config', `Disconnected radio "${radio.name}" (kept as saved config)`);
  res.json(radio);
});

// Re-establishes the live connection for a previously-saved, currently
// disconnected radio - same device/port/baud/profile it already had.
router.post('/radios/:id/reconnect', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  if (radio.connected) return res.status(400).json({ error: 'already connected' });
  radio.wantConnected = true; // the user wants it connected - also tried again on restart if this attempt fails
  try {
    const result = await reconnectOne(radio);
    radio.port = result.port;
    radio.connected = true;
    liveConnections.set(radio.id, result.conn);
    wireConnExit(radio.id, result.conn);
    persist();
    moduleslog.log('radioControl', 'config', `Reconnected radio "${radio.name}" on port ${radio.port}`);
    res.json(radio);
  } catch (e) {
    persist(); // keeps wantConnected
    moduleslog.log('radioControl', 'error', `Failed to reconnect "${radio.name}": ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// Edits a saved radio's config. name/pttMethod/catProfile apply live, no
// reconnect needed. Changing anything that actually identifies the
// connection itself (comPath/deviceIndex/baudRate/gain) re-opens it with
// the new settings if it's currently connected, same as a fresh connect.
const RECONNECT_AFFECTING_FIELDS = ['comPath', 'deviceIndex', 'baudRate', 'gain', 'ppm', 'biasT'];

// ADS-B decoder settings saved on an RTL-SDR radio (ADS-B reads them from the
// radio list and applies them to its decoder; changing them never re-opens
// rtl_tcp). null/absent = the decoder's default.
function cleanAdsbOptions(o) {
  o = o && typeof o === 'object' ? o : {};
  const num = (v, lo, hi) => { const n = parseFloat(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const bool = (v) => (v === true || v === false ? v : null);
  const out = {
    locSource: ['none', 'manual', 'gps'].includes(o.locSource) ? o.locSource : 'none',
    lat: num(o.lat, -90, 90), lon: num(o.lon, -180, 180),
    digitalAgc: bool(o.digitalAgc), phaseEnhance: bool(o.phaseEnhance), dcFilter: bool(o.dcFilter),
    preamble: num(o.preamble, 40, 400)
  };
  if (out.lat === null || out.lon === null || out.locSource !== 'manual') out.lat = out.lon = null;
  if (out.locSource === 'manual' && out.lat === null) out.locSource = 'none';
  if (out.preamble !== null) out.preamble = Math.round(out.preamble);
  return out;
}
router.put('/radios/:id', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  const body = req.body || {};

  if (typeof body.name === 'string' && body.name.trim()) radio.name = body.name.trim();
  if (['rts', 'dtr', 'vox', 'cat'].includes(body.pttMethod)) radio.pttMethod = body.pttMethod;
  if (typeof body.catProfile === 'string' || body.catProfile === null) radio.catProfile = body.catProfile || null;
  if (radio.type === 'rtl-sdr' && body.adsb !== undefined) radio.adsb = cleanAdsbOptions(body.adsb);
  if (body.ppm !== undefined) body.ppm = Math.round(parseFloat(body.ppm)) || 0;
  if (body.biasT !== undefined) body.biasT = body.biasT === true;
  if (body.ppm !== undefined && radio.ppm === undefined && body.ppm === 0) radio.ppm = 0;
  if (body.biasT !== undefined && radio.biasT === undefined && body.biasT === false) radio.biasT = false;

  const needsReconnect = RECONNECT_AFFECTING_FIELDS.some((f) => body[f] !== undefined && body[f] !== radio[f]);
  if (needsReconnect) {
    if (radio.type === 'rtl-sdr') {
      if (body.deviceIndex !== undefined) { radio.deviceIndex = parseInt(body.deviceIndex, 10); delete radio.usb; } // a different dongle: remembered on reconnect
      if (body.gain !== undefined) radio.gain = parseFloat(body.gain);
      if (body.ppm !== undefined) radio.ppm = body.ppm;
      if (body.biasT !== undefined) radio.biasT = body.biasT;
    } else if (radio.type === 'serial' || radio.type === 'digirig') {
      if (body.comPath !== undefined) radio.comPath = body.comPath;
      if (body.baudRate !== undefined) radio.baudRate = parseInt(body.baudRate, 10);
    }
    if (radio.connected) {
      if (isSerialLikeRadio(radio)) {
        await releaseRadioPort(radio); // leaves the old COM port open if other radios still use it
      } else {
        const conn = liveConnections.get(radio.id);
        liveConnections.delete(radio.id);
        await disconnectConnection(conn);
      }
      radio.connected = false;
      try {
        const result = await reconnectOne(radio);
        radio.port = result.port;
        radio.connected = true;
        liveConnections.set(radio.id, result.conn);
        wireConnExit(radio.id, result.conn);
      } catch (e) {
        persist();
        moduleslog.log('radioControl', 'error', `Edited "${radio.name}" but could not reconnect with new settings: ${e.message}`);
        return res.status(500).json({ error: `Saved, but couldn't reconnect with the new settings: ${e.message}`, radio });
      }
    }
  }

  persist();
  moduleslog.log('radioControl', 'config', `Edited radio "${radio.name}"`);
  res.json(radio);
});

// ---------------------------------------------------------------------------
// EEPROM access for radios whose CAT can read/write it (FT-857 family: 0xBB
// read / 0xBC write, both on 16-bit words at an even address - Hamlib's
// ft857_read_eeprom / set_level do exactly this). Everything here is driven
// by the profile's "eeprom" block, and WRITES are fenced in three ways:
//   1. only settings declared in the profile can be written (no raw address
//      writes from the panel, ever);
//   2. a full EEPROM backup must already exist in data/<profile>-eeprom/;
//   3. read-modify-write keeps the other byte of the word and the other bits
//      of the byte, then re-reads and fails loudly if the byte isn't what was
//      written.
const hexNum = (h) => (typeof h === 'number' ? h : parseInt(h, 16));

async function eepromReadWord(radio, ep, addr) {
  const even = addr & 0xFFFE;
  const payload = Buffer.from([even >> 8, even & 0xFF, 0, 0, hexNum(ep.readOpcode)]);
  const r = await sendCatRaw(radio, payload, { expectResponse: true, timeoutMs: 300, expectBytes: 2 });
  if (!r || r.length < 2) throw new Error(`no EEPROM reply at 0x${addr.toString(16)}`);
  return [r[0], r[1]];
}
async function eepromReadByte(radio, ep, addr) {
  const w = await eepromReadWord(radio, ep, addr);
  return w[addr & 1];
}
async function eepromWriteByte(radio, ep, addr, value) {
  const even = addr & 0xFFFE;
  const w = await eepromReadWord(radio, ep, even);
  w[addr & 1] = value & 0xFF;
  const payload = Buffer.from([even >> 8, even & 0xFF, w[0], w[1], hexNum(ep.writeOpcode)]);
  const ack = await sendCatRaw(radio, payload, { expectResponse: true, timeoutMs: 300, expectBytes: 1 });
  if (ack && ack.length && ack[0] === 0xF0) throw new Error('radio rejected the EEPROM write (F0)');
  const check = await eepromReadByte(radio, ep, addr);
  if (check !== (value & 0xFF)) throw new Error(`EEPROM verify failed at 0x${addr.toString(16)}: wrote 0x${(value & 0xFF).toString(16)}, read 0x${check.toString(16)}`);
}

function eepromBackupDir(profile) { return path.join(DATA_DIR, `${profile.id}-eeprom`); }
function hasEepromBackup(profile) {
  try { return fs.readdirSync(eepromBackupDir(profile)).some((f) => /^backup-.*\.bin$/.test(f)); } catch (_) { return false; }
}

async function catGet(radio, profile, command) {
  const r = resolveCatCommand(profile, command);
  const buf = await sendCatRaw(radio, r.payload, { expectResponse: true, timeoutMs: r.timeoutMs, expectBytes: r.expectBytes });
  return r.decode ? decodeBinaryReply(buf, r.decode, profile.catCommands) : null;
}
async function catSet(radio, profile, command, value) {
  const r = resolveCatCommand(profile, command, value);
  const buf = await sendCatRaw(radio, r.payload, { expectResponse: r.expectResponse, timeoutMs: r.timeoutMs, expectBytes: r.expectBytes });
  if (r.isAck && buf && buf.length && buf[0] === 0xF0) throw new Error(`radio rejected ${command} (F0)`);
}

function bandFor(ep, hz) {
  const bands = (ep.bandRecords && ep.bandRecords.bands) || [];
  return bands.find((b) => hz >= b.lo && hz <= b.hi) || null;
}

// Resolves a declared setting to its byte address for the current band (if
// it is per-band). Returns null when the setting doesn't apply on this band.
function settingAddr(ep, setting, band) {
  if (setting.perBand) {
    if (!band || (setting.bands && !setting.bands.includes(band.name))) return null;
    const rec = ep.bandRecords;
    return hexNum(rec.vfoa) + band.index * rec.size + setting.recordOffset;
  }
  return hexNum(setting.addr);
}
function settingMask(setting) { const [hi, lo] = setting.bits; return { lo, mask: (1 << (hi - lo + 1)) - 1 }; }
function settingValue(setting, raw) {
  if (setting.type === 'toggle') return raw === 1;
  if (setting.type === 'choice') {
    const k = Object.keys(setting.values).find((n) => parseInt(setting.values[n], 2) === raw);
    return k !== undefined ? k : `raw ${raw}`;
  }
  return raw; // range
}
function settingRaw(setting, value) {
  if (setting.type === 'toggle') return value === true || value === 'true' || value === 1 || value === '1' ? 1 : 0;
  if (setting.type === 'choice') {
    if (setting.values[value] === undefined) throw new Error(`"${value}" is not a choice for ${setting.label}`);
    return parseInt(setting.values[value], 2);
  }
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < setting.min || n > setting.max) throw new Error(`${setting.label} must be ${setting.min}-${setting.max}`);
  return n;
}

async function readVfoRecord(radio, ep, table, band) {
  const rec = ep.bandRecords;
  const base = hexNum(rec[table]) + band.index * rec.size;
  const bytes = [];
  for (let i = 0; i < rec.freqBytes; i++) bytes.push(await eepromReadByte(radio, ep, base + rec.freqOffset + i));
  let n = 0;
  for (let i = 0; i < rec.freqBytes; i++) n = n * 256 + bytes[i];
  const modeByte = await eepromReadByte(radio, ep, base + rec.modeOffset);
  const [mhi, mlo] = rec.modeBits;
  let mode = rec.modeNames[(modeByte >> mlo) & ((1 << (mhi - mlo + 1)) - 1)] || null;
  if (mode === 'FM' && rec.fmNarrow) {
    const nb = await eepromReadByte(radio, ep, base + rec.fmNarrow.offset);
    if ((nb >> rec.fmNarrow.bit) & 1) mode = 'FM-N';
  }
  return { freq: n * rec.freqUnitHz, mode };
}

function eepromRadio(req, res) {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) { res.status(404).json({ error: 'not found' }); return null; }
  const profile = getCatProfile(radio);
  const ep = profile && profile.eeprom;
  if (!ep) { res.status(400).json({ error: 'this radio profile has no EEPROM map' }); return null; }
  return { radio, profile, ep };
}

// Current band + both VFOs: the live one from CAT, the other from its EEPROM
// band record (the 857 can't report the inactive VFO over normal CAT).
router.get('/radios/:id/eeprom/vfo', async (req, res) => {
  const ctx = eepromRadio(req, res); if (!ctx) return;
  const { radio, profile, ep } = ctx;
  try {
    const live = await catGet(radio, profile, 'getFrequency');
    const liveMode = await catGet(radio, profile, 'getMode');
    const activeByte = await eepromReadByte(radio, ep, hexNum(ep.activeVfo.addr));
    const active = ((activeByte >> ep.activeVfo.bit) & 1) ? 'B' : 'A';
    const band = bandFor(ep, live);
    const out = { active, band: band ? band.name : null };
    out[active === 'A' ? 'vfoa' : 'vfob'] = { freq: live, mode: liveMode, live: true };
    if (band) {
      const other = active === 'A' ? 'vfob' : 'vfoa';
      out[other] = Object.assign(await readVfoRecord(radio, ep, other, band), { live: false });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Tune the inactive VFO: swap, set, swap back - all documented CAT commands,
// no EEPROM write.
router.post('/radios/:id/eeprom/otherVfo', async (req, res) => {
  const ctx = eepromRadio(req, res); if (!ctx) return;
  const { radio, profile } = ctx;
  const hz = Number((req.body || {}).hz);
  if (!Number.isFinite(hz)) return res.status(400).json({ error: 'hz is required' });
  try {
    await catSet(radio, profile, 'swapVfo');
    await catSet(radio, profile, 'setFrequency', hz);
    await catSet(radio, profile, 'swapVfo');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/radios/:id/eeprom/settings', async (req, res) => {
  const ctx = eepromRadio(req, res); if (!ctx) return;
  const { radio, profile, ep } = ctx;
  try {
    const live = await catGet(radio, profile, 'getFrequency');
    const band = bandFor(ep, live);
    const out = { band: band ? band.name : null, settings: {} };
    for (const st of ep.settings || []) {
      const addr = settingAddr(ep, st, band);
      if (addr === null) { out.settings[st.id] = { available: false }; continue; }
      const b = await eepromReadByte(radio, ep, addr);
      const { lo, mask } = settingMask(st);
      const raw = (b >> lo) & mask;
      out.settings[st.id] = { available: true, raw, value: settingValue(st, raw) };
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/radios/:id/eeprom/settings/:sid', async (req, res) => {
  const ctx = eepromRadio(req, res); if (!ctx) return;
  const { radio, profile, ep } = ctx;
  const st = (ep.settings || []).find((x) => x.id === req.params.sid);
  if (!st) return res.status(404).json({ error: 'not a declared setting' });
  if (!hasEepromBackup(profile)) return res.status(409).json({ error: `refusing to write: no EEPROM backup in data/${profile.id}-eeprom/ yet` });
  try {
    const raw = settingRaw(st, (req.body || {}).value);
    const live = await catGet(radio, profile, 'getFrequency');
    const band = bandFor(ep, live);
    const addr = settingAddr(ep, st, band);
    if (addr === null) return res.status(400).json({ error: `${st.label} doesn't apply on this band` });
    const old = await eepromReadByte(radio, ep, addr);
    const { lo, mask } = settingMask(st);
    const next = (old & ~(mask << lo)) | ((raw & mask) << lo);
    if (next !== old) await eepromWriteByte(radio, ep, addr, next);
    moduleslog.log('radioControl', 'config', `EEPROM ${radio.name}: ${st.label} -> ${JSON.stringify(settingValue(st, raw))} (0x${addr.toString(16)}: 0x${old.toString(16)} -> 0x${next.toString(16)})`);
    res.json({ ok: true, value: settingValue(st, raw) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Band buttons. A profile either has a native band command ("setBand" with a
// Values map, e.g. Yaesu BS) or, for EEPROM radios, recalls the band's stored
// VFO record (last frequency + mode used on that band) like the radio's own
// band key does, using only normal set-frequency/set-mode CAT commands.
router.post('/radios/:id/band', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  const profile = getCatProfile(radio);
  if (!profile) return res.status(400).json({ error: 'no CAT profile' });
  const name = (req.body || {}).band;
  const cc = profile.catCommands || {};
  try {
    if (cc.setBandValues && cc.setBandValues[name] !== undefined) {
      await catSet(radio, profile, 'setBand', name);
      return res.json({ ok: true });
    }
    const ep = profile.eeprom;
    const band = ep && ep.bandRecords && ep.bandRecords.bands.find((b) => b.name === name);
    if (!band) return res.status(400).json({ error: `no band "${name}" for this radio` });
    const activeByte = await eepromReadByte(radio, ep, hexNum(ep.activeVfo.addr));
    const table = ((activeByte >> ep.activeVfo.bit) & 1) ? 'vfob' : 'vfoa';
    const rec = await readVfoRecord(radio, ep, table, band);
    const hz = rec.freq >= band.lo && rec.freq <= band.hi ? rec.freq : band.defaultHz;
    await catSet(radio, profile, 'setFrequency', hz);
    if (rec.mode && cc.modeValues && cc.modeValues[rec.mode] !== undefined) await catSet(radio, profile, 'setMode', rec.mode);
    res.json({ ok: true, freq: hz, mode: rec.mode });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/radios/:id', async (req, res) => {
  const radio = radios.find((r) => r.id === req.params.id);
  if (!radio) return res.status(404).json({ error: 'not found' });
  if (isSerialLikeRadio(radio)) {
    await releaseRadioPort(radio); // the COM port stays open while other radios on it are connected
  } else {
    const conn = liveConnections.get(radio.id);
    liveConnections.delete(radio.id);
    await disconnectConnection(conn);
  }
  radios = radios.filter((r) => r.id !== radio.id);
  persist();
  moduleslog.log('radioControl', 'config', `Deleted radio "${radio.name}"`);
  res.json({ ok: true });
});

process.on('exit', () => {
  new Set(liveConnections.values()).forEach((conn) => { try { if (conn.killNow) conn.killNow(); else conn.stop(); } catch (_) {} }); // a COM port used by several radios is stopped once
});

// Lets another module read the current radio list in-process (lazy-required
// by the consumer, not required here, to avoid any circular-require issue) -
// this is the actual point of the module: other modules (ADS-B, etc.) pick a
// radio by name/id from here instead of owning their own device UI.
router.getRadios = () => radios;

module.exports = router;
