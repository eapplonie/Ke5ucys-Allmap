// AX.25 v2.0 connected mode (the packet radio link a Winlink packet gateway
// speaks): connect (SABM / UA), numbered information frames (modulo 8) with a
// window, acknowledgements (RR / RNR / REJ), retries on a timer, disconnect
// (DISC / UA, DM). Written here from the AX.25 2.0 description.
//
//   const l = new Link({ mycall, target, via: [], sendFrame(bytes), paclen, window, t1Ms, retries, log })
//   await l.connect();  l.write(Buffer);  l.read() -> Promise<Buffer|null>;  await l.disconnect()
//   l.frame(bytes)  - every received frame (without FCS) goes in here
'use strict';

function encCall(s, cBit, last) {
  const m = /^([A-Z0-9]{1,6})(?:-(\d{1,2}))?$/i.exec(String(s).trim());
  if (!m) throw new Error('bad callsign ' + s);
  const call = m[1].toUpperCase().padEnd(6, ' '), ssid = +(m[2] || 0);
  const b = Buffer.alloc(7);
  for (let i = 0; i < 6; i++) b[i] = call.charCodeAt(i) << 1;
  b[6] = 0x60 | ((ssid & 15) << 1) | (cBit ? 0x80 : 0) | (last ? 1 : 0);
  return b;
}
function decCall(b, o) {
  let s = '';
  for (let i = 0; i < 6; i++) s += String.fromCharCode(b[o + i] >> 1);
  const ssid = (b[o + 6] >> 1) & 15;
  return { call: s.trim() + (ssid ? '-' + ssid : ''), c: !!(b[o + 6] & 0x80), last: !!(b[o + 6] & 1), h: !!(b[o + 6] & 0x80) };
}
function sameCall(a, b) { const n = (x) => String(x).toUpperCase().replace(/-0$/, ''); return n(a) === n(b); }

class Link {
  constructor(o) {
    this.o = Object.assign({ paclen: 128, window: 4, t1Ms: 6000, retries: 10, via: [] }, o);
    this.log = o.log || (() => {});
    this.state = 'disconnected';
    this.vs = 0; this.vr = 0; this.va = 0;          // send, receive, acknowledged
    this.sentFrames = new Map();                    // ns -> data
    this.txq = [];                                  // data waiting to go into I-frames
    this.rx = []; this.waiters = [];
    this.timer = null; this.tries = 0;
    this.remoteBusy = false;
    this.ackPending = false; this.ackTimer = null;
  }
  // ---- frames out
  header(command) {
    const via = this.o.via || [];
    const parts = [encCall(this.o.target, command, false), encCall(this.o.mycall, !command, via.length === 0)];
    via.forEach((v, i) => parts.push(encCall(v, false, i === via.length - 1)));
    return Buffer.concat(parts);
  }
  out(control, command, info) {
    const parts = [this.header(command), Buffer.from([control])];
    if (info) parts.push(Buffer.from([0xf0]), info);
    this.o.sendFrame(Buffer.concat(parts));
  }
  sendU(type, pf, command) { const U = { SABM: 0x2f, DISC: 0x43, UA: 0x63, DM: 0x0f }; this.out(U[type] | (pf ? 0x10 : 0), command); }
  sendS(type, pf, command) { const S = { RR: 0x01, RNR: 0x05, REJ: 0x09 }; this.out(S[type] | (this.vr << 5) | (pf ? 0x10 : 0), command); this.ackPending = false; }
  sendI(ns) { this.out((this.vr << 5) | (ns << 1), true, this.sentFrames.get(ns)); this.ackPending = false; }
  // ---- timers
  startT1(fn) { this.stopT1(); this.timer = setTimeout(fn, this.o.t1Ms); }
  stopT1() { if (this.timer) { clearTimeout(this.timer); this.timer = null; } }
  // ---- connect / disconnect
  connect() {
    return new Promise((resolve, reject) => {
      this.state = 'connecting'; this.tries = 0;
      this.onConnected = resolve; this.onFailed = reject;
      const tryIt = () => {
        if (this.state !== 'connecting') return;
        if (this.tries++ >= this.o.retries) { this.state = 'disconnected'; return reject(new Error('no answer from ' + this.o.target)); }
        this.log('link', `connecting to ${this.o.target} (try ${this.tries})`);
        this.sendU('SABM', true, true);
        this.startT1(tryIt);
      };
      tryIt();
    });
  }
  // stop trying to connect (the user pressed Stop)
  abortConnect(reason) {
    if (this.state !== 'connecting') return;
    this.stopT1(); this.state = 'disconnected';
    if (this.onFailed) { const f = this.onFailed; this.onFailed = null; f(new Error(reason || 'stopped')); }
  }
  disconnect() {
    return new Promise((resolve) => {
      if (this.state === 'disconnected') return resolve();
      this.state = 'disconnecting'; this.tries = 0;
      this.onDisconnected = resolve;
      const tryIt = () => {
        if (this.state !== 'disconnecting') return;
        if (this.tries++ >= 3) { this.closed(); return resolve(); }
        this.sendU('DISC', true, true);
        this.startT1(tryIt);
      };
      tryIt();
    });
  }
  closed() {
    this.stopT1(); this.state = 'disconnected';
    if (this.ackTimer) { clearTimeout(this.ackTimer); this.ackTimer = null; }
    while (this.waiters.length) this.waiters.shift()(null);
    if (this.onDisconnected) { const f = this.onDisconnected; this.onDisconnected = null; f(); }
  }
  // ---- data
  write(buf) {
    for (let i = 0; i < buf.length; i += this.o.paclen) this.txq.push(Buffer.from(buf.subarray(i, i + this.o.paclen)));
    this.pump();
  }
  read() {
    if (this.rx.length) return Promise.resolve(this.rx.shift());
    if (this.state === 'disconnected') return Promise.resolve(null);
    return new Promise((r) => this.waiters.push(r));
  }
  outstanding() { return (this.vs - this.va + 8) % 8; }
  pump() {
    if (this.state !== 'connected' || this.remoteBusy) return;
    let sent = false;
    while (this.txq.length && this.outstanding() < this.o.window) {
      const ns = this.vs;
      this.sentFrames.set(ns, this.txq.shift());
      this.vs = (this.vs + 1) % 8;
      this.sendI(ns);
      sent = true;
    }
    if (sent || this.outstanding()) this.armT1();
  }
  armT1() {
    this.tries = 0;
    const onT1 = () => {
      if (this.state !== 'connected' || !this.outstanding()) return;
      if (this.tries++ >= this.o.retries) { this.log('link', 'no acknowledgement - link lost'); this.closed(); return; }
      this.sendS('RR', true, true);   // poll: what have you got?
      this.startT1(onT1);
    };
    this.startT1(onT1);
  }
  ackLater() {
    this.ackPending = true;
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => { this.ackTimer = null; if (this.ackPending && this.state === 'connected') this.sendS('RR', false, false); }, 1500);
  }
  ackedUpTo(nr) {
    while (this.va !== nr && this.outstanding()) { this.sentFrames.delete(this.va); this.va = (this.va + 1) % 8; }
    if (!this.outstanding()) this.stopT1();
  }
  resendFrom(nr) { for (let ns = nr; ns !== this.vs; ns = (ns + 1) % 8) if (this.sentFrames.has(ns)) this.sendI(ns); if (this.outstanding()) this.armT1(); }
  // ---- frames in
  frame(f) {
    if (f.length < 15) return;
    const dest = decCall(f, 0), src = decCall(f, 7);
    if (!sameCall(dest.call, this.o.mycall) || !sameCall(src.call, this.o.target)) return;
    let o = 14;
    if (!src.last) { while (o + 7 <= f.length && !(f[o - 1] & 1)) o += 7; }   // skip digipeaters
    const ctl = f[o];
    const pf = !!(ctl & 0x10);
    const command = dest.c && !src.c;
    if ((ctl & 1) === 0) {                                 // I frame
      const ns = (ctl >> 1) & 7, nr = (ctl >> 5) & 7;
      if (this.state !== 'connected') return;
      this.ackedUpTo(nr);
      if (ns === this.vr) {
        this.vr = (this.vr + 1) % 8;
        const data = f.subarray(o + 2);
        if (this.waiters.length) this.waiters.shift()(Buffer.from(data)); else this.rx.push(Buffer.from(data));
        if (pf) this.sendS('RR', true, false); else this.ackLater();
      } else {
        this.sendS('REJ', pf, false);                      // out of order: ask again from vr
      }
      this.pump();
      return;
    }
    if ((ctl & 3) === 1) {                                 // S frame
      const nr = (ctl >> 5) & 7, type = ctl & 0x0f;
      if (this.state !== 'connected') return;
      this.ackedUpTo(nr);
      this.remoteBusy = type === 0x05;
      if (type === 0x09) this.resendFrom(nr);              // REJ
      if (command && pf) this.sendS('RR', true, false);    // they poll us
      else if (!command && pf && this.outstanding()) this.resendFrom(nr);   // answer to our poll, frames still missing
      this.pump();
      return;
    }
    const u = ctl & ~0x10;                                 // U frame
    if (u === 0x63) {                                      // UA
      if (this.state === 'connecting') { this.stopT1(); this.state = 'connected'; this.vs = this.vr = this.va = 0; this.log('link', 'connected to ' + this.o.target); if (this.onConnected) this.onConnected(); this.pump(); }
      else if (this.state === 'disconnecting') { this.log('link', 'disconnected'); this.closed(); }
    } else if (u === 0x0f) {                               // DM
      if (this.state === 'connecting') { this.stopT1(); this.state = 'disconnected'; if (this.onFailed) this.onFailed(new Error(this.o.target + ' refused the connection (busy?)')); }
      else { this.log('link', 'disconnected by ' + this.o.target); this.closed(); }
    } else if (u === 0x43) {                               // DISC
      this.sendU('UA', pf, false); this.log('link', 'disconnected by ' + this.o.target); this.closed();
    } else if (u === 0x2f) {                               // SABM from them: (re)start
      this.sendU('UA', pf, false); this.state = 'connected'; this.vs = this.vr = this.va = 0;
    }
  }
}

module.exports = { Link, encCall, decCall };
