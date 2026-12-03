// All seven NOAA Weather Radio channels (162.400 - 162.550 MHz) at once from
// one SDR: rtl_tcp IQ at 1.024 MS/s tuned 175 kHz below the middle of the band
// (keeps the dongle's DC spike out), the band shifted to 0 Hz and decimated to
// 256 kHz, then each channel shifted to 0 Hz, decimated to 25.6 kHz and FM
// demodulated (phase difference). Out: audio per channel + its signal level.
//
//   const rx = new NwrSdr({ channels: [162400000, ...], onAudio(i, Float32Array) })
//   rx.tuneHz (where to tune the SDR), rx.rate (1024000), rx.process(u8)
'use strict';
const { lowpassTaps, ComplexDecimator } = require('./dsp');

const BAND_MID = 162475000;
const CHANNELS = [162400000, 162425000, 162450000, 162475000, 162500000, 162525000, 162550000];

class NwrSdr {
  constructor(opts) {
    this.rate = 1024000;
    this.tuneHz = BAND_MID - 175000;
    this.channels = opts.channels && opts.channels.length ? opts.channels : CHANNELS;
    this.onAudio = opts.onAudio;
    this.audioRate = 25600;
    // band to 0 Hz: phasor at 1.024 MS/s
    this.bp = { r: 1, i: 0 }; const bw = 2 * Math.PI * -175000 / this.rate;
    this.bstep = { r: Math.cos(bw), i: Math.sin(bw) };
    this.band = new ComplexDecimator(4, lowpassTaps(4 * 16 + 1, 100000 / this.rate));
    this.ch = this.channels.map((f) => {
      const w = 2 * Math.PI * -(f - BAND_MID) / 256000;
      return { f, p: { r: 1, i: 0 }, step: { r: Math.cos(w), i: Math.sin(w) }, dec: new ComplexDecimator(10, lowpassTaps(10 * 12 + 1, 8000 / 256000)), pr: 1, pi: 0, power: 0 };
    });
  }
  process(u8) {
    const n = u8.length >> 1, iq = new Float32Array(2 * n);
    let pr = this.bp.r, pi = this.bp.i;
    const sr = this.bstep.r, si = this.bstep.i;
    for (let k = 0; k < n; k++) {
      const re = (u8[2 * k] - 127.5) / 127.5, im = (u8[2 * k + 1] - 127.5) / 127.5;
      iq[2 * k] = re * pr - im * pi; iq[2 * k + 1] = re * pi + im * pr;
      const t = pr * sr - pi * si; pi = pr * si + pi * sr; pr = t;
    }
    const g = 1 / Math.sqrt(pr * pr + pi * pi); this.bp.r = pr * g; this.bp.i = pi * g;
    const b = this.band.process(iq);
    const m = b.length >> 1;
    this.ch.forEach((c, idx) => {
      const x = new Float32Array(2 * m);
      let cr = c.p.r, ci = c.p.i;
      const tr = c.step.r, ti = c.step.i;
      for (let k = 0; k < m; k++) {
        const re = b[2 * k], im = b[2 * k + 1];
        x[2 * k] = re * cr - im * ci; x[2 * k + 1] = re * ci + im * cr;
        const t = cr * tr - ci * ti; ci = cr * ti + ci * tr; cr = t;
      }
      const gg = 1 / Math.sqrt(cr * cr + ci * ci); c.p.r = cr * gg; c.p.i = ci * gg;
      const z = c.dec.process(x);
      const q = z.length >> 1, audio = new Float32Array(q);
      let lr = c.pr, li = c.pi, pow = 0;
      for (let k = 0; k < q; k++) {
        const re = z[2 * k], im = z[2 * k + 1];
        // phase step = instantaneous frequency; +-5 kHz deviation -> about +-1.2 rad
        audio[k] = Math.atan2(im * lr - re * li, re * lr + im * li) / 1.5;
        lr = re; li = im;
        pow += re * re + im * im;
      }
      c.pr = lr; c.pi = li;
      if (q) c.power = c.power * 0.8 + 0.2 * (pow / q);
      this.onAudio(idx, audio);
    });
  }
  // dB (full scale) of each channel's signal
  levels() { return this.ch.map((c) => ({ mhz: c.f / 1e6, db: c.power > 1e-10 ? Math.round(10 * Math.log10(c.power)) : -99 })); }
}

module.exports = { NwrSdr, CHANNELS, BAND_MID };
