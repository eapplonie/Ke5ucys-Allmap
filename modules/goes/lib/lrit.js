// GOES HRIT, data part: VCDUs -> packets -> files.
//
//   VCDU (892 bytes)   6-byte header (spacecraft, virtual channel 0-63, counter),
//                      2-byte M_PDU header (where the first packet starts), 884
//                      bytes of packets; channel 63 is fill
//   packets            CCSDS space packets per channel; APID 2047 is fill; each
//                      ends with a CRC-16; first / middle / last / whole flags
//   files              a file is the packets of one APID from first to last;
//                      10-byte transport header, then the LRIT/HRIT file:
//                      header records (primary, image structure, navigation,
//                      annotation, time stamp, NOAA product, segment, Rice
//                      compression...) and the data. Rice-compressed images
//                      come one (or a few) lines a packet, each decoded as it
//                      arrives, so a lost packet costs only its lines.
// Written here from the CGMS LRIT/HRIT and NOAA GOES-R HRIT descriptions.
'use strict';
const rice = require('./rice');

// CRC-16/CCITT (poly 0x1021, start 0xFFFF)
const CRC_T = new Uint16Array(256);
for (let i = 0; i < 256; i++) { let c = i << 8; for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff; CRC_T[i] = c; }
function crc16(b, start, end) { let c = 0xffff; for (let i = start; i < end; i++) c = ((c << 8) & 0xffff) ^ CRC_T[((c >> 8) ^ b[i]) & 0xff]; return c; }

// ---------------------------------------------------------------- header records
function parseHeaders(buf) {
  if (buf.length < 16 || buf[0] !== 0) return null;
  const total = buf.readUInt32BE(4);
  if (total < 16 || total > 65536) return { bad: true };
  if (buf.length < total) return null;   // not all here yet
  const h = {
    fileType: buf[3], headerLen: total,
    dataBits: Number(buf.readBigUInt64BE(8)),
    image: null, nav: null, annotation: '', time: null, noaa: null, segment: null, rice: null, text: '', hsr: '', key: null
  };
  let p = 16;
  while (p + 3 <= total) {
    const type = buf[p], len = buf.readUInt16BE(p + 1);
    if (len < 3 || p + len > total) break;
    const r = buf.subarray(p + 3, p + len);
    switch (type) {
      case 1: if (r.length >= 6) h.image = { bpp: r[0], cols: r.readUInt16BE(1), lines: r.readUInt16BE(3), compression: r[5] }; break;
      case 2: if (r.length >= 48) h.nav = { projection: r.toString('latin1', 0, 32).replace(/\0.*$/, '').trim(), cfac: r.readInt32BE(32), lfac: r.readInt32BE(36), coff: r.readInt32BE(40), loff: r.readInt32BE(44) }; break;
      case 4: h.annotation = r.toString('latin1').replace(/\0/g, '').trim(); break;
      case 5: if (r.length >= 7) { const days = r.readUInt16BE(1), ms = r.readUInt32BE(3); h.time = Date.UTC(1958, 0, 1) + days * 86400000 + ms; } break;
      case 6: h.text = r.toString('latin1').replace(/\0/g, '').trim(); break;
      case 7: h.key = r.length ? r[0] : null; break;
      case 128: if (r.length >= 14) h.segment = { imageId: r.readUInt16BE(0), seq: r.readUInt16BE(2), startCol: r.readUInt16BE(4), startLine: r.readUInt16BE(6), maxSeg: r.readUInt16BE(8), maxCol: r.readUInt16BE(10), maxRow: r.readUInt16BE(12) }; break;
      case 129: if (r.length >= 11) h.noaa = { agency: r.toString('latin1', 0, 4), product: r.readUInt16BE(4), subProduct: r.readUInt16BE(6), parameter: r.readUInt16BE(8), compression: r[10] }; break;
      case 130: h.hsr = r.toString('latin1').replace(/\0/g, '').trim(); break;
      case 131: if (r.length >= 4) h.rice = { flags: r.readUInt16BE(0), ppb: r[2], linesPerPacket: r[3] || 1 }; break;
      default: break;
    }
    p += len;
  }
  return h;
}
// a Rice-compressed image: image structure says so (1), or NOAA's header does (1)
function isRice(h) { return !!(h.image && h.rice && (h.image.compression === 1 || (h.noaa && h.noaa.compression === 1))); }

// ---------------------------------------------------------------- VCDUs -> packets
class Demux {
  constructor(onPacket) { this.onPacket = onPacket; this.vc = new Map(); this.lost = 0; this.vcids = {}; }
  vcdu(p) {
    const vcid = p[1] & 0x3f;
    if (vcid === 63) return;
    this.vcids[vcid] = (this.vcids[vcid] || 0) + 1;
    const cnt = (p[2] << 16) | (p[3] << 8) | p[4];
    const fhp = ((p[6] & 7) << 8) | p[7];
    const zone = Buffer.from(p.buffer, p.byteOffset + 8, 884);
    let st = this.vc.get(vcid);
    if (!st) { st = { last: -1, buf: null }; this.vc.set(vcid, st); }
    const contiguous = st.last >= 0 && ((st.last + 1) & 0xffffff) === cnt;
    if (st.last >= 0 && !contiguous) this.lost += ((cnt - st.last - 1) & 0xffffff) || 1;
    st.last = cnt;
    if (!contiguous) st.buf = null;
    if (fhp === 2047) {                              // no packet starts in this frame
      if (st.buf) { st.buf = Buffer.concat([st.buf, zone]); this.drain(vcid, st); }
      return;
    }
    if (fhp > 884) { st.buf = null; return; }
    if (st.buf) { st.buf = Buffer.concat([st.buf, zone.subarray(0, fhp)]); this.drain(vcid, st); }
    st.buf = Buffer.from(zone.subarray(fhp));
    this.drain(vcid, st);
  }
  drain(vcid, st) {
    let b = st.buf;
    while (b && b.length >= 6) {
      const len = ((b[4] << 8) | b[5]) + 7;
      if (b.length < len) break;
      const apid = ((b[0] & 7) << 8) | b[1];
      if (apid !== 2047) {
        const data = b.subarray(6, len);
        const crcOk = data.length >= 2 && crc16(data, 0, data.length - 2) === ((data[data.length - 2] << 8) | data[data.length - 1]);
        this.onPacket({ vcid, apid, seqFlag: b[2] >> 6, seq: ((b[2] & 0x3f) << 8) | b[3], data: data.subarray(0, Math.max(0, data.length - 2)), crcOk });
      }
      b = b.subarray(len);
    }
    st.buf = b && b.length ? Buffer.from(b) : null;
  }
}

// ---------------------------------------------------------------- packets -> files
const MAX_FILE = 64 * 1024 * 1024;
class Files {
  // onFile({ h, data (Buffer, the data field), pixels (Uint8Array, Rice images), vcid, apid, missingLines })
  constructor(onFile) { this.onFile = onFile; this.sessions = new Map(); this.files = 0; this.badCrc = 0; }
  packet(pk) {
    const key = pk.vcid + ':' + pk.apid;
    if (!pk.crcOk) this.badCrc++;
    if (pk.seqFlag === 1 || pk.seqFlag === 3) {
      this.sessions.delete(key);
      if (!pk.crcOk || pk.data.length < 10) return;
      const s = { vcid: pk.vcid, apid: pk.apid, lastSeq: pk.seq, head: Buffer.from(pk.data.subarray(10)), h: null, chunks: [], size: 0, broken: false, lines: null, memo: {}, missingLines: 0 };
      this.sessions.set(key, s);
      this.headerCheck(s);
      if (pk.seqFlag === 3) this.finish(key, s);
      return;
    }
    const s = this.sessions.get(key);
    if (!s) return;
    const gap = (pk.seq - s.lastSeq - 1) & 0x3fff;
    s.lastSeq = pk.seq;
    if (!s.h) {
      // header still coming (big headers can span packets)
      if (gap || !pk.crcOk) { this.sessions.delete(key); return; }
      s.head = Buffer.concat([s.head, pk.data]);
      this.headerCheck(s);
    } else if (s.lines) {
      const lpp = s.h.rice.linesPerPacket;
      for (let g = 0; g < gap; g++) this.riceLines(s, null, lpp);
      this.riceLines(s, pk.crcOk ? pk.data : null, lpp);
    } else {
      if (gap || !pk.crcOk) s.broken = true;
      s.chunks.push(Buffer.from(pk.data)); s.size += pk.data.length;
      if (s.size > MAX_FILE) { this.sessions.delete(key); return; }
    }
    if (pk.seqFlag === 2) this.finish(key, s);
  }
  headerCheck(s) {
    const h = parseHeaders(s.head);
    if (!h) return;
    if (h.bad) { s.broken = true; s.h = { bad: true }; return; }
    s.h = h;
    const rest = s.head.subarray(h.headerLen);
    if (isRice(h)) {
      s.lines = [];
      if (rest.length) this.riceLines(s, rest, h.rice.linesPerPacket);
    } else if (rest.length) { s.chunks.push(Buffer.from(rest)); s.size += rest.length; }
    s.head = null;
  }
  riceLines(s, data, lpp) {
    const cols = s.h.image.cols;
    let px = null;
    if (data && data.length) px = rice.decodeLines(data, cols, lpp, s.h.rice.ppb || 16, s.h.rice.flags, s.memo);
    for (let l = 0; l < lpp && s.lines.length < s.h.image.lines; l++) {
      if (px) s.lines.push(px.subarray(l * cols, (l + 1) * cols));
      else { s.lines.push(null); s.missingLines++; }
    }
  }
  finish(key, s) {
    this.sessions.delete(key);
    const h = s.h;
    if (!h || h.bad) return;
    let data = null, pixels = null;
    if (s.lines) {
      const cols = h.image.cols, rows = h.image.lines;
      pixels = new Uint8Array(cols * rows);
      let have = 0;
      for (let y = 0; y < rows; y++) { const ln = s.lines[y]; if (ln) { pixels.set(ln, y * cols); have++; } }
      if (have < rows / 4) return;
      s.missingLines += rows - Math.min(rows, s.lines.length);
    } else {
      if (s.broken) return;
      data = Buffer.concat(s.chunks);
      const want = Math.ceil(h.dataBits / 8);
      if (want && data.length > want) data = data.subarray(0, want);
    }
    this.files++;
    this.onFile({ h, data, pixels, vcid: s.vcid, apid: s.apid, missingLines: s.missingLines });
  }
}

// For tests: one file -> packets (with transport header, CRCs) -> VCDUs.
function buildPackets(apid, file, maxData) {
  const tp = Buffer.alloc(10); tp.writeUInt16BE(1, 0); tp.writeBigUInt64BE(BigInt(file.length * 8), 2);
  const body = Buffer.concat([tp, file]);
  const chunks = [];
  for (let i = 0; i < body.length; i += maxData) chunks.push(body.subarray(i, i + maxData));
  return chunks;
}
function packet(apid, seqFlag, seq, data) {
  const d = Buffer.alloc(data.length + 2); data.copy ? data.copy(d) : d.set(data);
  const c = crc16(d, 0, data.length); d[data.length] = c >> 8; d[data.length + 1] = c & 0xff;
  const h = Buffer.alloc(6);
  h[0] = (apid >> 8) & 7; h[1] = apid & 0xff; h[2] = (seqFlag << 6) | ((seq >> 8) & 0x3f); h[3] = seq & 0xff;
  h.writeUInt16BE(d.length - 1, 4);
  return Buffer.concat([h, d]);
}
class Muxer {
  constructor(vcid) { this.vcid = vcid; this.cnt = 0; this.pending = Buffer.alloc(0); this.firstAt = []; }
  // packets in, VCDUs out (fills the last one with fill bytes only when flushed)
  add(pkts) {
    const out = [];
    for (const p of pkts) { this.firstAt.push(this.pending.length); this.pending = Buffer.concat([this.pending, p]); }
    while (this.pending.length >= 884) out.push(this.frame(884));
    return out;
  }
  flush() { if (!this.pending.length) return []; const pad = 884 - this.pending.length; this.pending = Buffer.concat([this.pending, fillPacket(pad)]); this.firstAt.push(884 - pad); return [this.frame(884)]; }
  frame(n) {
    const v = new Uint8Array(892);
    v[0] = 0x40 | 0; v[1] = this.vcid & 0x3f; v[2] = (this.cnt >> 16) & 0xff; v[3] = (this.cnt >> 8) & 0xff; v[4] = this.cnt & 0xff; this.cnt = (this.cnt + 1) & 0xffffff;
    const first = this.firstAt.find((x) => x < n);
    const fhp = first === undefined ? 2047 : first;
    v[6] = (fhp >> 8) & 7; v[7] = fhp & 0xff;
    v.set(this.pending.subarray(0, n), 8);
    this.pending = this.pending.subarray(n);
    this.firstAt = this.firstAt.filter((x) => x >= n).map((x) => x - n);
    return v;
  }
}
function fillPacket(n) {
  // an idle packet (APID 2047) of exactly n bytes (n >= 7), or zero bytes if smaller
  if (n < 7) return Buffer.alloc(n, 0);
  const h = Buffer.alloc(n);
  h[0] = 0x07; h[1] = 0xff; h[2] = 0xc0; h.writeUInt16BE(n - 7, 4);
  return h;
}

module.exports = { Demux, Files, parseHeaders, isRice, crc16, buildPackets, packet, Muxer };
