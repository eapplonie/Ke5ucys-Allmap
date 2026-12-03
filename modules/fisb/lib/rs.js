// Reed-Solomon over GF(2^8) - encoder and error-correcting decoder for
// shortened codes, same conventions as Phil Karn's widely used decode_rs_char
// (first byte = highest-degree coefficient). UAT uplink blocks use
// gfpoly 0x187, fcr 120, prim 1, 20 parity bytes, 72 data bytes (dump978's
// init_rs_char(8, 0x187, 120, 1, 20, 163)).
'use strict';

function makeRs(gfpoly, fcr, prim, nroots, pad) {
  const NN = 255, A0 = NN;
  const alpha = new Uint8Array(256), index = new Uint16Array(256);
  let sr = 1;
  for (let i = 0; i < NN; i++) { index[sr] = i; alpha[i] = sr; sr <<= 1; if (sr & 256) sr ^= gfpoly; sr &= 255; }
  index[0] = A0; alpha[NN] = 0;
  const modnn = (x) => { while (x >= NN) { x -= NN; x = (x >> 8) + (x & NN); } return x; };
  // generator polynomial (index form)
  const gen = new Uint16Array(nroots + 1);
  gen[0] = 1;
  for (let i = 0, root = fcr * prim; i < nroots; i++, root += prim) {
    gen[i + 1] = 1;
    for (let j = i; j > 0; j--) gen[j] = gen[j] !== 0 ? gen[j - 1] ^ alpha[modnn(index[gen[j]] + root)] : gen[j - 1];
    gen[0] = alpha[modnn(index[gen[0]] + root)];
  }
  for (let i = 0; i <= nroots; i++) gen[i] = index[gen[i]];
  let iprim = 1;
  while (iprim % prim) iprim += NN;
  iprim = iprim / prim;
  const len = NN - pad;   // bytes in a (shortened) codeword

  // data: Uint8Array of len - nroots bytes -> parity (nroots bytes)
  function encode(data) {
    const parity = new Uint8Array(nroots);
    for (let i = 0; i < len - nroots; i++) {
      const fb = index[data[i] ^ parity[0]];
      if (fb !== A0) for (let j = 1; j < nroots; j++) parity[j] ^= alpha[modnn(fb + gen[nroots - j])];
      parity.copyWithin(0, 1);
      parity[nroots - 1] = fb !== A0 ? alpha[modnn(fb + gen[0])] : 0;
    }
    return parity;
  }

  // block: Uint8Array of len bytes (data then parity), corrected in place.
  // Returns the number of corrected bytes, or -1 if it can't be corrected.
  function decode(block) {
    const s = new Uint16Array(nroots);
    for (let i = 0; i < nroots; i++) s[i] = block[0];
    for (let j = 1; j < len; j++) {
      for (let i = 0; i < nroots; i++) {
        s[i] = s[i] === 0 ? block[j] : block[j] ^ alpha[modnn(index[s[i]] + (fcr + i) * prim)];
      }
    }
    let syn = 0;
    for (let i = 0; i < nroots; i++) { syn |= s[i]; s[i] = index[s[i]]; }
    if (!syn) return 0;
    // Berlekamp-Massey
    const lambda = new Uint16Array(nroots + 1), b = new Uint16Array(nroots + 1), t = new Uint16Array(nroots + 1);
    lambda[0] = 1;
    for (let i = 0; i <= nroots; i++) b[i] = index[lambda[i]];
    let r = 0, el = 0;
    while (++r <= nroots) {
      let discr = 0;
      for (let i = 0; i < r; i++) if (lambda[i] !== 0 && s[r - i - 1] !== A0) discr ^= alpha[modnn(index[lambda[i]] + s[r - i - 1])];
      discr = index[discr];
      if (discr === A0) { b.copyWithin(1, 0, nroots); b[0] = A0; continue; }
      t[0] = lambda[0];
      for (let i = 0; i < nroots; i++) t[i + 1] = b[i] !== A0 ? lambda[i + 1] ^ alpha[modnn(discr + b[i])] : lambda[i + 1];
      if (2 * el <= r - 1) {
        el = r - el;
        for (let i = 0; i <= nroots; i++) b[i] = lambda[i] === 0 ? A0 : modnn(index[lambda[i]] - discr + NN);
      } else { b.copyWithin(1, 0, nroots); b[0] = A0; }
      lambda.set(t);
    }
    let deg = 0;
    const lam = new Uint16Array(nroots + 1);
    for (let i = 0; i <= nroots; i++) { lam[i] = index[lambda[i]]; if (lam[i] !== A0) deg = i; }
    // Chien search
    const reg = new Uint16Array(nroots + 1); reg.set(lam);
    const root = [], loc = [];
    for (let i = 1, k = iprim - 1; i <= NN; i++, k = modnn(k + iprim)) {
      let q = 1;
      for (let j = deg; j > 0; j--) if (reg[j] !== A0) { reg[j] = modnn(reg[j] + j); q ^= alpha[reg[j]]; }
      if (q !== 0) continue;
      root.push(i); loc.push(k);
      if (root.length === deg) break;
    }
    if (deg !== root.length) return -1;
    // omega = s * lambda mod x^nroots
    const omega = new Uint16Array(nroots + 1);
    let degOmega = 0;
    for (let i = 0; i < nroots; i++) {
      let tmp = 0;
      for (let j = Math.min(deg, i); j >= 0; j--) if (s[i - j] !== A0 && lam[j] !== A0) tmp ^= alpha[modnn(s[i - j] + lam[j])];
      if (tmp !== 0) degOmega = i;
      omega[i] = index[tmp];
    }
    omega[nroots] = A0;
    // Forney
    for (let j = root.length - 1; j >= 0; j--) {
      let num1 = 0;
      for (let i = degOmega; i >= 0; i--) if (omega[i] !== A0) num1 ^= alpha[modnn(omega[i] + i * root[j])];
      const num2 = alpha[modnn(root[j] * (fcr - 1) + NN)];
      let den = 0;
      for (let i = Math.min(deg, nroots - 1) & ~1; i >= 0; i -= 2) if (lam[i + 1] !== A0) den ^= alpha[modnn(lam[i + 1] + i * root[j])];
      if (den === 0) return -1;
      if (num1 !== 0) {
        if (loc[j] < pad) return -1;   // error in the padding: not a real codeword
        block[loc[j] - pad] ^= alpha[modnn(index[num1] + index[num2] + NN - index[den])];
      }
    }
    return root.length;
  }
  return { encode, decode, len, nroots };
}

module.exports = { makeRs };
