// Small signal-processing toolkit shared by the Weather decoders - all plain
// JS, no outside libraries.
//
//   lowpassTaps(n, cutoff)        windowed-sinc FIR taps (cutoff = fraction of the sample rate)
//   Fir                            real FIR filter, streaming
//   ComplexDecimator               complex FIR + keep every Nth sample, streaming
//   UsbFromIq                      rtl_tcp 8-bit IQ -> USB audio (Float32, `audioRate`)
//   Decimator                      real audio FIR + keep every Nth (e.g. 48 kHz -> 12 kHz)
//   Goertzel                       one-frequency power over a block
'use strict';

function lowpassTaps(n, cutoff) {
  // n odd; cutoff in cycles/sample (0..0.5). Blackman window, unity DC gain.
  const taps = new Float64Array(n);
  const m = (n - 1) / 2;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - m;
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (n - 1));
    taps[i] = sinc * w;
    sum += taps[i];
  }
  for (let i = 0; i < n; i++) taps[i] /= sum;
  return taps;
}

// Real FIR with a circular history; process() returns a new Float32Array.
class Fir {
  constructor(taps) { this.taps = taps; this.hist = new Float64Array(taps.length); this.pos = 0; }
  step(x) {
    const t = this.taps, h = this.hist, n = t.length;
    h[this.pos] = x;
    let acc = 0, k = this.pos;
    for (let i = 0; i < n; i++) { acc += t[i] * h[k]; if (--k < 0) k = n - 1; }
    if (++this.pos >= n) this.pos = 0;
    return acc;
  }
  process(input) { const out = new Float32Array(input.length); for (let i = 0; i < input.length; i++) out[i] = this.step(input[i]); return out; }
}

// Real decimator: FIR evaluated only on the kept samples.
class Decimator {
  constructor(factor, taps) {
    this.factor = factor;
    this.taps = taps || lowpassTaps(factor * 16 + 1, 0.45 / factor);
    this.hist = new Float64Array(this.taps.length * 2);
    this.n = this.taps.length; this.pos = 0; this.phase = 0;
  }
  process(input) {
    const out = [];
    const t = this.taps, n = this.n, h = this.hist;
    for (let i = 0; i < input.length; i++) {
      // double-length buffer so the window is always contiguous
      h[this.pos] = h[this.pos + n] = input[i];
      if (++this.pos >= n) this.pos = 0;
      if (++this.phase >= this.factor) {
        this.phase = 0;
        let acc = 0;
        for (let k = 0; k < n; k++) acc += t[k] * h[this.pos + k];
        out.push(acc);
      }
    }
    return Float32Array.from(out);
  }
}

// Complex decimator: input interleaved re/im Float32Array.
class ComplexDecimator {
  constructor(factor, taps) {
    this.factor = factor;
    this.taps = taps;
    this.n = taps.length;
    this.hr = new Float64Array(this.n * 2); this.hi = new Float64Array(this.n * 2);
    this.pos = 0; this.phase = 0;
  }
  process(iq) {
    const len = iq.length >> 1;
    const out = new Float32Array(2 * Math.ceil(len / this.factor) + 2);
    let o = 0;
    const t = this.taps, n = this.n, hr = this.hr, hi = this.hi;
    for (let i = 0; i < len; i++) {
      hr[this.pos] = hr[this.pos + n] = iq[2 * i];
      hi[this.pos] = hi[this.pos + n] = iq[2 * i + 1];
      if (++this.pos >= n) this.pos = 0;
      if (++this.phase >= this.factor) {
        this.phase = 0;
        let ar = 0, ai = 0;
        for (let k = 0; k < n; k++) { ar += t[k] * hr[this.pos + k]; ai += t[k] * hi[this.pos + k]; }
        out[o++] = ar; out[o++] = ai;
      }
    }
    return out.subarray(0, o);
  }
}

// rtl_tcp IQ (unsigned 8-bit pairs) -> upper-sideband audio.
//   inRate:     the SDR's sample rate (e.g. 240000)
//   offsetHz:   where the dial frequency sits in the IQ (dial - tuned centre);
//               tuning the SDR a little away from the dial keeps its DC spike
//               out of the audio
//   audioRate:  output rate; inRate / audioRate must be a whole number
// Steps: shift the dial to 0 Hz, low-pass to +-4 kHz and decimate to 24 kHz,
// shift by -1.5 kHz, low-pass +-1.5 kHz (keeps 0..3 kHz of the upper
// sideband only), shift back, decimate to audioRate, take the real part.
class UsbFromIq {
  constructor(inRate, offsetHz, audioRate) {
    this.inRate = inRate; this.audioRate = audioRate;
    this.mid = 24000;
    if (inRate % this.mid || this.mid % audioRate) throw new Error('UsbFromIq: rates must divide evenly');
    this.d1 = new ComplexDecimator(inRate / this.mid, lowpassTaps(Math.round(inRate / this.mid) * 10 + 1, 4000 / inRate));
    this.d2 = new ComplexDecimator(this.mid / audioRate, lowpassTaps(129, 1500 / this.mid));
    this.ph1 = 0; this.dph1 = -2 * Math.PI * offsetHz / inRate;
    this.ph2 = 0; this.dph2 = -2 * Math.PI * 1500 / this.mid;
    this.ph3 = 0; this.dph3 = 2 * Math.PI * 1500 / audioRate;
    this.gain = 1;
  }
  setOffset(offsetHz) { this.dph1 = -2 * Math.PI * offsetHz / this.inRate; }
  process(u8) {
    const n = u8.length >> 1;
    const iq = new Float32Array(2 * n);
    let p = this.ph1; const dp = this.dph1;
    for (let i = 0; i < n; i++) {
      const re = (u8[2 * i] - 127.5) / 127.5, im = (u8[2 * i + 1] - 127.5) / 127.5;
      const c = Math.cos(p), s = Math.sin(p);
      iq[2 * i] = re * c - im * s; iq[2 * i + 1] = re * s + im * c;
      p += dp; if (p > Math.PI) p -= 2 * Math.PI; else if (p < -Math.PI) p += 2 * Math.PI;
    }
    this.ph1 = p;
    const a = this.d1.process(iq);
    p = this.ph2;
    for (let i = 0; i < a.length; i += 2) {
      const c = Math.cos(p), s = Math.sin(p), re = a[i], im = a[i + 1];
      a[i] = re * c - im * s; a[i + 1] = re * s + im * c;
      p += this.dph2; if (p < -Math.PI) p += 2 * Math.PI;
    }
    this.ph2 = p;
    const b = this.d2.process(a);
    const out = new Float32Array(b.length >> 1);
    p = this.ph3;
    for (let i = 0; i < out.length; i++) {
      // real part of (b * e^{+j p})
      out[i] = (b[2 * i] * Math.cos(p) - b[2 * i + 1] * Math.sin(p)) * 2;
      p += this.dph3; if (p > Math.PI) p -= 2 * Math.PI;
    }
    this.ph3 = p;
    // slow AGC so decoders see a steady level
    let pk = 0;
    for (let i = 0; i < out.length; i++) pk = Math.max(pk, Math.abs(out[i]));
    if (pk > 0) this.gain = this.gain * 0.9 + (0.5 / pk) * 0.1;
    for (let i = 0; i < out.length; i++) out[i] *= this.gain;
    return out;
  }
}

// Power of one frequency over a block (Goertzel).
function goertzel(block, freq, rate, start, len) {
  const w = 2 * Math.PI * freq / rate, c = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  const end = (start || 0) + (len || block.length);
  for (let i = start || 0; i < end; i++) { const s0 = block[i] + c * s1 - s2; s2 = s1; s1 = s0; }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

// 16-bit little-endian PCM Buffer -> Float32Array (-1..1).
function pcm16ToFloat(buf) {
  const n = buf.length >> 1, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(2 * i) / 32768;
  return out;
}

module.exports = { lowpassTaps, Fir, Decimator, ComplexDecimator, UsbFromIq, goertzel, pcm16ToFloat };
