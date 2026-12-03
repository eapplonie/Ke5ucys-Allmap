// Reads a ZIP file (EMWIN products come zipped): -> [{ name, data }].
// Sizes and offsets from the central directory; stored and deflated entries.
'use strict';
const zlib = require('zlib');

function unzip(buf) {
  buf = Buffer.from(buf.buffer, buf.byteOffset, buf.length);
  const out = [];
  // end of central directory record: last 22+ bytes
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return localOnly(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < count && p + 46 <= buf.length; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('latin1', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) continue;
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const data = entry(buf.subarray(start, start + csize), method);
    if (data) out.push({ name, data });
  }
  return out;
}
// no central directory (cut short): walk the local headers
function localOnly(buf) {
  const out = [];
  let p = 0;
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8), csize = buf.readUInt32LE(p + 18);
    const nlen = buf.readUInt16LE(p + 26), xlen = buf.readUInt16LE(p + 28);
    const name = buf.toString('latin1', p + 30, p + 30 + nlen);
    const start = p + 30 + nlen + xlen;
    if (!csize) break;
    const data = entry(buf.subarray(start, start + csize), method);
    if (data) out.push({ name, data });
    p = start + csize;
  }
  return out;
}
function entry(raw, method) {
  try {
    if (method === 0) return Buffer.from(raw);
    if (method === 8) return zlib.inflateRawSync(raw);
  } catch (_) {}
  return null;
}

module.exports = { unzip };
