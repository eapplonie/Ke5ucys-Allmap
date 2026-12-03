// G3RUH 9600 / 4800 baud packet modem - baseband FSK, the signal a radio's
// 9600 data port sends and receives (no tones: the data levels themselves
// swing the transmitter's frequency).
//
// TX: AX.25 frame (with FCS) -> HDLC bits (flags, a 0 stuffed after five 1s,
//     LSB first) -> NRZI (a 0 bit flips the level) -> G3RUH scrambler
//     (x^17 + x^12 + 1, self-synchronizing) -> +/-1 symbols shaped with a
//     raised-cosine pulse (no energy above ~0.75 x baud) -> 16-bit PCM.
// RX: low-pass -> AGC (fast-attack / slow-decay peak and valley, so a DC
//     offset or any level from the radio is fine) -> several slicers at
//     slightly different thresholds, each with its own clock recovery (a PLL
//     nudged at every zero crossing, crossing time interpolated between
//     samples) -> descrambler -> NRZI -> HDLC -> FCS check.
// Polarity doesn't matter: an inverted signal descrambles to an inverted bit
// stream, and NRZI ignores that.
'use strict';

const MIN_FRAME = 17;   // dest + src + control + FCS
const MAX_FRAME = 340;
const GOOD_RESIDUE = 0xF0B8;

const CRC_T = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1); t[i] = c; }
  return t;
})();
function residue(b, len) {
  let crc = 0xFFFF;
  for (let i = 0; i < len; i++) crc = (crc >>> 8) ^ CRC_T[(crc ^ b[i]) & 0xFF];
  return crc;
}
// two to ten 7-byte addresses of letters / digits / spaces, the last one marked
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
const ALPHA = 0.5, SPAN = 4;   // raised-cosine roll-off, pulse length each side in symbols
function rcPulse(x) {
  if (x === 0) return 1;
  const ax = Math.abs(x);
  if (ax >= SPAN) return 0;
  const s = Math.sin(Math.PI * x) / (Math.PI * x);
  const d = 1 - (2 * ALPHA * x) * (2 * ALPHA * x);
  if (Math.abs(d) < 1e-9) return (Math.PI / 4) * s;
  return s * Math.cos(Math.PI * ALPHA * x) / d;
}
// opts: rate, baud (9600 / 4800), txDelayMs, tailMs, amplitude (0..1)
function modulate(frame, opts = {}) {
  const rate = opts.rate || 48000, baud = opts.baud || 9600;
  const amp = Math.max(0, Math.min(1, opts.amplitude == null ? 0.5 : opts.amplitude));
  const preFlags = Math.max(4, Math.ceil(((opts.txDelayMs == null ? 300 : opts.txDelayMs) / 1000) * baud / 8));
  const postFlags = Math.max(3, Math.ceil(((opts.tailMs == null ? 30 : opts.tailMs) / 1000) * baud / 8));
  const bits = frameBits(frame, preFlags, postFlags);
  const sym = new Float32Array(bits.length);
  let lvl = 0, lfsr = 0;
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === 0) lvl ^= 1;
    const x = (lvl ^ (lfsr >> 16) ^ (lfsr >> 11)) & 1;
    lfsr = ((lfsr << 1) | x) & 0x1FFFF;
    sym[i] = x ? 1 : -1;
  }
  const sps = rate / baud;
  const total = Math.ceil(bits.length * sps);
  const pcm = Buffer.alloc(total * 2);
  const peak = 32767 * amp * 0.85;
  for (let n = 0; n < total; n++) {
    const t = n / sps;                       // in symbols; symbol k is centred at k + 0.5
    const k0 = Math.floor(t - 0.5);
    let v = 0;
    for (let k = k0 - SPAN + 1; k <= k0 + SPAN; k++) if (k >= 0 && k < sym.length) v += sym[k] * rcPulse(t - (k + 0.5));
    let s = Math.round(v * peak);
    if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
    pcm.writeInt16LE(s, n * 2);
  }
  return pcm;
}

// ---------------------------------------------------------------- RX
function lowpassTaps(rate, fc, N) {
  const taps = new Float64Array(N), M = (N - 1) / 2;
  let sum = 0;
  for (let n = 0; n < N; n++) {
    const x = n - M;
    const s = x === 0 ? 2 * fc / rate : Math.sin(2 * Math.PI * fc * x / rate) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * n / (N - 1));
    taps[n] = s * w; sum += taps[n];
  }
  for (let n = 0; n < N; n++) taps[n] /= sum;
  return taps;
}
class Fir {
  constructor(taps) { this.t = taps; this.n = taps.length; this.buf = new Float64Array(this.n * 2); this.i = 0; }
  push(x) {
    const n = this.n;
    this.buf[this.i] = x; this.buf[this.i + n] = x;
    if (++this.i === n) this.i = 0;
    let acc = 0;
    const b = this.buf, t = this.t, o = this.i;
    for (let k = 0; k < n; k++) acc += t[k] * b[o + k];
    return acc;
  }
}

class Slicer {
  constructor(owner, idx, threshold) {
    this.o = owner; this.idx = idx; this.th = threshold;
    this.phase = 0; this.prevY = 0;
    this.lfsr = 0; this.lastD = 0;
    this.pat = 0; this.acc = 0; this.nbits = 0;
    this.frame = new Uint8Array(MAX_FRAME + 2); this.len = 0;
    this.inFrame = false; this.sinceFlag = 0; this.flagRun = 0; this.lockedUntil = 0;
  }
  sample(y0) {
    const y = y0 - this.th, inc = this.o.inc;
    const ph0 = this.phase;
    let ph1 = ph0 + inc;
    const py = this.prevY;
    if ((y > 0) !== (py > 0) && py !== y) {
      const f = py / (py - y);              // where between the two samples the crossing was
      let e = ph0 + f * inc - 0.5;          // transitions belong half-way between bit centres
      e -= Math.round(e);
      ph1 -= e * (this.o.n < this.lockedUntil ? 0.3 : 0.6);
    }
    if (ph1 >= 1) {
      const g = (1 - ph0) / (ph1 - ph0);    // the bit centre, between the two samples
      const v = py + (y - py) * Math.max(0, Math.min(1, g));
      ph1 -= 1;
      this.bit(v > 0 ? 1 : 0);
    }
    this.phase = ph1; this.prevY = y;
  }
  bit(raw) {
    const d = (raw ^ (this.lfsr >> 16) ^ (this.lfsr >> 11)) & 1;   // descramble
    this.lfsr = ((this.lfsr << 1) | raw) & 0x1FFFF;
    const b = d === this.lastD ? 1 : 0;                              // NRZI
    this.lastD = d;
    this.sinceFlag++;
    this.pat = ((this.pat >> 1) | (b << 7)) & 0xFF;
    if (this.pat === 0x7E) {
      if (this.inFrame && this.len >= MIN_FRAME - 1 && this.nbits === 7) this.o.frameDone(this, this.len);
      this.len = 0; this.nbits = 0; this.acc = 0; this.inFrame = true;
      this.flagRun = this.sinceFlag === 8 ? this.flagRun + 1 : 1;
      if (this.flagRun >= 3) { this.o.lastFlagN = this.o.n; this.lockedUntil = this.o.n + this.o.rate * 0.5; }
      this.sinceFlag = 0;
      return;
    }
    if (this.pat === 0xFE) { this.inFrame = false; this.len = 0; this.nbits = 0; return; }
    if (!this.inFrame) return;
    if ((this.pat & 0xFC) === 0x7C) return;   // stuffed zero
    this.acc = (this.acc >> 1) | (b << 7);
    if (++this.nbits === 8) {
      if (this.len < MAX_FRAME + 2) this.frame[this.len++] = this.acc;
      else { this.inFrame = false; this.len = 0; }
      this.nbits = 0;
    }
  }
}

class Demodulator {
  // opts: rate, baud (9600 / 4800), anyFrame (every frame with good addresses), onFrame(frameWithoutFcs)
  constructor(opts = {}) {
    this.rate = opts.rate || 48000; this.baud = opts.baud || 9600;
    this.onFrame = opts.onFrame || (() => {});
    this.anyFrame = opts.anyFrame !== false;
    this.inc = this.baud / this.rate;
    const sps = this.rate / this.baud;
    let N = Math.max(9, Math.round(sps * 6)); if (N % 2 === 0) N++;
    this.lp = new Fir(lowpassTaps(this.rate, this.baud * 0.62, N));
    this.peak = 0; this.valley = 0;
    this.attack = 0.08; this.decay = 0.00012 * 48000 / this.rate;
    this.slicers = (opts.thresholds || [-0.12, 0, 0.12]).map((th, i) => new Slicer(this, i, th));
    this.n = 0; this.level = 0; this.lastFlagN = -1e12;
    this.recent = new Map();
    this.stats = { frames: 0 };
  }
  busy() { return this.n - this.lastFlagN < this.rate * 0.3; }
  process(samples) {
    if (Buffer.isBuffer(samples)) samples = new Int16Array(samples.buffer, samples.byteOffset, samples.length >> 1);
    const sl = this.slicers;
    for (let i = 0; i < samples.length; i++) {
      const x0 = samples[i] / 32768;
      const ax = x0 < 0 ? -x0 : x0;
      this.level = ax > this.level ? ax : this.level * 0.99995;
      this.n++;
      const x = this.lp.push(x0);
      this.peak = x >= this.peak ? this.peak + (x - this.peak) * this.attack : this.peak + (x - this.peak) * this.decay;
      this.valley = x <= this.valley ? this.valley + (x - this.valley) * this.attack : this.valley + (x - this.valley) * this.decay;
      const half = (this.peak - this.valley) / 2;
      if (half < 1e-5) continue;
      const y = (x - (this.peak + this.valley) / 2) / half;
      for (let k = 0; k < sl.length; k++) sl[k].sample(y);
    }
  }
  frameDone(slicer, len) {
    const f = slicer.frame;
    if (len < MIN_FRAME || residue(f, len) !== GOOD_RESIDUE) return;
    if (this.anyFrame && !saneAddr(f, len)) return;
    const body = Buffer.from(f.subarray(0, len - 2));
    const key = body.toString('hex'), now = this.n;
    const seen = this.recent.get(key);
    if (seen !== undefined && now - seen < this.rate) return;
    this.recent.set(key, now);
    if (this.recent.size > 64) for (const [k, v] of this.recent) if (now - v > this.rate * 2) this.recent.delete(k);
    this.lastFlagN = now;
    this.stats.frames++;
    this.onFrame(body, { slicer: slicer.idx });
  }
}

module.exports = { modulate, Demodulator };
