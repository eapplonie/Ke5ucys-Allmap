'use strict';
// Mixed-radix complex FFT for any length (radix 4, 2, 3, 5 butterflies plus a
// generic butterfly for other primes) - the KISS FFT algorithm in plain JS.
// JS8's FFT sizes are not powers of two (e.g. 180000, 192000, 360960 = ...*47).
//
// Data is interleaved Float64Array [re0, im0, re1, im1, ...].
// forward: X[k] = sum x[n] e^(-2 pi i k n / N); inverse uses e^(+...). Neither is
// normalized (same as FFTW's FFTW_FORWARD / FFTW_BACKWARD).

const plans = new Map();

function factor(n) {
  const f = [];
  let p = 4;
  const fl = Math.floor(Math.sqrt(n));
  do {
    while (n % p) {
      if (p === 4) p = 2; else if (p === 2) p = 3; else p += 2;
      if (p > fl) p = n;
    }
    n /= p;
    f.push(p, n);
  } while (n > 1);
  return f;
}

function plan(n, inverse) {
  const key = n * 2 + (inverse ? 1 : 0);
  let st = plans.get(key);
  if (st) return st;
  const tw = new Float64Array(2 * n);
  const sign = inverse ? 1 : -1;
  for (let i = 0; i < n; i++) {
    const ph = sign * 2 * Math.PI * i / n;
    tw[2 * i] = Math.cos(ph); tw[2 * i + 1] = Math.sin(ph);
  }
  let maxp = 0;
  const factors = factor(n);
  for (let i = 0; i < factors.length; i += 2) maxp = Math.max(maxp, factors[i]);
  st = { n, inverse, tw, factors, scratch: new Float64Array(2 * maxp) };
  plans.set(key, st);
  return st;
}

function bfly2(F, o, fstride, st, m) {
  const tw = st.tw;
  for (let k = 0; k < m; k++) {
    const a = 2 * (o + k), b = 2 * (o + k + m), t = 2 * k * fstride;
    const tr = F[b] * tw[t] - F[b + 1] * tw[t + 1];
    const ti = F[b] * tw[t + 1] + F[b + 1] * tw[t];
    F[b] = F[a] - tr; F[b + 1] = F[a + 1] - ti;
    F[a] += tr; F[a + 1] += ti;
  }
}

function bfly4(F, o, fstride, st, m) {
  const tw = st.tw, inv = st.inverse;
  for (let k = 0; k < m; k++) {
    const i0 = 2 * (o + k), i1 = 2 * (o + k + m), i2 = 2 * (o + k + 2 * m), i3 = 2 * (o + k + 3 * m);
    const t1 = 2 * k * fstride, t2 = 4 * k * fstride, t3 = 6 * k * fstride;
    const s0r = F[i1] * tw[t1] - F[i1 + 1] * tw[t1 + 1], s0i = F[i1] * tw[t1 + 1] + F[i1 + 1] * tw[t1];
    const s1r = F[i2] * tw[t2] - F[i2 + 1] * tw[t2 + 1], s1i = F[i2] * tw[t2 + 1] + F[i2 + 1] * tw[t2];
    const s2r = F[i3] * tw[t3] - F[i3 + 1] * tw[t3 + 1], s2i = F[i3] * tw[t3 + 1] + F[i3 + 1] * tw[t3];
    const s5r = F[i0] - s1r, s5i = F[i0 + 1] - s1i;
    const f0r = F[i0] + s1r, f0i = F[i0 + 1] + s1i;
    const s3r = s0r + s2r, s3i = s0i + s2i;
    const s4r = s0r - s2r, s4i = s0i - s2i;
    F[i2] = f0r - s3r; F[i2 + 1] = f0i - s3i;
    F[i0] = f0r + s3r; F[i0 + 1] = f0i + s3i;
    if (inv) {
      F[i1] = s5r - s4i; F[i1 + 1] = s5i + s4r;
      F[i3] = s5r + s4i; F[i3 + 1] = s5i - s4r;
    } else {
      F[i1] = s5r + s4i; F[i1 + 1] = s5i - s4r;
      F[i3] = s5r - s4i; F[i3 + 1] = s5i + s4r;
    }
  }
}

function bfly3(F, o, fstride, st, m) {
  const tw = st.tw;
  const epi3i = tw[2 * fstride * m + 1];
  for (let k = 0; k < m; k++) {
    const i0 = 2 * (o + k), i1 = 2 * (o + k + m), i2 = 2 * (o + k + 2 * m);
    const t1 = 2 * k * fstride, t2 = 4 * k * fstride;
    const s1r = F[i1] * tw[t1] - F[i1 + 1] * tw[t1 + 1], s1i = F[i1] * tw[t1 + 1] + F[i1 + 1] * tw[t1];
    const s2r = F[i2] * tw[t2] - F[i2 + 1] * tw[t2 + 1], s2i = F[i2] * tw[t2 + 1] + F[i2 + 1] * tw[t2];
    const s3r = s1r + s2r, s3i = s1i + s2i;
    let s0r = s1r - s2r, s0i = s1i - s2i;
    const mr = F[i0] - s3r * 0.5, mi = F[i0 + 1] - s3i * 0.5;
    s0r *= epi3i; s0i *= epi3i;
    F[i0] += s3r; F[i0 + 1] += s3i;
    F[i2] = mr + s0i; F[i2 + 1] = mi - s0r;
    F[i1] = mr - s0i; F[i1 + 1] = mi + s0r;
  }
}

function bfly5(F, o, fstride, st, m) {
  const tw = st.tw;
  const yar = tw[2 * fstride * m], yai = tw[2 * fstride * m + 1];
  const ybr = tw[4 * fstride * m], ybi = tw[4 * fstride * m + 1];
  for (let u = 0; u < m; u++) {
    const i0 = 2 * (o + u), i1 = 2 * (o + u + m), i2 = 2 * (o + u + 2 * m), i3 = 2 * (o + u + 3 * m), i4 = 2 * (o + u + 4 * m);
    const s0r = F[i0], s0i = F[i0 + 1];
    const a = 2 * u * fstride, b = 4 * u * fstride, c = 6 * u * fstride, d = 8 * u * fstride;
    const s1r = F[i1] * tw[a] - F[i1 + 1] * tw[a + 1], s1i = F[i1] * tw[a + 1] + F[i1 + 1] * tw[a];
    const s2r = F[i2] * tw[b] - F[i2 + 1] * tw[b + 1], s2i = F[i2] * tw[b + 1] + F[i2 + 1] * tw[b];
    const s3r = F[i3] * tw[c] - F[i3 + 1] * tw[c + 1], s3i = F[i3] * tw[c + 1] + F[i3 + 1] * tw[c];
    const s4r = F[i4] * tw[d] - F[i4 + 1] * tw[d + 1], s4i = F[i4] * tw[d + 1] + F[i4 + 1] * tw[d];
    const s7r = s1r + s4r, s7i = s1i + s4i, s10r = s1r - s4r, s10i = s1i - s4i;
    const s8r = s2r + s3r, s8i = s2i + s3i, s9r = s2r - s3r, s9i = s2i - s3i;
    F[i0] = s0r + s7r + s8r; F[i0 + 1] = s0i + s7i + s8i;
    const s5r = s0r + s7r * yar + s8r * ybr, s5i = s0i + s7i * yar + s8i * ybr;
    const s6r = s10i * yai + s9i * ybi, s6i = -(s10r * yai) - s9r * ybi;
    F[i1] = s5r - s6r; F[i1 + 1] = s5i - s6i;
    F[i4] = s5r + s6r; F[i4 + 1] = s5i + s6i;
    const s11r = s0r + s7r * ybr + s8r * yar, s11i = s0i + s7i * ybr + s8i * yar;
    const s12r = -(s10i * ybi) + s9i * yai, s12i = s10r * ybi - s9r * yai;
    F[i2] = s11r + s12r; F[i2 + 1] = s11i + s12i;
    F[i3] = s11r - s12r; F[i3 + 1] = s11i - s12i;
  }
}

function bflyGeneric(F, o, fstride, st, m, p) {
  const tw = st.tw, N = st.n, sc = st.scratch;
  for (let u = 0; u < m; u++) {
    let k = u;
    for (let q1 = 0; q1 < p; q1++) { sc[2 * q1] = F[2 * (o + k)]; sc[2 * q1 + 1] = F[2 * (o + k) + 1]; k += m; }
    k = u;
    for (let q1 = 0; q1 < p; q1++) {
      let twidx = 0;
      let r = sc[0], i = sc[1];
      for (let q = 1; q < p; q++) {
        twidx += fstride * k;
        if (twidx >= N) twidx -= N;
        const tr = tw[2 * twidx], ti = tw[2 * twidx + 1];
        r += sc[2 * q] * tr - sc[2 * q + 1] * ti;
        i += sc[2 * q] * ti + sc[2 * q + 1] * tr;
      }
      F[2 * (o + k)] = r; F[2 * (o + k) + 1] = i;
      k += m;
    }
  }
}

function work(out, o, inp, ii, fstride, st, fi) {
  const p = st.factors[fi], m = st.factors[fi + 1];
  const end = o + p * m;
  if (m === 1) {
    for (let x = o; x < end; x++) { out[2 * x] = inp[2 * ii]; out[2 * x + 1] = inp[2 * ii + 1]; ii += fstride; }
  } else {
    for (let x = o; x < end; x += m) { work(out, x, inp, ii, fstride * p, st, fi + 2); ii += fstride; }
  }
  switch (p) {
    case 2: bfly2(out, o, fstride, st, m); break;
    case 3: bfly3(out, o, fstride, st, m); break;
    case 4: bfly4(out, o, fstride, st, m); break;
    case 5: bfly5(out, o, fstride, st, m); break;
    default: bflyGeneric(out, o, fstride, st, m, p); break;
  }
}

// out-of-place transform of n complex points; returns out
function fft(inp, out, n, inverse) {
  const st = plan(n, !!inverse);
  if (inp === out) { const tmp = new Float64Array(2 * n); tmp.set(inp.subarray(0, 2 * n)); inp = tmp; }
  work(out, 0, inp, 0, 1, st, 0);
  return out;
}

module.exports = { fft, factor };
