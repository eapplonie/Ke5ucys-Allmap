// The ways to reach a Winlink gateway. Each dial() resolves to a connection
// { write(Buffer), read() -> Promise<Buffer|null>, close() -> Promise } that
// the B2F session runs over.
//
//   packet   built-in sound-card modem (1200 AFSK, 4800 8PSK or G3RUH, 9600 G3RUH) + AX.25 connected
//            mode; PTT through Radio Control
//   kiss     an AX.25 KISS TNC on the network (Dire Wolf, a hardware TNC's
//            TCP port): frames out / in, AX.25 connected mode here
//   ardop    an ARDOP TNC program (ardopc) on the network: commands on its
//            control port, data on the next port; it asks for PTT, which goes
//            through Radio Control
//   vara     a VARA HF / FM program on the network: the same idea
//   telnet   the Winlink CMS over the internet (no radio)
'use strict';
const net = require('net');
const { Link } = require('./ax25link');
const ax25 = require('./ax25');
const { Demodulator } = require('./afsk-demod');
const { modulate } = require('./afsk-mod');
const fsk9600 = require('./fsk9600');
const psk8 = require('./psk8');

function queueReader() {
  const q = [], w = [];
  let closed = false;
  return {
    push(b) { if (closed) return; if (w.length) w.shift()(b); else q.push(b); },
    end() { closed = true; while (w.length) w.shift()(null); },
    read() { if (q.length) return Promise.resolve(q.shift()); if (closed) return Promise.resolve(null); return new Promise((r) => w.push(r)); }
  };
}

// Stop pressed while still connecting: run fn once (now if already stopped); returns a remover
function onAbort(o, fn) {
  if (!o.signal) return () => {};
  if (o.signal.aborted) { fn(); return () => {}; }
  o.signal.addEventListener('abort', fn, { once: true });
  return () => o.signal.removeEventListener('abort', fn);
}

// ---------------------------------------------------------------- packet, built-in modem
// o: { mycall, target, via, baud (1200 / 4800 / 9600), audio, inDevice, outDevice, ptt(on) -> Promise, txLevel, txDelayMs, paclen, window, log, onAirtime(sec) }
async function dialPacket(o) {
  const RATE = 48000;
  const txq = [];
  let txBusy = false, demod = null, cap = null;
  const demodLink = { frame: () => {} };
  const baud = +o.baud === 9600 ? 9600 : +o.baud === 4800 ? 4800 : 1200;
  // 4800 is two different signals on the air: 8PSK (Dire Wolf and other sound-card
  // modems) and G3RUH 4800 (the 9600 kind, half speed). Both are received at once;
  // calls alternate between them until the gateway is heard, then stay on that one.
  let heard4800 = null, tx4800 = 0;
  const demods = [];
  const onFrameFrom = (kind) => (f) => { if (txBusy) return; if (baud === 4800 && !heard4800) { heard4800 = kind; o.log('info', 'Gateway heard on 4800 ' + (kind === 'psk' ? '8PSK' : 'G3RUH')); } demodLink.frame(Buffer.from(f)); };
  if (baud === 9600) demods.push(new fsk9600.Demodulator({ rate: RATE, baud: 9600, anyFrame: true, onFrame: onFrameFrom('g3ruh') }));
  else if (baud === 4800) {
    demods.push(new psk8.Demodulator({ rate: RATE, anyFrame: true, onFrame: onFrameFrom('psk') }));
    demods.push(new fsk9600.Demodulator({ rate: RATE, baud: 4800, anyFrame: true, onFrame: onFrameFrom('g3ruh') }));
  } else demods.push(new Demodulator({ rate: RATE, anyFrame: true, onFrame: onFrameFrom('afsk') }));
  demod = { process: (b) => { for (const d of demods) d.process(b); }, busy: () => demods.some((d) => d.busy()) };
  const g3ruhMod = (b) => (f, opts) => fsk9600.modulate(f, Object.assign({ baud: b }, opts));
  const pickMod = () => {
    if (baud === 9600) return g3ruhMod(9600);
    if (baud === 1200) return modulate;
    const kind = heard4800 || (tx4800++ % 2 === 0 ? 'psk' : 'g3ruh');
    return kind === 'psk' ? psk8.modulate : g3ruhMod(4800);
  };
  cap = o.audio.capture(o.inDevice, RATE, (buf) => { if (!txBusy) demod.process(buf); }, (err) => o.log('error', 'Sound card: ' + err));
  const flush = async () => {
    if (txBusy || !txq.length) return;
    txBusy = true;
    try {
      // wait (up to 10 s) for the channel to be clear, then everything queued in one transmission
      for (let i = 0; i < 100 && demod.busy(); i++) await new Promise((r) => setTimeout(r, 100));
      await new Promise((r) => setTimeout(r, 50));
      const frames = txq.splice(0);
      const mod = pickMod();
      const pcm = Buffer.concat(frames.map((f, i) => mod(ax25.appendFcs(f), { rate: RATE, txDelayMs: i === 0 ? o.txDelayMs : 10, tailMs: i === frames.length - 1 ? 30 : 0, amplitude: o.txLevel / 100 })));
      const secs = pcm.length / 2 / RATE;
      try { await o.ptt(true); await o.audio.play(o.outDevice, RATE, pcm, secs * 1000 + 5000); }
      finally { try { await o.ptt(false); } catch (e) { try { await o.ptt(false); } catch (_) { o.log('error', 'PTT OFF failed: ' + e.message); } } }
      if (o.onAirtime) o.onAirtime(secs);
    } catch (e) { o.log('error', 'Transmit: ' + e.message); }
    txBusy = false;
    if (txq.length) setTimeout(flush, 10);
  };
  const link = new Link({ mycall: o.mycall, target: o.target, via: o.via || [], paclen: o.paclen || 128, window: o.window || 4, t1Ms: o.t1Ms || 8000, retries: 10,
    sendFrame: (f) => { txq.push(f); setTimeout(flush, 30); }, log: o.log });
  demodLink.frame = (f) => link.frame(f);
  const cleanup = () => { if (cap) { cap.stop(); cap = null; } };
  const off = onAbort(o, () => { txq.length = 0; link.abortConnect('stopped'); });   // nothing more goes out; a transmission already on the air finishes and PTT is released
  try { await link.connect(); } catch (e) { cleanup(); throw e; } finally { off(); }
  return { write: (b) => link.write(b), read: () => link.read(), close: async () => { try { await link.disconnect(); } finally { cleanup(); } } };
}

// ---------------------------------------------------------------- packet through a KISS TNC
async function dialKiss(o) {
  const sock = await new Promise((resolve, reject) => {
    const s = net.createConnection(o.port, o.host);
    s.once('connect', () => resolve(s)); s.once('error', (e) => reject(new Error(`KISS TNC at ${o.host}:${o.port}: ${e.message}`)));
  });
  const FEND = 0xc0, FESC = 0xdb, TFEND = 0xdc, TFESC = 0xdd;
  const kissOut = (f) => {
    const out = [FEND, 0x00];
    for (const b of f) { if (b === FEND) out.push(FESC, TFEND); else if (b === FESC) out.push(FESC, TFESC); else out.push(b); }
    out.push(FEND);
    sock.write(Buffer.from(out));
  };
  const link = new Link({ mycall: o.mycall, target: o.target, via: o.via || [], paclen: o.paclen || 128, window: o.window || 4, t1Ms: o.t1Ms || 8000, retries: 10, sendFrame: kissOut, log: o.log });
  let cur = null, esc = false;
  sock.on('data', (d) => {
    for (const b of d) {
      if (b === FEND) { if (cur && cur.length > 1 && (cur[0] & 0x0f) === 0) link.frame(Buffer.from(cur.slice(1))); cur = []; esc = false; continue; }
      if (!cur) continue;
      if (esc) { cur.push(b === TFEND ? FEND : b === TFESC ? FESC : b); esc = false; } else if (b === FESC) esc = true; else cur.push(b);
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => link.closed());
  const off = onAbort(o, () => link.abortConnect('stopped'));
  try { await link.connect(); } catch (e) { sock.destroy(); throw e; } finally { off(); }
  return { write: (b) => link.write(b), read: () => link.read(), close: async () => { try { await link.disconnect(); } finally { sock.destroy(); } } };
}

// ---------------------------------------------------------------- ARDOP / VARA programs
// shared: a command port (lines ending in CR) + a data port
async function tncPorts(host, port, dataPort, label) {
  const open = (p) => new Promise((resolve, reject) => {
    const s = net.createConnection(p, host);
    s.once('connect', () => resolve(s)); s.once('error', (e) => reject(new Error(`${label} at ${host}:${p}: ${e.message} - is ${label} running?`)));
  });
  const ctl = await open(port);
  let data;
  try { data = await open(dataPort); } catch (e) { ctl.destroy(); throw e; }
  ctl.on('error', () => {}); data.on('error', () => {});
  return { ctl, data };
}
function lineReader(sock, onLine) {
  let buf = '';
  sock.on('data', (d) => { buf += d.toString('latin1'); let i; while ((i = buf.search(/[\r\n]/)) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l); } });
}

// o: { mycall, target, host, port, bandwidth, ptt(on), log, connectTimeoutMs }
async function dialArdop(o) {
  const { ctl, data } = await tncPorts(o.host, o.port, o.port + 1, 'ARDOP');
  const rx = queueReader();
  let connected = false, done = null, fail = null;
  const cmd = (s) => { o.log('ardop', '> ' + s); ctl.write(s + '\r'); };
  lineReader(ctl, (l) => {
    if (/^PTT /i.test(l)) { o.ptt(/TRUE/i.test(l)).catch((e) => o.log('error', 'PTT: ' + e.message)); return; }
    if (/^BUFFER|^PENDING|^CANCELPENDING|^BUSY/i.test(l)) return;
    o.log('ardop', '< ' + l);
    if (/^CONNECTED/i.test(l)) { connected = true; if (done) done(); }
    else if (/^DISCONNECTED/i.test(l) || /^NEWSTATE DISC/i.test(l)) { if (!connected && fail) fail(new Error('ARDOP: no connection to ' + o.target)); connected = false; rx.end(); }
    else if (/^FAULT/i.test(l)) o.log('error', 'ARDOP: ' + l);
  });
  // data port: 2-byte length (type + data), 3-byte type (ARQ / FEC / IDF / ERR), data
  let dbuf = Buffer.alloc(0);
  data.on('data', (d) => {
    dbuf = Buffer.concat([dbuf, d]);
    while (dbuf.length >= 2) {
      const n = dbuf.readUInt16BE(0);
      if (dbuf.length < 2 + n) break;
      const type = dbuf.toString('latin1', 2, 5), payload = dbuf.subarray(5, 2 + n);
      dbuf = dbuf.subarray(2 + n);
      if (type === 'ARQ') rx.push(Buffer.from(payload));
    }
  });
  ctl.on('close', () => rx.end());
  cmd('INITIALIZE'); cmd('MYCALL ' + o.mycall); cmd('PROTOCOLMODE ARQ'); cmd('LISTEN FALSE'); cmd('ARQTIMEOUT 120');
  if (o.bandwidth) cmd('ARQBW ' + o.bandwidth);
  if (o.driveLevel) cmd('DRIVELEVEL ' + Math.max(1, Math.min(100, Math.round(o.driveLevel))));   // TX audio level, %
  await new Promise((resolve, reject) => {
    done = resolve; fail = reject;
    cmd('ARQCALL ' + o.target + ' 10');
    setTimeout(() => { if (!connected) reject(new Error('ARDOP: no answer from ' + o.target)); }, o.connectTimeoutMs || 180000);
    onAbort(o, () => { if (!connected) reject(new Error('stopped')); });
  }).catch((e) => { cmd('ABORT'); setTimeout(() => { ctl.destroy(); data.destroy(); }, 500); throw e; });
  return {
    write: (b) => { const h = Buffer.alloc(2); h.writeUInt16BE(b.length); data.write(Buffer.concat([h, b])); },
    read: () => rx.read(),
    close: async () => { if (connected) { cmd('DISCONNECT'); await new Promise((r) => setTimeout(r, 8000)); } ctl.destroy(); data.destroy(); }
  };
}

async function dialVara(o) {
  const { ctl, data } = await tncPorts(o.host, o.port, o.port + 1, 'VARA');
  const rx = queueReader();
  let connected = false, done = null, fail = null;
  const cmd = (s) => { o.log('vara', '> ' + s); ctl.write(s + '\r'); };
  lineReader(ctl, (l) => {
    if (/^PTT ON/i.test(l)) { o.ptt(true).catch((e) => o.log('error', 'PTT: ' + e.message)); return; }
    if (/^PTT OFF/i.test(l)) { o.ptt(false).catch((e) => o.log('error', 'PTT: ' + e.message)); return; }
    if (/^BUFFER|^IAMALIVE|^BUSY/i.test(l)) return;
    o.log('vara', '< ' + l);
    if (/^CONNECTED/i.test(l)) { connected = true; if (done) done(); }
    else if (/^DISCONNECTED/i.test(l)) { if (!connected && fail) fail(new Error('VARA: no connection to ' + o.target)); connected = false; rx.end(); }
  });
  data.on('data', (d) => rx.push(Buffer.from(d)));
  ctl.on('close', () => rx.end());
  cmd('MYCALL ' + o.mycall); cmd('LISTEN OFF'); cmd('COMPRESSION TEXT');
  if (o.bandwidth) cmd('BW' + o.bandwidth);
  await new Promise((resolve, reject) => {
    done = resolve; fail = reject;
    cmd('CONNECT ' + o.mycall + ' ' + o.target);
    setTimeout(() => { if (!connected) reject(new Error('VARA: no answer from ' + o.target)); }, o.connectTimeoutMs || 180000);
    onAbort(o, () => { if (!connected) reject(new Error('stopped')); });
  }).catch((e) => { cmd('ABORT'); setTimeout(() => { ctl.destroy(); data.destroy(); }, 500); throw e; });
  return {
    write: (b) => data.write(b),
    read: () => rx.read(),
    close: async () => { if (connected) { cmd('DISCONNECT'); await new Promise((r) => setTimeout(r, 8000)); } ctl.destroy(); data.destroy(); }
  };
}

// ---------------------------------------------------------------- CMS over the internet
async function dialTelnet(o) {
  const sock = await new Promise((resolve, reject) => {
    const s = net.createConnection(o.port || 8772, o.host || 'server.winlink.org');
    s.setTimeout(30000, () => s.destroy(new Error('timed out')));
    s.once('connect', () => resolve(s)); s.once('error', (e) => reject(new Error('Winlink CMS: ' + e.message)));
    onAbort(o, () => { s.destroy(); reject(new Error('stopped')); });
  });
  sock.setTimeout(0);
  const rx = queueReader();
  // log in: answer "Callsign :" and "Password :", then the B2F session starts
  await new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error('Winlink CMS: no login prompt')), 30000);
    onAbort(o, () => { clearTimeout(t); sock.destroy(); reject(new Error('stopped')); });
    const on = (d) => {
      buf += d.toString('latin1');
      if (/callsign\s*:/i.test(buf)) { sock.write(o.mycall + '\r'); buf = buf.replace(/[\s\S]*callsign\s*:/i, ''); }
      if (/password\s*:/i.test(buf)) { sock.write('CMSTelnet\r'); sock.removeListener('data', on); clearTimeout(t); resolve(); }
    };
    sock.on('data', on);
  });
  sock.on('data', (d) => rx.push(Buffer.from(d)));
  sock.on('close', () => rx.end()); sock.on('error', () => rx.end());
  return { write: (b) => sock.write(b), read: () => rx.read(), close: async () => { sock.end(); setTimeout(() => sock.destroy(), 2000); } };
}

module.exports = { dialPacket, dialKiss, dialArdop, dialVara, dialTelnet };
