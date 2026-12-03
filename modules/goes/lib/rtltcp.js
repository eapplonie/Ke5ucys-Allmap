// Client for a Radio Control radio's rtl_tcp: tunes it and streams its raw
// 8-bit IQ. rtl_tcp serves one program at a time - if another module already
// has the radio open, the connection is accepted but nothing arrives, which
// is reported as "busy".
//
//   const c = open({ port, freqHz, rateHz, gainTenthsDb, directSampling, agc, biasTee }, {
//     onData(u8), onBusy(), onDead(reason), onFlowing() });
//   c.tune(freqHz); c.close();
'use strict';
const net = require('net');

function cmd(c, v) { const b = Buffer.alloc(5); b[0] = c; b.writeUInt32BE(v >>> 0, 1); return b; }

function open(opts, hooks) {
  let sock = null, closed = false, flowing = false, header = 0, lastData = 0;
  const startedAt = Date.now();
  let timer = null;
  function fail(kind, why) {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (sock) sock.destroy();
    if (kind === 'busy' && hooks.onBusy) hooks.onBusy();
    else if (hooks.onDead) hooks.onDead(why);
  }
  sock = net.createConnection(opts.port, '127.0.0.1');
  sock.setNoDelay(true);
  sock.on('connect', () => {
    sock.write(cmd(0x02, opts.rateHz));
    if (opts.directSampling) sock.write(cmd(0x09, opts.directSampling)); // 1 = I branch, 2 = Q branch (HF on some dongles)
    sock.write(cmd(0x01, opts.freqHz));
    if (typeof opts.gainTenthsDb === 'number' && opts.gainTenthsDb > 0) { sock.write(cmd(0x03, 1)); sock.write(cmd(0x04, opts.gainTenthsDb)); }
    if (opts.agc !== undefined) sock.write(cmd(0x08, opts.agc ? 1 : 0));
    if (opts.biasTee) sock.write(cmd(0x0e, 1));                              // power for an LNA on the antenna lead
  });
  let carry = null;   // an odd byte left over: samples are I,Q byte pairs and TCP can split them
  sock.on('data', (chunk) => {
    if (header < 12) { const n = Math.min(12 - header, chunk.length); header += n; chunk = chunk.subarray(n); }
    if (carry) { chunk = Buffer.concat([carry, chunk]); carry = null; }
    if (chunk.length & 1) { carry = Buffer.from(chunk.subarray(chunk.length - 1)); chunk = chunk.subarray(0, chunk.length - 1); }
    if (!chunk.length) return;
    lastData = Date.now();
    if (!flowing) { flowing = true; if (hooks.onFlowing) hooks.onFlowing(); }
    hooks.onData(chunk);
  });
  sock.on('error', (e) => fail('dead', e.message));
  sock.on('close', () => fail('dead', 'rtl_tcp closed the connection'));
  timer = setInterval(() => {
    const now = Date.now();
    if (!header && now - startedAt > 4000) return fail('busy');                 // accepted, never answered: someone else has it
    if (flowing && now - lastData > 10000) return fail('dead', 'no samples from the radio (unplugged?)');
    if (!flowing && header && now - startedAt > 15000) return fail('dead', 'no samples from the radio');
  }, 1000);
  return {
    tune(freqHz) { if (sock && !closed) sock.write(cmd(0x01, freqHz)); },
    close() {
      closed = true; clearInterval(timer);
      if (!sock) return;
      // bias tee off again before letting the radio go (the next user may not want it)
      if (opts.biasTee && !sock.destroyed) { try { sock.end(cmd(0x0e, 0)); setTimeout(() => sock.destroy(), 300); return; } catch (_) {} }
      sock.destroy();
    }
  };
}

module.exports = { open };
