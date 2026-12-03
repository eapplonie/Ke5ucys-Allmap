// 4800 bit/s 8PSK packet modem (V.27-style, as Dire Wolf and other sound-card
// modems send "4800"): an 1800 Hz carrier, 1600 symbols a second, 3 bits per
// symbol carried in the phase change from one symbol to the next.
//
// TX: AX.25 frame (with FCS) -> HDLC bits (flags, bit stuffing, LSB first) ->
//     NRZI levels -> groups of three (first bit most significant) -> phase
//     step (multiples of 45 deg, Gray-coded: neighbouring steps differ in one
//     bit) -> symbols on the carrier (phase jumps at the symbol boundaries) -> 16-bit PCM.
// RX: mix down to baseband, low-pass, phase change between symbol centres
//     (ten timing offsets side by side, the best one wins) -> bits -> NRZI ->
//     HDLC -> FCS check.
// The step <-> bits table was measured from Dire Wolf's own 4800 signal, and
// both directions were checked against Dire Wolf.
'use strict';

const FC = 1800, BAUD = 1600;
const STEP_TO_BITS = [1, 0, 2, 3, 7, 6, 4, 5];                 // phase step (x45 deg) -> 3 bits
const BITS_TO_STEP = (() => { const t = []; STEP_TO_BITS.forEach((b, s) => { t[b] = s; }); return t; })();
const MIN_FRAME = 17, MAX_FRAME = 340, GOOD_RESIDUE = 0xF0B8;

const CRC_T = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1); t[i] = c; }
  return t;
})();
function residue(b, len) { let crc = 0xFFFF; for (let i = 0; i < len; i++) crc = (crc >>> 8) ^ CRC_T[(crc ^ b[i]) & 0xFF]; return crc; }
function saneAddr(frame, len) {
  for (let a = 0; a < 10; a++) {
    const o = a * 7;
    if (o + 7 > len - 3) return false;
    for (let i = 0; i < 6; i++) { const c = frame[o + i] >> 1; if (!((c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 32)) return false; }
    if (frame[o + 6] & 1) return a >= 1;
  }
  return false;
}

// ---------------------------------------------------------------- TX
function frameBits(frame, preFlags, postFlags) {
  const bits = [];
  const flag = () => { for (let i = 0; i < 8; i++) bits.push((0x7E >> i) & 1); };
  for (let i = 0; i < preFlags; i++) flag();
  let ones = 0;
  for (const byte of frame) {
    for (let i = 0; i < 8; i++) {
      const b = (byte >> i) & 1;
      bits.push(b);
      if (b) { if (++ones === 5) { bits.push(0); ones = 0; } } else ones = 0;
    }
  }
  for (let i = 0; i < postFlags; i++) flag();
  return bits;
}
// opts: rate, txDelayMs, tailMs, amplitude (0..1)
function modulate(frame, opts = {}) {
  const rate = opts.rate || 48000;
  const amp = Math.max(0, Math.min(1, opts.amplitude == null ? 0.5 : opts.amplitude));
  const preFlags = Math.max(4, Math.ceil(((opts.txDelayMs == null ? 300 : opts.txDelayMs) / 1000) * 4800 / 8));
  const postFlags = Math.max(3, Math.ceil(((opts.tailMs == null ? 30 : opts.tailMs) / 1000) * 4800 / 8));
  const bits = frameBits(frame, preFlags, postFlags);
  const lv = []; let level = 0;
  for (const b of bits) { if (b === 0) level ^= 1; lv.push(level); }
  while (lv.length % 3) lv.push(level);
  const nSym = lv.length / 3 + 1;                       // a reference symbol first
  const re = new Float64Array(nSym), im = new Float64Array(nSym);
  let ph = 0; re[0] = 1; im[0] = 0;
  for (let k = 1; k < nSym; k++) {
    const t = (lv[3 * k - 3] << 2) | (lv[3 * k - 2] << 1) | lv[3 * k - 1];
    ph = (ph + BITS_TO_STEP[t]) & 7;
    re[k] = Math.cos(ph * Math.PI / 4); im[k] = Math.sin(ph * Math.PI / 4);
  }
  const sps = rate / BAUD;
  const total = Math.ceil((nSym + 1) * sps);
  const pcm = Buffer.alloc(total * 2);
  const peak = 32767 * amp * 0.75;
  for (let n = 0; n < total; n++) {
    // the phase changes at once at each symbol boundary, as Dire Wolf sends it
    // (its receiver decoded none of a raised-cosine-shaped version, all of this)
    const k = Math.min(nSym - 1, Math.floor(n / sps));
    const bi = re[k], bq = im[k];
    const w = 2 * Math.PI * FC * n / rate;
    let s = Math.round((bi * Math.cos(w) - bq * Math.sin(w)) * peak);
    if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
    pcm.writeInt16LE(s, n * 2);
  }
  return pcm;
}

// ---------------------------------------------------------------- RX
class Fir {
  constructor(taps) { this.t = taps; this.n = taps.length; this.buf = new Float64Array(this.n * 2); this.i = 0; }
  push(x) {
    const n = this.n;
    this.buf[this.i] = x; this.buf[this.i + n] = x;
    if (++this.i === n) this.i = 0;
    let acc = 0; const b = this.buf, t = this.t, o = this.i;
    for (let k = 0; k < n; k++) acc += t[k] * b[o + k];
    return acc;
  }
}
function lowpassTaps(rate, fc, N) {
  const taps = new Float64Array(N), M = (N - 1) / 2; let sum = 0;
  for (let n = 0; n < N; n++) {
    const x = n - M;
    taps[n] = (x === 0 ? 2 * fc / rate : Math.sin(2 * Math.PI * fc * x / rate) / (Math.PI * x)) * (0.54 - 0.46 * Math.cos(2 * Math.PI * n / (N - 1)));
    sum += taps[n];
  }
  for (let n = 0; n < N; n++) taps[n] /= sum;
  return taps;
}

class Lane {   // one symbol-timing offset: phase steps -> bits -> HDLC
  constructor(owner, idx) {
    this.o = owner; this.idx = idx;
    this.pi = 0; this.pq = 0; this.have = false;
    this.lastLevel = 0; this.pat = 0; this.acc = 0; this.nbits = 0;
    this.frame = new Uint8Array(MAX_FRAME + 2); this.len = 0; this.inFrame = false;
    this.sinceFlag = 0; this.flagRun = 0;
  }
  symbol(i, q) {
    if (this.have) {
      const re = i * this.pi + q * this.pq, im = q * this.pi - i * this.pq;
      const step = ((Math.round(Math.atan2(im, re) / (Math.PI / 4)) % 8) + 8) % 8;
      const t = STEP_TO_BITS[step];
      this.level((t >> 2) & 1); this.level((t >> 1) & 1); this.level(t & 1);
    }
    this.pi = i; this.pq = q; this.have = true;
  }
  level(l) {
    const b = l === this.lastLevel ? 1 : 0;   // NRZI
    this.lastLevel = l;
    this.sinceFlag++;
    this.pat = ((this.pat >> 1) | (b << 7)) & 0xFF;
    if (this.pat === 0x7E) {
      if (this.inFrame && this.len >= MIN_FRAME - 1 && this.nbits === 7) this.o.frameDone(this, this.len);
      this.len = 0; this.nbits = 0; this.acc = 0; this.inFrame = true;
      this.flagRun = this.sinceFlag === 8 ? this.flagRun + 1 : 1;
      if (this.flagRun >= 3) this.o.lastFlagN = this.o.n;
      this.sinceFlag = 0;
      return;
    }
    if (this.pat === 0xFE) { this.inFrame = false; this.len = 0; this.nbits = 0; return; }
    if (!this.inFrame) return;
    if ((this.pat & 0xFC) === 0x7C) return;
    this.acc = (this.acc >> 1) | (b << 7);
    if (++this.nbits === 8) {
      if (this.len < MAX_FRAME + 2) this.frame[this.len++] = this.acc;
      else { this.inFrame = false; this.len = 0; }
      this.nbits = 0;
    }
  }
}

class Demodulator {
  // opts: rate, anyFrame (every frame with good addresses), onFrame(frameWithoutFcs)
  constructor(opts = {}) {
    this.rate = opts.rate || 48000;
    this.onFrame = opts.onFrame || (() => {});
    this.anyFrame = opts.anyFrame !== false;
    this.sps = this.rate / BAUD;
    let N = Math.round(this.sps * 2); if (N % 2 === 0) N++;
    const taps = lowpassTaps(this.rate, 1300, N);
    this.lpI = new Fir(taps); this.lpQ = new Fir(taps);
    this.w = 2 * Math.PI * FC / this.rate; this.ph = 0;
    const lanes = opts.lanes || 10;
    this.lanes = []; for (let k = 0; k < lanes; k++) this.lanes.push(new Lane(this, k));
    this.symPos = 0;                                   // position inside the current symbol, in samples
    this.n = 0; this.level = 0; this.lastFlagN = -1e12;
    this.recent = new Map(); this.stats = { frames: 0 };
  }
  busy() { return this.n - this.lastFlagN < this.rate * 0.3; }
  process(samples) {
    if (Buffer.isBuffer(samples)) samples = new Int16Array(samples.buffer, samples.byteOffset, samples.length >> 1);
    const L = this.lanes, nl = L.length, sps = this.sps;
    for (let s = 0; s < samples.length; s++) {
      const x = samples[s] / 32768;
      const ax = x < 0 ? -x : x;
      this.level = ax > this.level ? ax : this.level * 0.99995;
      this.n++;
      const i = this.lpI.push(x * Math.cos(this.ph)), q = this.lpQ.push(-x * Math.sin(this.ph));
      this.ph += this.w; if (this.ph > 2 * Math.PI) this.ph -= 2 * Math.PI;
      // each lane takes its symbol sample at its own offset inside the symbol
      const prev = this.symPos;
      this.symPos += 1; if (this.symPos >= sps) this.symPos -= sps;
      for (let k = 0; k < nl; k++) {
        const at = (k * sps) / nl;
        if ((prev <= at && this.symPos > at) || (this.symPos < prev && (at >= prev || at < this.symPos))) L[k].symbol(i, q);
      }
    }
  }
  frameDone(lane, len) {
    const f = lane.frame;
    if (len < MIN_FRAME || residue(f, len) !== GOOD_RESIDUE) return;
    if (this.anyFrame && !saneAddr(f, len)) return;
    const body = Buffer.from(f.subarray(0, len - 2));
    const key = body.toString('hex'), now = this.n;
    const seen = this.recent.get(key);
    if (seen !== undefined && now - seen < this.rate) return;
    this.recent.set(key, now);
    if (this.recent.size > 64) for (const [k, v] of this.recent) if (now - v > this.rate * 2) this.recent.delete(k);
    this.lastFlagN = now; this.stats.frames++;
    this.onFrame(body, { lane: lane.idx });
  }
}

module.exports = { modulate, Demodulator };
