// GOES HRIT / EMWIN (1694.1 MHz) receiver, signal part: rtl_tcp IQ -> frames.
//
//   BPSK demodulator   DC removal, mix by an NCO (coarse frequency from the
//                      squared spectrum, fine from a Costas loop), AGC,
//                      root-raised-cosine matched filter, Gardner symbol timing
//                      with cubic interpolation, soft symbols out (Int8)
//   frames             the convolutionally coded sync word (0x1ACFFC1D) found in
//                      every polarity / symbol order the code can arrive in,
//                      Viterbi (k=7, r=1/2) per 1024-byte frame, CCSDS
//                      derandomizing, Reed-Solomon (255,223) x4 interleaved
//                      (dual basis or plain - whichever works is kept)
// What comes out is the 892-byte VCDU of each good frame; lrit.js takes it from
// there. Written here from the CCSDS / HRIT descriptions.
'use strict';
const { makeRs } = require('./rs');
const { fft } = require('./fft');

// ------------------------------------------------------------------ demodulator
function rrcTaps(sps, alpha, spanSym) {
  const n = Math.round(spanSym * sps) | 1, m = (n - 1) / 2, t = new Float64Array(n);
  let e = 0;
  for (let i = 0; i < n; i++) {
    const x = (i - m) / sps;
    let v;
    if (Math.abs(x) < 1e-9) v = 1 - alpha + 4 * alpha / Math.PI;
    else if (Math.abs(Math.abs(x) - 1 / (4 * alpha)) < 1e-9) v = alpha / Math.SQRT2 * ((1 + 2 / Math.PI) * Math.sin(Math.PI / (4 * alpha)) + (1 - 2 / Math.PI) * Math.cos(Math.PI / (4 * alpha)));
    else v = (Math.sin(Math.PI * x * (1 - alpha)) + 4 * alpha * x * Math.cos(Math.PI * x * (1 + alpha))) / (Math.PI * x * (1 - (4 * alpha * x) * (4 * alpha * x)));
    t[i] = v; e += v * v;
  }
  const g = 1 / Math.sqrt(e);
  for (let i = 0; i < n; i++) t[i] *= g;
  return t;
}

const SIN_N = 4096, SIN = new Float64Array(SIN_N + 1);
for (let i = 0; i <= SIN_N; i++) SIN[i] = Math.sin(2 * Math.PI * i / SIN_N);
const TWO_PI = 2 * Math.PI, TO_IDX = SIN_N / TWO_PI;

class BpskDemod {
  // inRate: SDR rate; symRate: 927000; onSoft(Int8Array): soft symbols, positive = 1
  constructor(inRate, symRate, onSoft, opts) {
    opts = opts || {};
    this.fs = inRate; this.symRate = symRate; this.onSoft = onSoft;
    this.sps = inRate / symRate;
    this.rrc = Float64Array.from(rrcTaps(this.sps, opts.alpha || 0.3, opts.span || 6));
    const n = this.rrc.length;
    this.hr = new Float64Array(n * 2); this.hi = new Float64Array(n * 2); this.hp = 0;
    this.dcr = 0; this.dci = 0;
    this.pow = 1e-3;
    this.ncoPh = 0; this.ncoF = 0; this.costasF = 0;   // rad / sample
    this.fftN = 16384; this.fftBuf = new Float64Array(2 * this.fftN); this.fftFill = 0; this.fftEvery = 0;
    this.coarseLocked = 0; this.carrierSnr = 0;
    this.mu = 0; this.hist = new Float64Array(8); this.prev = 0; this.prevQ = 0; this.mid = 0; this.midQ = 0; this.half = false;
    this.scale = 30;
    this.out = new Int8Array(65536); this.outN = 0;
    this.lockAvg = 0;       // |I| vs |Q| of the symbols: 1 = locked, 0 = noise
    this.symbols = 0;
  }
  process(u8) {
    // everything the per-sample loop touches is in locals (this runs 2+ million times a second)
    const n = u8.length >> 1, rrc = this.rrc, L = rrc.length, hr = this.hr, hi = this.hi;
    let dcr = this.dcr, dci = this.dci, ph = this.ncoPh, hp = this.hp;
    let h0 = this.hist[0], h1 = this.hist[1], h2 = this.hist[2], h3 = this.hist[3], h4 = this.hist[4], h5 = this.hist[5], h6 = this.hist[6], h7 = this.hist[7];
    let mu = this.mu, half = this.half, mid = this.mid, midQ = this.midQ, prev = this.prev, prevQ = this.prevQ;
    let amp = this.amp || 1, costasF = this.costasF, scale = this.scale, lockAvg = this.lockAvg;
    const step = this.sps / 2, fb = this.fftBuf, fftN = this.fftN;
    let fftFill = this.fftFill, fftEvery = this.fftEvery;
    const out = this.out;
    let outN = this.outN;
    for (let i = 0; i < n; i++) {
      let re = u8[2 * i] - 127.5, im = u8[2 * i + 1] - 127.5;
      dcr += (re - dcr) * 1e-4; dci += (im - dci) * 1e-4;
      re -= dcr; im -= dci;
      ph += this.ncoF + costasF;
      if (ph >= TWO_PI) ph -= TWO_PI; else if (ph < 0) ph += TWO_PI;
      const k = (ph * TO_IDX) | 0;
      const sn = SIN[k], cs = SIN[(k + 1024) & 4095];
      const r2 = re * cs + im * sn, i2 = im * cs - re * sn;
      if (fftEvery > 0) fftEvery--;
      else {
        const j = 2 * fftFill++;
        fb[j] = r2 * r2 - i2 * i2; fb[j + 1] = 2 * r2 * i2;
        if (fftFill === fftN) {
          this.ncoPh = ph; this.costasF = costasF; this.coarse(); ph = this.ncoPh; costasF = this.costasF;
          fftFill = 0; fftEvery = this.coarseLocked >= 3 ? this.fs * 2 : this.fs / 8;
        }
      }
      hr[hp] = hr[hp + L] = r2; hi[hp] = hi[hp + L] = i2;
      if (++hp >= L) hp = 0;
      let fr = 0, fi = 0;
      for (let t = 0; t < L; t++) { const c = rrc[t]; fr += c * hr[hp + t]; fi += c * hi[hp + t]; }
      h0 = h2; h1 = h3; h2 = h4; h3 = h5; h4 = h6; h5 = h7; h6 = fr; h7 = fi;
      mu += 1;
      while (mu >= step) {
        mu -= step;
        let tt = 1 - mu;
        if (tt < 0) tt = 0; else if (tt > 1) tt = 1;
        const yr = h2 + 0.5 * tt * (h4 - h0 + tt * (2 * h0 - 5 * h2 + 4 * h4 - h6 + tt * (3 * (h2 - h4) + h6 - h0)));
        const yi = h3 + 0.5 * tt * (h5 - h1 + tt * (2 * h1 - 5 * h3 + 4 * h5 - h7 + tt * (3 * (h3 - h5) + h7 - h1)));
        if (!half) { mid = yr; midQ = yi; half = true; continue; }
        half = false;
        const g = 1 / amp;
        // Gardner timing error (normalized by the signal level)
        let ted = ((prev - yr) * mid + (prevQ - yi) * midQ) * g * g;
        if (ted > 10) ted = 10; else if (ted < -10) ted = -10;
        mu -= ted * 0.03;
        prev = yr; prevQ = yi;
        // Costas (BPSK): the symbol should be all on I
        const err = (yr > 0 ? yi : -yi) * g;
        costasF += 2e-5 * err;
        if (costasF > 0.02) costasF = 0.02; else if (costasF < -0.02) costasF = -0.02;
        ph += 0.01 * err;
        const ar = yr < 0 ? -yr : yr, ai = yi < 0 ? -yi : yi;
        amp += (ar + ai - amp) * 2e-3;
        lockAvg += ((ar - ai) / (ar + ai + 1e-9) - lockAvg) * 1e-3;
        scale += ((ar > 0 ? 60 / (ar * g + 1e-9) : 30) - scale) * 1e-3;
        const v = Math.round(yr * g * scale);
        out[outN++] = v > 127 ? 127 : v < -127 ? -127 : v;
        this.symbols++;
        if (outN === out.length) { this.outN = outN; this.flush(); outN = 0; }
      }
    }
    this.dcr = dcr; this.dci = dci; this.ncoPh = ph; this.hp = hp;
    const hs = this.hist; hs[0] = h0; hs[1] = h1; hs[2] = h2; hs[3] = h3; hs[4] = h4; hs[5] = h5; hs[6] = h6; hs[7] = h7;
    this.mu = mu; this.half = half; this.mid = mid; this.midQ = midQ; this.prev = prev; this.prevQ = prevQ;
    this.amp = amp; this.costasF = costasF; this.scale = scale; this.lockAvg = lockAvg;
    this.fftFill = fftFill; this.fftEvery = fftEvery;
    this.outN = outN;
    this.flush();
  }
  flush() { if (this.outN) { this.onSoft(this.out.slice(0, this.outN)); this.outN = 0; } }
  coarse() {
    // squaring removes the BPSK modulation: a tone at twice the carrier offset
    const N = this.fftN;
    const X = fft(this.fftBuf, new Float64Array(2 * N), N);
    let best = 0, bk = 0, tot = 0;
    for (let k = 0; k < N; k++) { const m = X[2 * k] * X[2 * k] + X[2 * k + 1] * X[2 * k + 1]; tot += m; if (m > best) { best = m; bk = k; } }
    const snr = best / (tot / N);
    this.carrierSnr = snr;
    if (snr > 40) {
      const f = (bk > N / 2 ? bk - N : bk) * this.fs / N / 2;   // Hz, left over after the NCO
      if (Math.abs(f) > 300) { this.ncoF += TWO_PI * f / this.fs; this.costasF = 0; }
      this.coarseLocked = Math.min(this.coarseLocked + 1, 10);
    } else this.coarseLocked = Math.max(0, this.coarseLocked - 1);
  }
  frequencyHz() { return (this.ncoF + this.costasF) * this.fs / TWO_PI; }
}
function cub(p0, p1, p2, p3, t) { return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0))); }

// ------------------------------------------------------------------ frames
const FRAME_BYTES = 1024, FRAME_BITS = FRAME_BYTES * 8, SOFT_FRAME = FRAME_BITS * 2;
const SYNC = 0x1acffc1d, SYNC_INV = 0xe20330e5;
const POLY_A = 0x4f, POLY_B = 0x6d;
const PARITY = new Uint8Array(128);
for (let i = 0; i < 128; i++) { let b = i, p = 0; while (b) { p ^= b & 1; b >>= 1; } PARITY[i] = p; }
// the sync word through the encoder (as +-1), from a zero state; its first 12
// symbols depend on the bits before it, so only the last 52 are compared
const ENC = (function () {
  const o = []; let st = 0;
  for (let i = 31; i >= 0; i--) { st = ((st << 1) | ((SYNC >>> i) & 1)) & 0x7f; o.push(PARITY[st & POLY_A] ? 1 : -1, PARITY[st & POLY_B] ? 1 : -1); }
  return Int8Array.from(o);
})();
const CMP_FROM = 12, CMP_N = 64 - CMP_FROM;

// variants: bit0 = first symbol of each pair inverted, bit1 = second inverted,
// bit2 = the two swapped (BPSK's 180-degree ambiguity is variant 3)
function fixPair(a, b, v) {
  if (v & 4) { const t = a; a = b; b = t; }
  if (v & 1) a = -a;
  if (v & 2) b = -b;
  return [a, b];
}

const PN = (function () {
  // CCSDS pseudo-random sequence: x^8 + x^7 + x^5 + x^3 + 1, all ones to start
  const out = new Uint8Array(255);
  let r = 0xff;
  for (let i = 0; i < 255; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      const bit = r & 1;
      byte = (byte << 1) | bit;
      const fb = ((r >> 0) ^ (r >> 3) ^ (r >> 5) ^ (r >> 7)) & 1;
      r = (r >> 1) | (fb << 7);
    }
    out[i] = byte;
  }
  return out;
})();

const rsCcsds = makeRs(0x187, 112, 11, 32, 0);
const TAL = [0x8d, 0xef, 0xec, 0x86, 0xfa, 0x99, 0xaf, 0x7b];
const TO_DUAL = new Uint8Array(256), FROM_DUAL = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let v = 0;
  for (let j = 0; j < 8; j++) for (let k = 0; k < 8; k++) if (i & (1 << k)) v ^= TAL[7 - k] & (1 << j);
  TO_DUAL[i] = v; FROM_DUAL[v] = i;
}
function rsBlock(blk, dual) {
  if (!dual) return rsCcsds.decode(blk);
  for (let i = 0; i < blk.length; i++) blk[i] = FROM_DUAL[blk[i]];
  const n = rsCcsds.decode(blk);
  for (let i = 0; i < blk.length; i++) blk[i] = TO_DUAL[blk[i]];
  return n;
}

// Viterbi over soft pairs (positive = 1); returns the decoded bytes and the
// number of channel symbols that disagree with the decoded bits re-encoded
// (the channel's error rate - the signal quality).
const DEC = new Uint8Array((FRAME_BITS + 64) * 64);
function viterbi(soft, nbits) {
  const steps = Math.min(nbits + 64, soft.length >> 1);
  let pm = new Int32Array(64), npm = new Int32Array(64);
  for (let t = 0; t < steps; t++) {
    const s0 = soft[2 * t], s1 = soft[2 * t + 1];
    npm.fill(-0x3fffffff);
    for (let st = 0; st < 64; st++) {
      const base = pm[st];
      const sh0 = (st << 1) & 0x7f, sh1 = sh0 | 1;
      const m0 = base + (PARITY[sh0 & POLY_A] ? s0 : -s0) + (PARITY[sh0 & POLY_B] ? s1 : -s1);
      const ns0 = sh0 & 0x3f;
      if (m0 > npm[ns0]) { npm[ns0] = m0; DEC[t * 64 + ns0] = st >> 5; }
      const m1 = base + (PARITY[sh1 & POLY_A] ? s0 : -s0) + (PARITY[sh1 & POLY_B] ? s1 : -s1);
      const ns1 = sh1 & 0x3f;
      if (m1 > npm[ns1]) { npm[ns1] = m1; DEC[t * 64 + ns1] = st >> 5; }
    }
    const tmp = pm; pm = npm; npm = tmp;
    if ((t & 255) === 0) { let mx = -0x7fffffff; for (let k = 0; k < 64; k++) if (pm[k] > mx) mx = pm[k]; for (let k = 0; k < 64; k++) pm[k] -= mx; }
  }
  let st = 0, best = -0x7fffffff;
  for (let k = 0; k < 64; k++) if (pm[k] > best) { best = pm[k]; st = k; }
  const bits = new Uint8Array(steps);
  for (let t = steps - 1; t >= 0; t--) { bits[t] = st & 1; st = ((st >> 1) | (DEC[t * 64 + st] << 5)) & 0x3f; }
  const out = new Uint8Array(nbits >> 3);
  for (let i = 0; i < nbits; i++) if (bits[i]) out[i >> 3] |= 0x80 >> (i & 7);
  // re-encode (from the 6 bits before the frame, unknown: start after them)
  let errs = 0, cmp = 0, sr = 0;
  for (let i = 0; i < nbits; i++) {
    sr = ((sr << 1) | bits[i]) & 0x7f;
    if (i < 6) continue;
    const a = PARITY[sr & POLY_A], b = PARITY[sr & POLY_B];
    if ((soft[2 * i] > 0 ? 1 : 0) !== a) errs++;
    if ((soft[2 * i + 1] > 0 ? 1 : 0) !== b) errs++;
    cmp += 2;
  }
  return { bytes: out, ber: errs / cmp };
}
function popcount32(x) { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24; }

class Framer {
  // onVcdu(Uint8Array(892)); soft symbols in through push()
  constructor(onVcdu) {
    this.onVcdu = onVcdu;
    this.buf = new Int8Array(0);
    this.variant = -1; this.pos = 0;
    this.frames = 0; this.bad = 0; this.rsFixed = 0; this.dual = null; this.ber = null; this.lastGood = 0;
  }
  push(sym) {
    const b = new Int8Array(this.buf.length + sym.length);
    b.set(this.buf); b.set(sym, this.buf.length);
    this.buf = b;
    this.work();
  }
  correlate(at) {
    let best = -1, bv = 0;
    const buf = this.buf;
    for (let v = 0; v < 8; v++) {
      let c = 0;
      for (let k = CMP_FROM; k < 64; k += 2) {
        let a = buf[at + k], b = buf[at + k + 1];
        if (v & 4) { const t = a; a = b; b = t; }
        if (v & 1) a = -a;
        if (v & 2) b = -b;
        if ((a > 0) === (ENC[k] > 0)) c++;
        if ((b > 0) === (ENC[k + 1] > 0)) c++;
      }
      if (c > best) { best = c; bv = v; }
    }
    return { c: best, v: bv };
  }
  work() {
    for (;;) {
      if (this.variant < 0) {
        if (this.buf.length < SOFT_FRAME + 192) return;
        let best = { c: 0 }, at = 0;
        for (let i = 0; i + 64 <= SOFT_FRAME + 1; i++) {      // every symbol: the pair boundary isn't known
          const r = this.correlate(i);
          if (r.c > best.c) { best = r; at = i; if (r.c >= CMP_N - 1) break; }
        }
        if (best.c < CMP_N - 8) { this.buf = this.buf.slice(SOFT_FRAME / 2); continue; }
        this.variant = best.v; this.pos = at;
      }
      if (this.buf.length < this.pos + SOFT_FRAME + 128) return;
      const n = SOFT_FRAME + 128;
      const s = new Int8Array(n);
      for (let k = 0; k < n; k += 2) { const p = fixPair(this.buf[this.pos + k], this.buf[this.pos + k + 1], this.variant); s[k] = p[0]; s[k + 1] = p[1]; }
      const v = viterbi(s, FRAME_BITS);
      const data = v.bytes;
      let sync = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
      if (popcount32(sync ^ SYNC_INV) < popcount32(sync ^ SYNC)) { for (let i = 0; i < FRAME_BYTES; i++) data[i] ^= 0xff; sync = (~sync) >>> 0; }
      this.ber = this.ber === null ? v.ber : this.ber * 0.9 + v.ber * 0.1;
      if (this.frame(data, popcount32(sync ^ SYNC))) { this.pos += SOFT_FRAME; this.lastGood = Date.now(); }
      else {
        this.bad++;
        const r = this.correlate(this.pos);
        if (r.c < CMP_N - 10) { this.variant = -1; this.buf = this.buf.slice(this.pos); this.pos = 0; continue; }
        this.pos += SOFT_FRAME;
      }
      if (this.pos > SOFT_FRAME * 4) { this.buf = this.buf.slice(this.pos); this.pos = 0; }
    }
  }
  rsFrame(data, dual) {
    const out = new Uint8Array(892), blk = new Uint8Array(255);
    let fixed = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 255; i++) blk[i] = data[4 + i * 4 + j];
      const n = rsBlock(blk, dual);
      if (n < 0) return null;
      fixed += n;
      for (let i = 0; i < 223; i++) out[i * 4 + j] = blk[i];
    }
    this.rsFixed += fixed;
    return out;
  }
  frame(data, syncErrors) {
    if (syncErrors > 8) return false;
    for (let j = 0; j < FRAME_BYTES - 4; j++) data[4 + j] ^= PN[j % 255];
    const order = this.dual === true ? [true, false] : [false, true];
    let out = null;
    for (const dual of order) { out = this.rsFrame(data, dual); if (out) { this.dual = dual; break; } }
    if (!out) return false;
    this.frames++;
    this.onVcdu(out);
    return true;
  }
}

// For tests: the transmit side (VCDU -> RS -> randomize -> sync -> encode).
function encodeFrame(vcdu, dual, state) {
  const data = new Uint8Array(FRAME_BYTES);
  data[0] = 0x1a; data[1] = 0xcf; data[2] = 0xfc; data[3] = 0x1d;
  const blk = new Uint8Array(223);
  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 223; i++) blk[i] = dual ? FROM_DUAL[vcdu[i * 4 + j]] : vcdu[i * 4 + j];
    const par = rsCcsds.encode(blk);
    for (let i = 0; i < 223; i++) data[4 + i * 4 + j] = vcdu[i * 4 + j];
    for (let i = 0; i < 32; i++) data[4 + (223 + i) * 4 + j] = dual ? TO_DUAL[par[i]] : par[i];
  }
  for (let j = 0; j < FRAME_BYTES - 4; j++) data[4 + j] ^= PN[j % 255];
  const sym = new Int8Array(SOFT_FRAME);
  let sr = state.sr || 0;
  for (let i = 0; i < FRAME_BITS; i++) {
    sr = ((sr << 1) | ((data[i >> 3] >> (7 - (i & 7))) & 1)) & 0x7f;
    sym[2 * i] = PARITY[sr & POLY_A] ? 1 : -1; sym[2 * i + 1] = PARITY[sr & POLY_B] ? 1 : -1;
  }
  state.sr = sr;
  return sym;
}

module.exports = { BpskDemod, Framer, viterbi, rrcTaps, PN, rsCcsds, TO_DUAL, FROM_DUAL, rsBlock, encodeFrame, fixPair, SYNC, FRAME_BYTES, SOFT_FRAME };
