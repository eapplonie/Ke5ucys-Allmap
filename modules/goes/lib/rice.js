// Rice decompression (CCSDS 121.0 lossless, the "szip" method) for HRIT
// images: each packet holds one or more scan lines, each coded on its own.
//
//   blocks of J samples, each with a coding option ID (3 bits for 8-bit
//   samples): 0 = low entropy (zero blocks / second extension), 1..6 = split
//   samples with k = ID-1, 7 = uncompressed. With preprocessing (unit-delay
//   predictor), each reference interval starts with a raw reference sample and
//   the rest are mapped prediction residuals.
//
// The details that vary between encoders (how many blocks a reference interval
// has, whether it is padded to a byte) are worked out from the data: the
// right ones use up the packet exactly. Written here from the CCSDS 121.0 /
// libaec descriptions.
'use strict';

class Bits {
  constructor(buf) { this.b = buf; this.pos = 0; this.end = buf.length * 8; }
  bit() { if (this.pos >= this.end) throw RANGE; const p = this.pos++; return (this.b[p >> 3] >> (7 - (p & 7))) & 1; }
  get(n) { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | this.bit(); return v; }
  fs() { let z = 0; while (this.bit() === 0) { z++; if (z > 64) throw RANGE; } return z; }
  align() { this.pos = (this.pos + 7) & ~7; }
}
const RANGE = new Error('ran out of bits');

// one coded stream -> `count` samples. opts: { J, n, pre, rsi (blocks), padRsi }
function decode(buf, count, opts) {
  const J = opts.J, n = opts.n || 8, pre = opts.pre !== false, rsi = opts.rsi, xmax = (1 << n) - 1, med = 1 << (n - 1);
  const idLen = n <= 2 ? 1 : n <= 4 ? 2 : n <= 8 ? 3 : n <= 16 ? 4 : 5;
  const idUncomp = (1 << idLen) - 1;
  const br = new Bits(buf);
  const out = new Uint8Array(count + J * 2);
  let o = 0;
  while (o < count) {
    // one reference interval: rsi blocks of residuals, the first starting with a reference
    const res = [];
    for (let b = 0; b < rsi && o + res.length < count; b++) {
      const ref = pre && b === 0;
      const id = br.get(idLen);
      if (id === 0) {
        const sel = br.bit();
        if (ref) res.push(br.get(n));
        if (sel === 0) {
          let zb = br.fs() + 1;
          if (zb === 5) zb = Math.min(rsi - b, 64 - (b % 64));
          else if (zb > 5) zb--;
          const zeros = zb * J - (ref ? 1 : 0);
          for (let i = 0; i < zeros; i++) res.push(0);
          b += zb - 1;
        } else {
          for (let i = ref ? 1 : 0; i < J;) {
            const m = br.fs();
            let beta = 0; while ((beta + 1) * (beta + 2) / 2 <= m) beta++;
            const d1 = m - beta * (beta + 1) / 2;
            if ((i & 1) === 0) { res.push(beta - d1); i++; }
            res.push(d1); i++;
          }
        }
      } else if (id === idUncomp) {
        for (let i = 0; i < J; i++) res.push(br.get(n));
      } else {
        const k = id - 1;
        const cnt = ref ? J - 1 : J;
        if (ref) res.push(br.get(n));
        const hi = new Array(cnt);
        for (let i = 0; i < cnt; i++) hi[i] = br.fs();
        for (let i = 0; i < cnt; i++) res.push((hi[i] << k) | br.get(k));
      }
    }
    // undo the predictor
    if (pre) {
      let last = res[0];
      out[o++] = last;
      for (let i = 1; i < res.length; i++) {
        const d = res[i];
        const halfD = (d >> 1) + (d & 1);
        const mask = (last & med) ? xmax : 0;
        if (halfD <= (mask ^ last)) last += (d & 1) ? -((d + 1) >> 1) : (d >> 1);
        else last = mask ^ d;
        out[o++] = last;
      }
    } else for (const d of res) out[o++] = d;
    if (opts.padRsi) br.align();
  }
  return { pixels: out.subarray(0, count), bitsUsed: br.pos, bitsTotal: br.end };
}

// Decodes one packet of `lines` scan lines of `cols` pixels, trying the
// encoder variants until one fits (remembered in `memo` for the next packet).
function decodeLines(buf, cols, lines, J, flags, memo) {
  const pre = flags === undefined ? true : !!((flags & 32) || (flags & 8));   // szip NN option (or libaec PREPROCESS)
  const variants = [];
  for (const rsi of [Math.ceil(cols / J), Math.floor(cols / J), 64, 128]) for (const padRsi of [false, true]) {
    if (rsi > 0 && !variants.some((v) => v.rsi === rsi && v.padRsi === padRsi)) variants.push({ J, n: 8, pre, rsi, padRsi });
  }
  const tryOne = (v) => {
    const out = new Uint8Array(cols * lines);
    let pos = 0;
    // each line coded on its own (byte-aligned)
    for (let l = 0; l < lines; l++) {
      const r = decode(buf.subarray(pos >> 3), cols, v);
      out.set(r.pixels, l * cols);
      pos += (r.bitsUsed + 7) & ~7;
    }
    const left = buf.length * 8 - pos;
    if (left < 0 || left >= 16) throw RANGE;   // a right guess uses up the packet
    return out;
  };
  if (memo && memo.v) { try { return tryOne(memo.v); } catch (_) {} }
  for (const v of variants) {
    try { const out = tryOne(v); if (memo) memo.v = v; return out; } catch (_) {}
  }
  return null;
}

// For tests: an encoder (split-sample options and uncompressed, with the predictor).
function encode(samples, opts) {
  const J = opts.J, n = 8, rsi = opts.rsi, xmax = 255;
  const bits = [];
  const put = (v, len) => { for (let i = len - 1; i >= 0; i--) bits.push((v >> i) & 1); };
  let i = 0;
  while (i < samples.length) {
    const end = Math.min(samples.length, i + rsi * J);
    let last = samples[i];
    const res = [samples[i]];
    for (let k = i + 1; k < i + Math.ceil((end - i) / J) * J; k++) {
      const x = k < end ? samples[k] : samples[end - 1];
      const theta = Math.min(last, xmax - last), d = x - last;
      let m;
      if (d >= 0 && d <= theta) m = 2 * d; else if (d < 0 && -d <= theta) m = -2 * d - 1; else m = theta + Math.abs(d);
      res.push(m); last = x;
    }
    for (let b = 0; b * J < res.length; b++) {
      const blk = res.slice(b * J, b * J + J), ref = b === 0;
      const body = ref ? blk.slice(1) : blk;
      let bestK = -1, bestLen = J * n;
      for (let k = 0; k <= 5; k++) { let len = 0; for (const v of body) len += (v >> k) + 1 + k; if (len < bestLen) { bestLen = len; bestK = k; } }
      if (bestK < 0) { put(7, 3); for (const v of blk) put(v, n); continue; }
      put(bestK + 1, 3);
      if (ref) put(blk[0], n);
      for (const v of body) { for (let z = 0; z < (v >> bestK); z++) bits.push(0); bits.push(1); }
      for (const v of body) put(v & ((1 << bestK) - 1), bestK);
    }
    i = end;
  }
  while (bits.length % 8) bits.push(0);
  const out = new Uint8Array(bits.length / 8);
  for (let k = 0; k < bits.length; k++) if (bits[k]) out[k >> 3] |= 0x80 >> (k & 7);
  return out;
}

module.exports = { decode, decodeLines, encode };
