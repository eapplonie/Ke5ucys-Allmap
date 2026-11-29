'use strict';
// FT8 modem. The receive chain (spectra, baseline, Costas sync search,
// downsample, fine sync, symbol spectra, belief-propagation LDPC, signal
// subtraction, 3 passes) is the same WSJT-X FT8 decoder (K1JT et al.) that this
// module's sibling JS8 modem was ported from (via JS8Call, GPL-3.0); the FT8
// specifics - Costas 3140652 in all three sync blocks, Gray-coded tones,
// LDPC(174,91) with CRC-14 (poly 0x2757 over 77+5 bits), GFSK transmit with
// BT 2.0 - come from ft8_lib (Karlis Goba, MIT) and the WSJT-X FT8 protocol.
// SNR uses WSJT-X ft8b's formula (2500 Hz reference bandwidth, floor -24 dB).
//
// 8-FSK, 79 symbols (S7 D29 S7 D29 S7), 6.25 Hz tones, 160 ms symbols, 15 s
// slots with the signal starting 0.5 s in. Receive audio is 12 kHz.

const path = require('path');
const { fft } = require('./fft');
const LD = require(path.join(__dirname, 'ft8-ldpc.json'));

const RATE = 12000;
const N = 174, K = 91, M = N - K, ND = 58, NN = 79;
const ASYNCMIN = 1.5, NFSRCH = 5, NMAXCAND = 300, NFILT = 1400, NROWS = 8, NFOS = 2, NSSY = 4, NP = 3200, NP2G = 2812;
const TAU = 2 * Math.PI;

const COSTAS = { FT8: [[3, 1, 4, 0, 6, 5, 2], [3, 1, 4, 0, 6, 5, 2], [3, 1, 4, 0, 6, 5, 2]] };
const GRAY = [0, 1, 3, 2, 5, 6, 4, 7]; // 3 code bits -> tone
const SNR_CAL = 5.4; // dB, see ft8b()

// Mode definition (same parameter set as the WSJT-X FT8 decoder)
function modeDef(name, id, costas, nsps, txdur, startDelayMs, ndownsps, ndd, jz, astart, basesub, azf, snrThreshold) {
  const d = { name, id, costas: COSTAS[costas], NSPS: nsps, NTXDUR: txdur, startDelayMs, NDOWNSPS: ndownsps, NDD: ndd, JZ: jz, ASTART: astart, BASESUB: basesub, snrThreshold };
  d.AZ = (12000 / nsps) * azf;
  d.NMAX = txdur * RATE;
  d.NFFT1 = nsps * NFOS;
  d.NSTEP = nsps / NSSY;
  d.NHSYM = Math.floor(d.NMAX / d.NSTEP) - 3;
  d.NDOWN = nsps / ndownsps;
  d.NQSYMBOL = ndownsps / 4;
  d.NDFFT1 = nsps * ndd;
  d.NDFFT2 = d.NDFFT1 / d.NDOWN;
  d.NP2 = NN * ndownsps;
  d.TSTEP = d.NSTEP / 12000;
  d.JSTRT = Math.trunc(astart / d.TSTEP);
  d.DF = 12000 / d.NFFT1;
  d.toneSpacing = 12000 / nsps;
  d.bandwidth = 8 * 12000 / nsps;
  d.framesForSymbols = NN * nsps;
  d.framesNeeded = Math.floor(d.framesForSymbols + (0.5 + startDelayMs / 1000) * RATE);
  d.txDuration = d.framesForSymbols / RATE + startDelayMs / 1000;
  return d;
}
const FT8 = modeDef('FT8', 0, 'FT8', 1920, 15, 500, 32, 100, 62, 0.5, 40, 0.64, -24);

// std::round (half away from zero)
const rnd = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));

// ---------------------------------------------------------------- CRC-14, LDPC encode
// CRC-14 (ft8_lib crc.c, poly 0x2757): the 77 payload bits zero-extended to 82.
function crc14(bits82) {
  let rem = 0;
  for (let i = 0; i < bits82.length; i++) {
    const top = ((rem >> 13) & 1) ^ bits82[i];
    rem = (rem << 1) & 0x3fff;
    if (top) rem ^= 0x2757;
  }
  return rem;
}
const GEN = LD.generator.map((hex) => { // 83 rows x 91 columns of 0/1
  const row = new Uint8Array(K);
  for (let c = 0; c < K; c++) row[c] = (parseInt(hex[c >> 2], 16) >> (3 - (c & 3))) & 1;
  return row;
});
function payloadBits(payload) { // 10 bytes -> 77 bits
  const b = new Uint8Array(77);
  for (let i = 0; i < 77; i++) b[i] = (payload[i >> 3] >> (7 - (i & 7))) & 1;
  return b;
}
function withCrc(bits77) { // -> 91 bits
  const a = new Uint8Array(K);
  a.set(bits77);
  const ext = new Uint8Array(82); ext.set(bits77);
  const crc = crc14(ext);
  for (let i = 0; i < 14; i++) a[77 + i] = (crc >> (13 - i)) & 1;
  return a;
}
function checkCrc(bits91) {
  const ext = new Uint8Array(82); ext.set(bits91.subarray(0, 77));
  const crc = crc14(ext);
  for (let i = 0; i < 14; i++) if (bits91[77 + i] !== ((crc >> (13 - i)) & 1)) return false;
  return true;
}
// 10-byte payload (77 bits) -> 79 tones
function encode(payload) {
  const a91 = withCrc(payloadBits(payload));
  const cw = new Uint8Array(N);
  cw.set(a91);
  for (let r = 0; r < M; r++) { let p = 0; const g = GEN[r]; for (let c = 0; c < K; c++) if (g[c] && a91[c]) p ^= 1; cw[K + r] = p; }
  const tones = new Array(NN).fill(0);
  const C = COSTAS.FT8[0];
  for (let k = 0; k < 7; k++) { tones[k] = C[k]; tones[36 + k] = C[k]; tones[72 + k] = C[k]; }
  for (let j = 0; j < ND; j++) {
    const col = j < 29 ? 7 + j : 43 + (j - 29);
    tones[col] = GRAY[(cw[3 * j] << 2) | (cw[3 * j + 1] << 1) | cw[3 * j + 2]];
  }
  return tones;
}
function bitsToPayload(bits91) {
  const p = new Uint8Array(10);
  for (let i = 0; i < 77; i++) if (bits91[i]) p[i >> 3] |= 0x80 >> (i & 7);
  return p;
}

// ---------------------------------------------------------------- belief propagation LDPC(174,91)
const Mn = LD.Mn, Nm = LD.Nm;
function bpdecode174(llr, decoded, cw) {
  const tov = Array.from({ length: N }, () => new Float64Array(3));
  const toc = Array.from({ length: M }, () => new Float64Array(7));
  const tanhtoc = Array.from({ length: M }, () => new Float64Array(7));
  const zn = new Float64Array(N);
  let ncnt = 0, nclast = 0;
  for (let i = 0; i < M; i++) for (let j = 0; j < Nm[i].length; j++) toc[i][j] = llr[Nm[i][j]];
  for (let iter = 0; iter <= 30; iter++) {
    for (let i = 0; i < N; i++) zn[i] = llr[i] + tov[i][0] + tov[i][1] + tov[i][2];
    for (let i = 0; i < N; i++) cw[i] = zn[i] > 0 ? 1 : 0;
    let ncheck = 0;
    for (let i = 0; i < M; i++) {
      let s = 0;
      for (const b of Nm[i]) s += cw[b];
      if (s % 2) ncheck++;
    }
    if (ncheck === 0) {
      for (let i = 0; i < K; i++) decoded[i] = cw[i]; // FT8: message bits first, then parity
      let nerr = 0;
      for (let i = 0; i < N; i++) if ((2 * cw[i] - 1) * llr[i] < 0) nerr++;
      return nerr;
    }
    if (iter > 0) {
      const nd = ncheck - nclast;
      ncnt = nd < 0 ? 0 : ncnt + 1;
      if (ncnt >= 5 && iter >= 10 && ncheck > 15) return -1;
    }
    nclast = ncheck;
    for (let i = 0; i < M; i++) {
      const row = Nm[i];
      for (let j = 0; j < row.length; j++) {
        const ibj = row[j];
        let v = zn[ibj];
        for (let k = 0; k < 3; k++) if (Mn[ibj][k] === i) v -= tov[ibj][k];
        toc[i][j] = v;
      }
    }
    for (let i = 0; i < M; i++) for (let j = 0; j < 7; j++) tanhtoc[i][j] = Math.tanh(-toc[i][j] / 2);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < 3; j++) {
        const ichk = Mn[i][j];
        if (ichk >= 0) {
          let Tmn = 1;
          const row = Nm[ichk];
          for (let k = 0; k < row.length; k++) if (row[k] !== i) Tmn *= tanhtoc[ichk][k];
          tov[i][j] = 2 * Math.atanh(-Tmn);
        }
      }
    }
  }
  return -1;
}

// ---------------------------------------------------------------- baseline (polynomial fit)
const BASELINE_DEGREE = 5, BASELINE_SAMPLE = 10, BASELINE_MIN = 500, BASELINE_MAX = 2500;
const BASELINE_NODES = Array.from({ length: BASELINE_DEGREE + 1 }, (_, i) => 0.5 * (1 - Math.cos(Math.PI / (2 * (BASELINE_DEGREE + 1)) * (2 * i + 1))));
function solve(A, b) { // Gaussian elimination with partial pivoting
  const n = b.length;
  const a = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    for (let r = c + 1; r < n; r++) {
      const f = a[r][c] / a[c][c];
      for (let k = c; k <= n; k++) a[r][k] -= f * a[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = a[r][n];
    for (let k = r + 1; k < n; k++) s -= a[r][k] * x[k];
    x[r] = s / a[r][r];
  }
  return x;
}

// ---------------------------------------------------------------- per-mode decoder
class DecodeMode {
  constructor(mode) {
    const md = this.md = mode;
    this.costas = md.costas;
    // Nuttall window
    const a0 = 0.3635819, a1 = -0.4891775, a2 = 0.1365995, a3 = -0.0106411;
    this.nuttal = new Float64Array(md.NFFT1);
    let sum = 0;
    for (let i = 0; i < md.NFFT1; i++) {
      const v = a0 + a1 * Math.cos(2 * Math.PI * i / md.NFFT1) + a2 * Math.cos(4 * Math.PI * i / md.NFFT1) + a3 * Math.cos(6 * Math.PI * i / md.NFFT1);
      this.nuttal[i] = v; sum += v;
    }
    for (let i = 0; i < md.NFFT1; i++) this.nuttal[i] = this.nuttal[i] / sum * md.NFFT1 / 300;
    // Costas reference waveforms csyncs[block][sym] = complex[NDOWNSPS]
    this.csyncs = [0, 1, 2].map((b) => [0, 1, 2, 3, 4, 5, 6].map((i) => {
      const a = new Float64Array(2 * md.NDOWNSPS);
      const dphi = TAU * this.costas[b][i] / md.NDOWNSPS;
      let phi = 0;
      for (let j = 0; j < md.NDOWNSPS; j++) { a[2 * j] = Math.cos(phi); a[2 * j + 1] = Math.sin(phi); phi = (phi + dphi) % TAU; }
      return a;
    }));
    // Tapers
    this.taper = [new Float64Array(md.NDD + 1), new Float64Array(md.NDD + 1)];
    for (let i = 0; i <= md.NDD; i++) {
      const v = 0.5 * (1 + Math.cos(i * Math.PI / md.NDD));
      this.taper[1][i] = v; this.taper[0][md.NDD - i] = v;
    }
    // Subtraction low-pass filter, in the frequency domain
    const f = new Float64Array(2 * md.NMAX);
    let fs = 0;
    const w = new Float64Array(NFILT + 1);
    for (let j = -NFILT / 2; j <= NFILT / 2; j++) { const v = Math.pow(Math.cos(Math.PI * j / NFILT), 2); w[j + NFILT / 2] = v; fs += v; }
    for (let i = 0; i <= NFILT; i++) w[i] /= fs;
    // std::rotate(begin, begin + NFILT/2, begin + NFILT + 1)
    const rot = [...w.slice(NFILT / 2), ...w.slice(0, NFILT / 2)];
    for (let i = 0; i <= NFILT; i++) f[2 * i] = rot[i];
    this.filter = fft(f, new Float64Array(2 * md.NMAX), md.NMAX, false);
    for (let i = 0; i < 2 * md.NMAX; i++) this.filter[i] /= md.NMAX;
    // Working storage
    this.dd = new Float64Array(md.NMAX);
    this.s = Array.from({ length: md.NSPS }, () => new Float64Array(md.NHSYM));
    this.savg = new Float64Array(md.NSPS);
    this.ds = null; // baseband spectrum (complex, NDFFT1 points)
    this.cd0 = new Float64Array(2 * NP);
  }

  baseline(ia, ib) {
    const md = this.md, savg = this.savg;
    const bmin = rnd(BASELINE_MIN / md.DF), bmax = rnd(BASELINE_MAX / md.DF);
    const size = bmax - bmin + 1;
    const arm = Math.floor(size / (2 * BASELINE_NODES.length));
    for (let i = bmin; i < bmin + size; i++) savg[i] = 10 * Math.log10(savg[i]);
    const px = [], py = [];
    for (let i = 0; i < BASELINE_NODES.length; i++) {
      const node = size * BASELINE_NODES[i];
      const base = rnd(node);
      const lo = Math.min(Math.max(base - arm, 0), size), hi = Math.min(Math.max(base + arm, 0), size);
      const span = Array.from(savg.subarray(bmin + lo, bmin + hi)).sort((a, b) => a - b);
      const n = Math.floor(span.length * BASELINE_SAMPLE / 100);
      px.push(node); py.push(span[n]);
    }
    const V = px.map((x) => { const r = [1]; for (let k = 1; k < px.length; k++) r.push(r[k - 1] * x); return r; });
    const c = solve(V, py);
    savg.fill(0);
    const last = size - 1;
    for (let i = ia; i <= ib; i++) {
      const x = (i - ia) * last / (ib - ia);
      let v = 0, e = 1;
      for (let k = 0; k < c.length; k++) { v += c[k] * e; e *= x; }
      savg[i] = v + 0.65;
    }
  }

  sync8(nfa, nfb) {
    const md = this.md, dd = this.dd, s = this.s, savg = this.savg, nut = this.nuttal;
    savg.fill(0);
    const buf = new Float64Array(2 * md.NFFT1), out = new Float64Array(2 * md.NFFT1);
    for (let j = 0; j < md.NHSYM; j++) {
      const ia = j * md.NSTEP, ib = ia + md.NFFT1;
      if (ib > md.NMAX) break;
      for (let i = 0; i < md.NFFT1; i++) { buf[2 * i] = dd[ia + i] * nut[i]; buf[2 * i + 1] = 0; }
      fft(buf, out, md.NFFT1, false);
      for (let i = 0; i < md.NSPS; i++) {
        const p = out[2 * i] * out[2 * i] + out[2 * i + 1] * out[2 * i + 1];
        s[i][j] = p; savg[i] += p;
      }
    }
    const nwin = nfb - nfa;
    if (nfa < 100) { nfa = 100; if (nwin < 100) nfb = nfa + nwin; }
    if (nfb > 4910) { nfb = 4910; if (nwin < 100) nfa = nfb - nwin; }
    const ia = Math.max(0, rnd(nfa / md.DF)), ib = rnd(nfb / md.DF);
    this.baseline(ia, ib);

    const C = this.costas;
    const list = [];
    for (let i = ia; i <= ib; i++) {
      let maxv = -Infinity, maxj = -md.JZ;
      for (let j = -md.JZ; j <= md.JZ; j++) {
        const t0 = [0, 0, 0], t1 = [0, 0, 0];
        for (let p = 0; p < 3; p++) {
          for (let n = 0; n < 7; n++) {
            const off = j + md.JSTRT + NSSY * n + p * 36 * NSSY;
            if (off >= 0 && off < md.NHSYM) {
              t0[p] += s[i + NFOS * C[p][n]][off];
              for (let fq = 0; fq < 7; fq++) t1[p] += s[i + NFOS * fq][off];
            }
          }
        }
        const cs = (a, b) => { let tx = 0, tt = 0; for (let k = a; k <= b; k++) { tx += t0[k]; tt += t1[k]; } return tx / ((tt - tx) / 6); };
        const v = Math.max(cs(0, 2), cs(0, 1), cs(1, 2));
        if (v > maxv) { maxv = v; maxj = j; }
      }
      list.push({ freq: md.DF * i, step: md.TSTEP * (maxj + 0.5), sync: maxv });
    }
    if (!list.length) return [];
    // normalize to the 40th percentile sync value
    const ranked = list.map((e) => e.sync).sort((a, b) => a - b);
    const norm = ranked[Math.floor(list.length * 4 / 10)];
    for (const e of list) e.sync /= norm;
    // extract candidates, strongest first, removing near-duplicates in frequency
    const order = list.map((e, i) => i).sort((a, b) => {
      const sa = list[a].sync, sb = list[b].sync;
      const na = Number.isNaN(sa), nb = Number.isNaN(sb);
      if (na || nb) return na === nb ? a - b : na ? 1 : -1;
      return sb - sa || a - b;
    });
    const removed = new Uint8Array(list.length);
    const cands = [];
    for (const idx of order) {
      if (cands.length >= NMAXCAND) break;
      if (removed[idx]) continue;
      const e = list[idx];
      if (e.sync < ASYNCMIN || Number.isNaN(e.sync)) break;
      cands.push({ freq: e.freq, step: e.step, sync: e.sync });
      for (let k = 0; k < list.length; k++) if (!removed[k] && list[k].freq >= e.freq - md.AZ && list[k].freq <= e.freq + md.AZ) removed[k] = 1;
    }
    return cands;
  }

  computeBasebandFFT() {
    const md = this.md;
    const buf = new Float64Array(2 * md.NDFFT1);
    for (let i = 0; i < md.NMAX; i++) buf[2 * i] = this.dd[i];
    this.ds = fft(buf, new Float64Array(2 * md.NDFFT1), md.NDFFT1, false);
  }

  downsample(f0) {
    const md = this.md, ds = this.ds, cd0 = this.cd0;
    const DF = 12000 / md.NDFFT1, BAUD = 12000 / md.NSPS;
    const ft = f0 + 8.5 * BAUD, fb = f0 - 1.5 * BAUD;
    const i0 = rnd(f0 / DF);
    const it = Math.min(rnd(ft / DF), md.NDFFT1 / 2);
    const ib = Math.max(0, rnd(fb / DF));
    const NDDS = md.NDD + 1, RANGE = it - ib + 1;
    const tmp = new Float64Array(2 * md.NDFFT2);
    for (let i = 0; i < RANGE && i < md.NDFFT2; i++) { tmp[2 * i] = ds[2 * (ib + i)]; tmp[2 * i + 1] = ds[2 * (ib + i) + 1]; }
    for (let i = 0; i < NDDS; i++) { tmp[2 * i] *= this.taper[0][i]; tmp[2 * i + 1] *= this.taper[0][i]; }
    for (let i = 0; i < NDDS; i++) { const k = RANGE - NDDS + i; tmp[2 * k] *= this.taper[1][i]; tmp[2 * k + 1] *= this.taper[1][i]; }
    // rotate left by (i0 - ib) over NDFFT2 points
    const sh = ((i0 - ib) % md.NDFFT2 + md.NDFFT2) % md.NDFFT2;
    const rot = new Float64Array(2 * md.NDFFT2);
    for (let i = 0; i < md.NDFFT2; i++) { const s2 = (i + sh) % md.NDFFT2; rot[2 * i] = tmp[2 * s2]; rot[2 * i + 1] = tmp[2 * s2 + 1]; }
    const out = fft(rot, new Float64Array(2 * md.NDFFT2), md.NDFFT2, true);
    const factor = 1 / Math.sqrt(md.NDFFT1 * md.NDFFT2);
    cd0.fill(0);
    for (let i = 0; i < 2 * md.NDFFT2; i++) cd0[i] = out[i] * factor;
  }

  sync8d(i0, delf) {
    const md = this.md, cd0 = this.cd0, nd = md.NDOWNSPS;
    const fa = new Float64Array(2 * nd);
    if (delf !== 0) {
      const dphi = TAU / (12000 / md.NDOWN) * delf;
      let phi = 0;
      for (let i = 0; i < nd; i++) {
        fa[2 * i] = Math.cos(phi); fa[2 * i + 1] = Math.sin(phi);
        phi = (phi + dphi) % TAU; if (phi < 0) phi += TAU;
      }
    } else for (let i = 0; i < nd; i++) fa[2 * i] = 1;
    let sync = 0;
    for (let b = 0; b < 3; b++) {
      for (let j = 0; j < 7; j++) {
        const off = 36 * b * nd + i0 + j * nd;
        if (off >= 0 && off + nd <= md.NP2) {
          const cs = this.csyncs[b][j];
          let zr = 0, zi = 0;
          for (let k = 0; k < nd; k++) {
            // ref = fa * cs ; z += cd * conj(ref)
            const rr = fa[2 * k] * cs[2 * k] - fa[2 * k + 1] * cs[2 * k + 1];
            const ri = fa[2 * k] * cs[2 * k + 1] + fa[2 * k + 1] * cs[2 * k];
            const cr = cd0[2 * (off + k)], ci = cd0[2 * (off + k) + 1];
            zr += cr * rr + ci * ri;
            zi += ci * rr - cr * ri;
          }
          sync += zr * zr + zi * zi;
        }
      }
    }
    return sync;
  }

  subtract(tones, f0, dt) {
    const md = this.md, dd = this.dd;
    const len = NN * md.NSPS;
    const cref = new Float64Array(2 * len);
    const bfpi = TAU * f0 / 12000;
    let phi = 0, p = 0;
    for (let i = 0; i < NN; i++) {
      const dphi = bfpi + TAU * tones[i] / md.NSPS;
      for (let is = 0; is < md.NSPS; is++) { cref[p++] = Math.cos(phi); cref[p++] = Math.sin(phi); phi = (phi + dphi) % TAU; }
    }
    const nstart = Math.trunc(dt * 12000);
    const cs0 = nstart < 0 ? -nstart : 0, ds0 = nstart > 0 ? nstart : 0;
    const size = Math.min(len - cs0, md.NMAX - ds0);
    if (size <= 0) return;
    const cf = new Float64Array(2 * md.NMAX);
    for (let i = 0; i < size; i++) {
      const v = dd[ds0 + i], rr = cref[2 * (cs0 + i)], ri = cref[2 * (cs0 + i) + 1];
      cf[2 * i] = v * rr; cf[2 * i + 1] = -v * ri;
    }
    const F = fft(cf, new Float64Array(2 * md.NMAX), md.NMAX, false);
    const flt = this.filter;
    for (let i = 0; i < md.NMAX; i++) {
      const ar = F[2 * i], ai = F[2 * i + 1], br = flt[2 * i], bi = flt[2 * i + 1];
      F[2 * i] = ar * br - ai * bi; F[2 * i + 1] = ar * bi + ai * br;
    }
    const T = fft(F, new Float64Array(2 * md.NMAX), md.NMAX, true);
    for (let i = 0; i < size; i++) {
      const ar = T[2 * i], ai = T[2 * i + 1], br = cref[2 * (cs0 + i)], bi = cref[2 * (cs0 + i) + 1];
      dd[ds0 + i] -= 2 * (ar * br - ai * bi);
    }
  }

  ft8b(cand, subtract) {
    const md = this.md, cd0 = this.cd0, nd = md.NDOWNSPS;
    let f1 = cand.freq, xdt = cand.step;
    const FR = 12000 / md.NFFT1, FS2 = 12000 / md.NDOWN, DT2 = 1 / FS2;
    const index = rnd(f1 / FR);
    const xbase = Math.pow(10, 0.1 * (this.savg[index] - md.BASESUB));
    this.downsample(f1);
    let i0 = rnd((xdt + md.ASTART) * FS2);
    let smax = 0, ibest = 0;
    for (let idt = i0 - md.NQSYMBOL; idt <= i0 + md.NQSYMBOL; idt++) {
      const sy = this.sync8d(idt, 0);
      if (sy > smax) { smax = sy; ibest = idt; }
    }
    const xdt2 = ibest * DT2;
    i0 = rnd(xdt2 * FS2);
    smax = 0;
    let delfbest = 0;
    for (let ifr = -NFSRCH; ifr <= NFSRCH; ifr++) {
      const delf = ifr * 0.5;
      const sy = this.sync8d(i0, delf);
      if (sy > smax) { smax = sy; delfbest = delf; }
    }
    { // frequency tweak
      const dphi = -delfbest * (TAU / FS2);
      const wr0 = Math.cos(dphi), wi0 = Math.sin(dphi);
      let wr = 1, wi = 0;
      for (let i = 0; i < NP2G; i++) {
        const nr = wr * wr0 - wi * wi0, ni = wr * wi0 + wi * wr0; wr = nr; wi = ni;
        const cr = cd0[2 * i], ci = cd0[2 * i + 1];
        cd0[2 * i] = cr * wr - ci * wi; cd0[2 * i + 1] = cr * wi + ci * wr;
      }
    }
    xdt = xdt2;
    f1 += delfbest;
    const sync = this.sync8d(i0, 0);
    // symbol spectra s2[8][79]
    const s2 = Array.from({ length: NROWS }, () => new Float64Array(NN));
    const cs = new Float64Array(2 * nd), co = new Float64Array(2 * nd);
    for (let k = 0; k < NN; k++) {
      const i1 = ibest + k * nd;
      cs.fill(0);
      if (i1 >= 0 && i1 + nd <= NP2G) for (let i = 0; i < 2 * nd; i++) cs[i] = cd0[2 * i1 + i];
      fft(cs, co, nd, false);
      for (let i = 0; i < NROWS; i++) s2[i][k] = Math.hypot(co[2 * i], co[2 * i + 1]) / 1000;
    }
    let nsync = 0;
    for (let c = 0; c < 3; c++) {
      for (let col = 0; col < 7; col++) {
        const ix = c * 36 + col;
        let mr = 0;
        for (let r = 1; r < NROWS; r++) if (s2[r][ix] > s2[mr][ix]) mr = r;
        if (this.costas[c][col] === mr) nsync++;
      }
    }
    if (nsync <= 6) return null;
    const llr0 = new Float64Array(3 * ND), llr1 = new Float64Array(3 * ND);
    const ps = new Float64Array(NROWS);
    const mx = (a, b, c, d) => Math.max(ps[a], ps[b], ps[c], ps[d]);
    for (let j = 0; j < ND; j++) {
      const col = j < 29 ? 7 + j : 43 + (j - 29);
      for (let i = 0; i < NROWS; i++) ps[i] = s2[GRAY[i]][col]; // ps[bit value] = power of its tone
      llr0[3 * j] = mx(4, 5, 6, 7) - mx(0, 1, 2, 3);
      llr0[3 * j + 1] = mx(2, 3, 6, 7) - mx(0, 1, 4, 5);
      llr0[3 * j + 2] = mx(1, 3, 5, 7) - mx(0, 2, 4, 6);
      for (let i = 0; i < NROWS; i++) ps[i] = Math.log(ps[i] + 1e-32);
      llr1[3 * j] = mx(4, 5, 6, 7) - mx(0, 1, 2, 3);
      llr1[3 * j + 1] = mx(2, 3, 6, 7) - mx(0, 1, 4, 5);
      llr1[3 * j + 2] = mx(1, 3, 5, 7) - mx(0, 2, 4, 6);
    }
    const normalize = (llr) => {
      let s = 0, s2s = 0;
      for (const v of llr) { s += v; s2s += v * v; }
      const av = s / llr.length, av2 = s2s / llr.length, vr = av2 - av * av;
      const sig = Math.sqrt(vr > 0 ? vr : av2);
      for (let i = 0; i < llr.length; i++) llr[i] = (llr[i] / sig) * 2.83;
    };
    normalize(llr0); normalize(llr1);
    const decoded = new Uint8Array(K), cw = new Uint8Array(N);
    let nharderrors = -1;
    for (let ipass = 1; ipass <= 4; ipass++) {
      const llr = ipass === 2 ? llr1 : llr0;
      if (ipass === 3) llr0.fill(0, 0, 24); else if (ipass === 4) llr0.fill(0, 24, 48);
      nharderrors = bpdecode174(llr, decoded, cw);
      let allZero = true;
      for (let i = 0; i < N; i++) if (cw[i]) { allZero = false; break; }
      if (allZero) continue;
      if (nharderrors >= 0 && nharderrors < 60 && !(sync < 2 && nharderrors > 35) && !(ipass > 2 && nharderrors > 39) && !(ipass === 4 && nharderrors > 30)) {
        if (checkCrc(decoded)) {
          const payload = bitsToPayload(decoded);
          if (payload.every((b) => b === 0)) continue; // all-zero message is not a real decode
          const tones = encode(payload);
          if (subtract) this.subtract(tones, f1, xdt2);
          let xsig = 0;
          for (let i = 0; i < NN; i++) xsig += s2[tones[i]][i] * s2[tones[i]][i];
          // WSJT-X ft8b: arg = xsig/xbase/3e6 - 1 (s2 here is /1000, so 3e6 -> 3)
          // + SNR_CAL: this port's noise baseline (JS8Call's polynomial fit)
          // sits ~5.4 dB off WSJT-X's - measured on 140 real FT8 decodes
          // against the SNRs WSJT-X reported for the same recordings, steady
          // across -24..+19 dB. Floor -24 dB like WSJT-X.
          const arg = xsig / xbase / 3 - 1;
          const xsnr = Math.max(-24, (arg > 0.1 ? 10 * Math.log10(arg) - 27 : -30) + SNR_CAL);
          return { payload, f1, xdt, snr: xsnr, nharderrors, sync, tones };
        }
      } else nharderrors = -1;
    }
    return null;
  }

  // samples: Float32/64 array of 12 kHz audio starting at the cycle start (int16 scale)
  decode(samples, opts = {}) {
    const md = this.md;
    const nfa = opts.nfa != null ? opts.nfa : 0, nfb = opts.nfb != null ? opts.nfb : 5000, nfqso = opts.nfqso != null ? opts.nfqso : 1500;
    this.dd.fill(0);
    const n = Math.min(samples.length, md.NMAX);
    for (let i = 0; i < n; i++) this.dd[i] = samples[i];
    const decodes = new Map();
    const out = [];
    for (let ipass = 1; ipass <= 3; ipass++) {
      const cands = this.sync8(nfa, nfb);
      if (!cands.length) break;
      cands.sort((a, b) => {
        const ad = Math.abs(a.freq - nfqso), bd = Math.abs(b.freq - nfqso);
        if (ad < 10 && bd >= 10) return -1;
        if (bd < 10 && ad >= 10) return 1;
        return ad - bd || a.freq - b.freq;
      });
      this.computeBasebandFFT();
      const subtract = ipass < 3;
      let improved = false;
      for (const c of cands) {
        const d = this.ft8b(c, subtract);
        if (!d) continue;
        const snr = rnd(d.snr);
        const key = Buffer.from(d.payload).toString('hex');
        const prev = decodes.get(key);
        if (prev === undefined || prev < snr) {
          improved = true;
          decodes.set(key, snr);
          out.push({ snr, dt: d.xdt - md.ASTART, freq: d.f1, payload: key, quality: 1 - d.nharderrors / 60 });
        }
      }
      if (!improved) break;
    }
    return out;
  }
}

// ---------------------------------------------------------------- transmit audio (GFSK, BT 2.0)
// ft8_lib gen_ft8.c synth_gfsk: Gaussian-smoothed frequency pulses keep the
// signal inside its 50 Hz; the first and last samples get a short cosine ramp.
function erf(x) { // Abramowitz & Stegun 7.1.26 (|error| < 1.5e-7)
  const sg = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return sg * y;
}
function modulate(tones, freq, mode = FT8, rate = 48000, amplitude = 0.9) {
  const nsps = Math.round(rate * mode.NSPS / 12000); // samples per symbol
  const nsym = tones.length, nwave = nsym * nsps;
  const K_GFSK = 5.336446, BT = 2.0;
  const pulse = new Float64Array(3 * nsps);
  for (let i = 0; i < 3 * nsps; i++) {
    const t = i / nsps - 1.5;
    pulse[i] = (erf(K_GFSK * BT * (t + 0.5)) - erf(K_GFSK * BT * (t - 0.5))) / 2;
  }
  const dphiPeak = TAU / nsps;
  const dphi = new Float64Array(nwave + 2 * nsps).fill(TAU * freq / rate);
  for (let i = 0; i < nsym; i++) { const ib = i * nsps; for (let j = 0; j < 3 * nsps; j++) dphi[j + ib] += dphiPeak * tones[i] * pulse[j]; }
  for (let j = 0; j < 2 * nsps; j++) {
    dphi[j] += dphiPeak * pulse[j + nsps] * tones[0];
    dphi[j + nsym * nsps] += dphiPeak * pulse[j] * tones[nsym - 1];
  }
  const pcm = new Int16Array(nwave);
  const amp = 32767 * amplitude, nramp = Math.floor(nsps / 8);
  let phi = 0;
  for (let k = 0; k < nwave; k++) {
    let v = Math.sin(phi);
    if (k < nramp) v *= (1 - Math.cos(TAU * k / (2 * nramp))) / 2;
    else if (k >= nwave - nramp) v *= (1 - Math.cos(TAU * (nwave - 1 - k) / (2 * nramp))) / 2;
    pcm[k] = Math.round(amp * v);
    phi = (phi + dphi[k + nsps]) % TAU;
  }
  return pcm;
}

module.exports = { RATE, FT8, MODES: { ft8: FT8 }, DecodeMode, encode, modulate, checkCrc, withCrc, payloadBits };
