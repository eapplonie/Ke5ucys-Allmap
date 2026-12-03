// AX.25 UI frames: address encoding/decoding, FCS (CRC-16-CCITT as used by
// HDLC/AX.25), and conversion to/from the "TNC2" text form APRS uses
// everywhere ("SRC>DEST,DIGI1*,WIDE2-1:info").
'use strict';

// CRC-16-CCITT, reflected polynomial 0x8408, init 0xFFFF, result inverted.
// Sent low byte first after the frame.
const CRC_TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function crc16(bytes, start = 0, end = bytes.length) {
  let crc = 0xFFFF;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
  return (crc ^ 0xFFFF) & 0xFFFF;
}

// True when the last two bytes are the correct FCS for the rest.
function fcsOk(frame, len = frame.length) {
  if (len < 3) return false;
  const c = crc16(frame, 0, len - 2);
  return frame[len - 2] === (c & 0xFF) && frame[len - 1] === (c >>> 8);
}

function appendFcs(body) {
  const c = crc16(body);
  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  out[body.length] = c & 0xFF;
  out[body.length + 1] = c >>> 8;
  return out;
}

// "KE5UCY-9" -> { call: "KE5UCY", ssid: 9 }
function parseCall(s) {
  const m = /^([A-Z0-9]{1,6})(?:-(\d{1,2}))?$/i.exec(String(s || '').trim());
  if (!m) return null;
  const ssid = m[2] ? parseInt(m[2], 10) : 0;
  if (ssid > 15) return null;
  return { call: m[1].toUpperCase(), ssid };
}
function callText(a) { return a.ssid ? `${a.call}-${a.ssid}` : a.call; }

function encodeAddress(a, last, highBit) {
  const out = new Uint8Array(7);
  const c = a.call.padEnd(6, ' ');
  for (let i = 0; i < 6; i++) out[i] = c.charCodeAt(i) << 1;
  out[6] = 0x60 | ((a.ssid & 0x0F) << 1) | (highBit ? 0x80 : 0) | (last ? 1 : 0);
  return out;
}

// Builds a UI frame (control 0x03, PID 0xF0 = no layer 3) with FCS.
//   src/dest: "CALL-SSID"; path: ["WIDE1-1", "WIDE2-1"]; info: string|Buffer
function encodeUi({ src, dest, path = [], info }) {
  const s = parseCall(src), d = parseCall(dest);
  if (!s) throw new Error(`bad source callsign "${src}"`);
  if (!d) throw new Error(`bad destination "${dest}"`);
  const digis = path.map((p) => {
    const a = parseCall(p);
    if (!a) throw new Error(`bad path entry "${p}"`);
    return a;
  });
  if (digis.length > 8) throw new Error('at most 8 digipeaters');
  const infoBytes = Buffer.isBuffer(info) ? info : Buffer.from(String(info), 'latin1');
  const parts = [
    encodeAddress(d, false, true),       // destination: command bit set
    encodeAddress(s, digis.length === 0, false)
  ];
  digis.forEach((a, i) => parts.push(encodeAddress(a, i === digis.length - 1, false)));
  parts.push(Uint8Array.from([0x03, 0xF0]));
  parts.push(infoBytes);
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  return appendFcs(body);
}

function decodeAddress(b, off) {
  let call = '';
  for (let i = 0; i < 6; i++) {
    const ch = b[off + i] >> 1;
    if (b[off + i] & 1) return null; // the extension bit only belongs on the SSID byte
    if (ch === 0x20) continue;
    if (!((ch >= 0x30 && ch <= 0x39) || (ch >= 0x41 && ch <= 0x5A))) return null;
    call += String.fromCharCode(ch);
  }
  if (!call) return null;
  const s = b[off + 6];
  return { call, ssid: (s >> 1) & 0x0F, h: !!(s & 0x80), last: !!(s & 1) };
}

// Frame (WITHOUT the FCS) -> object, or null if it isn't a sane UI frame.
function decodeUi(frame, len = frame.length) {
  if (len < 16) return null;
  const addrs = [];
  let off = 0;
  for (;;) {
    if (off + 7 > len) return null;
    const a = decodeAddress(frame, off);
    if (!a) return null;
    addrs.push(a);
    off += 7;
    if (a.last) break;
    if (addrs.length > 10) return null;
  }
  if (addrs.length < 2) return null;
  if (off + 2 > len) return null;
  const control = frame[off], pid = frame[off + 1];
  if ((control & 0xEF) !== 0x03) return null; // UI frame (P/F bit ignored)
  const info = Buffer.from(frame.subarray(off + 2, len));
  const [dest, src, ...digis] = addrs;
  return { dest, src, digis, pid, info };
}

// TNC2 text, with "*" after the last digipeater that has repeated it.
function toTnc2(u) {
  let lastRep = -1;
  u.digis.forEach((d, i) => { if (d.h) lastRep = i; });
  const path = u.digis.map((d, i) => callText(d) + (i === lastRep ? '*' : ''));
  return `${callText(u.src)}>${callText(u.dest)}${path.length ? ',' + path.join(',') : ''}:${u.info.toString('latin1')}`;
}

module.exports = { crc16, fcsOk, appendFcs, parseCall, callText, encodeUi, decodeUi, toTnc2 };
