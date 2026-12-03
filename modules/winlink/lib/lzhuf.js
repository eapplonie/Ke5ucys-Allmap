// LZHUF - the compression Winlink (B2F) messages travel in: LZSS (2 kB window,
// up to 60-byte matches) with adaptive Huffman coding (Okumura / Yoshizaki,
// 1988). B2 form: CRC-16 (XMODEM, of what follows) + 32-bit length + data.
// Byte-for-byte compatible with Winlink: checked against wl2k-go's test files
// (MIT license, (c) Martin Hebnes Pedersen LA5NTA), whose Go port this follows.
//
//   compress(Buffer) -> Buffer (B2 form)      decompress(Buffer) -> Buffer
'use strict';

const N = 2048, F = 60, THRESHOLD = 2, NIL = N;
const N_CHAR = 256 - THRESHOLD + F, T = N_CHAR * 2 - 1, R = T - 1, MAX_FREQ = 0x8000;

const P_CODE = [0x00, 0x20, 0x30, 0x40, 0x50, 0x58, 0x60, 0x68, 0x70, 0x78, 0x80, 0x88, 0x90, 0x94, 0x98, 0x9C, 0xA0, 0xA4, 0xA8, 0xAC, 0xB0, 0xB4, 0xB8, 0xBC,
  0xC0, 0xC2, 0xC4, 0xC6, 0xC8, 0xCA, 0xCC, 0xCE, 0xD0, 0xD2, 0xD4, 0xD6, 0xD8, 0xDA, 0xDC, 0xDE, 0xE0, 0xE2, 0xE4, 0xE6, 0xE8, 0xEA, 0xEC, 0xEE,
  0xF0, 0xF1, 0xF2, 0xF3, 0xF4, 0xF5, 0xF6, 0xF7, 0xF8, 0xF9, 0xFA, 0xFB, 0xFC, 0xFD, 0xFE, 0xFF];
const P_LEN = [3, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8];
// decode tables, built from the encode tables
const D_CODE = new Uint8Array(256), D_LEN = new Uint8Array(256);
for (let i = 0; i < 64; i++) {
  const len = P_LEN[i], code = P_CODE[i], span = 1 << (8 - len);
  for (let k = 0; k < span; k++) { D_CODE[code + k] = i; D_LEN[code + k] = len; }
}

// CRC-16 XMODEM, augmented (two zero bytes at the end), as Winlink computes it
const CRC_T = new Uint16Array(256);
for (let i = 0; i < 256; i++) { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff; CRC_T[i] = c; }
function crc16(bytes) {
  let s = 0;
  const step = (c) => { s = (((s << 8) & 0xff00) ^ CRC_T[(s >> 8) & 0xff] ^ c) & 0xffff; };
  for (let i = 0; i < bytes.length; i++) step(bytes[i]);
  step(0); step(0);
  return s;
}

function newTree() {
  const z = {
    freq: new Uint32Array(T + 1), prnt: new Int32Array(T + N_CHAR), son: new Int32Array(T),
    dad: new Int32Array(N + 1), lson: new Int32Array(N + 1), rson: new Int32Array(N + 257),
    text: new Uint8Array(N + F - 1), matchLength: 0, matchPosition: 0
  };
  for (let i = 0; i < N_CHAR; i++) { z.freq[i] = 1; z.son[i] = i + T; z.prnt[i + T] = i; }
  for (let i = 0, j = N_CHAR; j <= R; i += 2, j++) { z.freq[j] = z.freq[i] + z.freq[i + 1]; z.son[j] = i; z.prnt[i] = j; z.prnt[i + 1] = j; }
  z.freq[T] = 0xffff; z.prnt[R] = 0;
  for (let i = N + 1; i <= N + 256; i++) z.rson[i] = NIL;
  for (let i = 0; i < N; i++) z.dad[i] = NIL;
  return z;
}
function reconst(z) {
  for (let i = 0, j = 0; i < T; i++) if (z.son[i] >= T) { z.freq[j] = (z.freq[i] + 1) >> 1; z.son[j] = z.son[i]; j++; }
  for (let i = 0, j = N_CHAR; j < T; i += 2, j++) {
    const f = z.freq[i] + z.freq[i + 1];
    z.freq[j] = f;
    let k = j;
    while (f < z.freq[k - 1]) k--;
    const last = j - k;
    z.freq.copyWithin(k + 1, k, k + last); z.freq[k] = f;
    z.son.copyWithin(k + 1, k, k + last); z.son[k] = i;
  }
  for (let i = 0; i < T; i++) { const k = z.son[i]; if (k >= T) z.prnt[k] = i; else { z.prnt[k] = i; z.prnt[k + 1] = i; } }
}
function update(z, c0) {
  if (z.freq[R] === MAX_FREQ) reconst(z);
  let c = z.prnt[c0 + T];
  for (;;) {
    z.freq[c]++;
    if (z.freq[c] <= z.freq[c + 1] || z.freq.length <= c + 2) { c = z.prnt[c]; if (c === 0) break; continue; }
    let l = c + 1;
    const k = z.freq[c];
    while (k > z.freq[l + 1]) l++;
    z.freq[c] = z.freq[l]; z.freq[l] = k;
    const i = z.son[c];
    z.prnt[i] = l; if (i < T) z.prnt[i + 1] = l;
    const j = z.son[l];
    z.son[l] = i;
    z.prnt[j] = c; if (j < T) z.prnt[j + 1] = c;
    z.son[c] = j;
    c = z.prnt[l];
    if (c === 0) break;
  }
}
function insertNode(z, r) {
  let cmp = 1, p = N + 1 + z.text[r], i = 0;
  z.rson[r] = z.lson[r] = NIL;
  z.matchLength = 0;
  for (;;) {
    if (cmp >= 0) { if (z.rson[p] !== NIL) p = z.rson[p]; else { z.rson[p] = r; z.dad[r] = p; return; } }
    else { if (z.lson[p] !== NIL) p = z.lson[p]; else { z.lson[p] = r; z.dad[r] = p; return; } }
    for (i = 1; i < F; i++) { cmp = z.text[r + i] - z.text[p + i]; if (cmp !== 0) break; }
    if (i > THRESHOLD) {
      if (i > z.matchLength) {
        z.matchPosition = ((r - p) & (N - 1)) - 1;
        z.matchLength = i;
        if (z.matchLength >= F) break;
      }
      if (i === z.matchLength) { const c = ((r - p) & (N - 1)) - 1; if (c < z.matchPosition) z.matchPosition = c; }
    }
  }
  z.dad[r] = z.dad[p]; z.lson[r] = z.lson[p]; z.rson[r] = z.rson[p];
  z.dad[z.lson[p]] = r; z.dad[z.rson[p]] = r;
  if (z.rson[z.dad[p]] === p) z.rson[z.dad[p]] = r; else z.lson[z.dad[p]] = r;
  z.dad[p] = NIL;
}
function deleteNode(z, p) {
  if (z.dad[p] === NIL) return;
  let q;
  if (z.rson[p] === NIL) q = z.lson[p];
  else if (z.lson[p] === NIL) q = z.rson[p];
  else {
    q = z.lson[p];
    if (z.rson[q] !== NIL) {
      while (z.rson[q] !== NIL) q = z.rson[q];
      z.rson[z.dad[q]] = z.lson[q]; z.dad[z.lson[q]] = z.dad[q];
      z.lson[q] = z.lson[p]; z.dad[z.lson[p]] = q;
    }
    z.rson[q] = z.rson[p]; z.dad[z.rson[p]] = q;
  }
  z.dad[q] = z.dad[p];
  if (z.rson[z.dad[p]] === p) z.rson[z.dad[p]] = q; else z.lson[z.dad[p]] = q;
  z.dad[p] = NIL;
}

function compress(input) {
  const z = newTree();
  const out = [];
  let putbuf = 0, putlen = 0;
  const putCode = (l, c) => {
    putbuf = (putbuf | (c >>> putlen)) & 0xffff;
    putlen += l;
    if (putlen < 8) return;
    out.push((putbuf >>> 8) & 0xff);
    putlen -= 8;
    if (putlen >= 8) { out.push(putbuf & 0xff); putlen -= 8; putbuf = (c << (l - putlen)) & 0xffff; }
    else putbuf = (putbuf << 8) & 0xffff;
  };
  const encodeChar = (c) => {
    let i = 0, j = 0, k = z.prnt[c + T];
    do { i >>>= 1; j++; if (k & 1) i += 0x8000; k = z.prnt[k]; } while (k !== R);
    putCode(j, i);
    update(z, c);
  };
  const encodePosition = (c) => { const i = c >> 6; putCode(P_LEN[i], P_CODE[i] << 8); putCode(6, (c & 0x3f) << 10); };
  let r = N - F, s = 0, len = 0, lastMatchLength = 0, n = 0;
  for (let i = 0; i < r; i++) z.text[i] = 0x20;
  const encode = () => {
    if (len === 0) return;
    if (z.matchLength > len) z.matchLength = len;
    if (z.matchLength <= THRESHOLD) { z.matchLength = 1; encodeChar(z.text[r]); }
    else { encodeChar(255 - THRESHOLD + z.matchLength); encodePosition(z.matchPosition); }
    lastMatchLength = z.matchLength;
  };
  const advance = (c) => {
    if (c !== null) { z.text[s] = c; if (s < F - 1) z.text[s + N] = c; len++; }
    insertNode(z, r);
    lastMatchLength--;
    if (lastMatchLength === 0) encode();
    deleteNode(z, s);
    s = (s + 1) & (N - 1); r = (r + 1) & (N - 1);
    len--;
  };
  // fill the lookahead first (as the reference does)
  let preFilled = false;
  while (!preFilled && n < input.length) {
    z.text[r + len] = input[n++]; len++;
    insertNode(z, r - len);
    lastMatchLength = 1;
    preFilled = len === F;
  }
  while (n < input.length) advance(input[n++]);
  while (len > 0) advance(null);
  encode();
  if (putlen) out.push((putbuf >>> 8) & 0xff);
  const size = Buffer.alloc(4); size.writeInt32LE(input.length, 0);
  const body = Buffer.concat([size, Buffer.from(out)]);
  const crc = Buffer.alloc(2); crc.writeUInt16LE(crc16(body), 0);
  return Buffer.concat([crc, body]);
}

function decompress(data) {
  data = Buffer.from(data);
  if (data.length < 6) throw new Error('compressed data too short');
  const crc = data.readUInt16LE(0);
  if (crc16(data.subarray(2)) !== crc) throw new Error('compressed data: bad checksum');
  const size = data.readInt32LE(2);
  if (size < 0 || size > 64 * 1024 * 1024) throw new Error('compressed data: bad length');
  const z = newTree();
  for (let i = 0; i < N - F; i++) z.text[i] = 0x20;
  let pos = 6, bitBuf = 0, bitLen = 0;
  const getBit = () => {
    if (bitLen === 0) { bitBuf = pos < data.length ? data[pos++] : 0; bitLen = 8; }
    bitLen--;
    return (bitBuf >> bitLen) & 1;
  };
  const getByte = () => { let v = 0; for (let k = 0; k < 8; k++) v = (v << 1) | getBit(); return v; };
  const out = Buffer.alloc(size);
  let o = 0, r = N - F;
  while (o < size) {
    let c = z.son[R];
    while (c < T) { c += getBit(); c = z.son[c]; }
    c -= T;
    update(z, c);
    if (c < 256) { out[o++] = c; z.text[r] = c; r = (r + 1) & (N - 1); continue; }
    let b = getByte();
    const hi = D_CODE[b] << 6;
    for (let j = D_LEN[b] - 2; j > 0; j--) b = ((b << 1) | getBit()) & 0xffff;
    const p = (r - (hi | (b & 0x3f)) - 1) & (N - 1);
    const count = c - 255 + THRESHOLD;
    for (let k = 0; k < count && o < size; k++) { const ch = z.text[(p + k) & (N - 1)]; out[o++] = ch; z.text[r] = ch; r = (r + 1) & (N - 1); }
  }
  return out;
}

module.exports = { compress, decompress, crc16 };
