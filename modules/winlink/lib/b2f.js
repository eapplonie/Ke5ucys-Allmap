// Winlink B2F session (the FBB B2 forwarding protocol as Winlink uses it), as
// the client of a gateway (RMS) or the CMS: written here from the protocol as
// wl2k-go / Pat implement it (MIT, LA5NTA), checked against its test values.
//
//   handshake   gateway: banner, [SID], ;PQ: challenge, prompt ">"
//               us:      ;FW: MYCALL, [Ke5ucy's Allmap-x-B2FHM$], ;PR: response, ; GW DE MYCALL (grid)
//   turns       ours first: proposals "FC EM <mid> <size> <csize> 0" + "F> <checksum>",
//               answer "FS +-=", the accepted messages as SOH header + STX blocks + EOT checksum;
//               then theirs; "FF" = nothing (more) to send, "FQ" = quit
//   messages    B2 format (headers, body, files), LZHUF-compressed
//
//   const s = new Session({ link, mycall, password, locator, targetcall, outbox: [msg], onMessage(msg), onSent(mid), log })
//   await s.run()
// link: { write(Buffer), read: async next chunk (Buffer) or null when closed }
'use strict';
const crypto = require('crypto');
const lzhuf = require('./lzhuf');

const SALT = Buffer.from([77, 197, 101, 206, 190, 249, 93, 200, 51, 243, 93, 237, 71, 94, 239, 138, 68, 108, 70, 185, 225, 137, 217, 16,
  51, 122, 193, 48, 194, 195, 198, 175, 172, 169, 70, 84, 61, 62, 104, 186, 114, 52, 61, 168, 66, 129, 192, 208, 187, 249, 232, 193,
  41, 113, 41, 45, 240, 16, 29, 228, 208, 228, 61, 20]);
function secureLoginResponse(challenge, password) {
  const sum = crypto.createHash('md5').update(Buffer.concat([Buffer.from(challenge + password, 'latin1'), SALT])).digest();
  let pr = sum[3] & 0x3f;
  for (let i = 2; i >= 0; i--) pr = (pr << 8) | sum[i];
  const s = String(pr).padStart(8, '0');
  return s.slice(s.length - 8);
}

// ---------------------------------------------------------------- messages
function pad(n) { return String(n).padStart(2, '0'); }
function winlinkDate(d) { return d.getUTCFullYear() + '/' + pad(d.getUTCMonth() + 1) + '/' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()); }
function makeMid(call) {
  const b32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const h = crypto.createHash('md5').update(new Date().toISOString() + Math.random() + '-' + call).digest();
  let bits = 0, val = 0, out = '';
  for (const byte of h) { val = (val << 8) | byte; bits += 8; while (bits >= 5 && out.length < 12) { out += b32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return out.slice(0, 12);
}
// { mid, from, to: [..], cc: [..], subject, body (string), files: [{ name, data }] } -> B2 bytes
function buildMessage(m) {
  const body = Buffer.from(String(m.body || '').replace(/\r?\n/g, '\r\n'), 'utf8');
  const lines = ['Mid: ' + m.mid, 'Body: ' + body.length, 'Content-Transfer-Encoding: 8bit', 'Content-Type: text/plain; charset=utf-8', 'Date: ' + (m.date || winlinkDate(new Date()))];
  for (const f of m.files || []) lines.push('File: ' + f.data.length + ' ' + f.name);
  lines.push('From: ' + m.from, 'Mbo: ' + m.from);
  for (const t of m.to) lines.push('To: ' + t);
  for (const c of m.cc || []) lines.push('Cc: ' + c);
  lines.push('Subject: ' + (m.subject || ''), 'Type: Private');
  const parts = [Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'), body];
  if ((m.files || []).length) parts.push(Buffer.from('\r\n'));
  for (const f of m.files || []) parts.push(Buffer.from(f.data), Buffer.from('\r\n'));
  return Buffer.concat(parts);
}
function parseMessage(buf) {
  buf = Buffer.from(buf);
  let i = 0;
  while (i < buf.length && (buf[i] === 0x0d || buf[i] === 0x0a || buf[i] === 0x20)) i++;
  const end = buf.indexOf('\r\n\r\n', i);
  if (end < 0) throw new Error('message has no header end');
  const head = buf.toString('latin1', i, end).split('\r\n');
  const h = {};
  for (const l of head) { const k = l.indexOf(':'); if (k < 0) continue; const key = l.slice(0, k).trim().toLowerCase(); (h[key] = h[key] || []).push(l.slice(k + 1).trim()); }
  let p = end + 4;
  const bodyLen = parseInt((h.body || ['0'])[0], 10) || 0;
  const charset = /charset=([\w-]+)/i.exec((h['content-type'] || [''])[0]);
  const body = buf.subarray(p, p + bodyLen).toString(charset && /utf-?8/i.test(charset[1]) ? 'utf8' : 'latin1');
  p += bodyLen;
  const files = [];
  for (const f of h.file || []) {
    if (buf[p] === 0x0d && buf[p + 1] === 0x0a) p += 2;
    const sp = f.indexOf(' '), size = parseInt(f.slice(0, sp), 10) || 0, name = f.slice(sp + 1);
    files.push({ name, data: buf.subarray(p, p + size) });
    p += size;
  }
  const one = (k) => (h[k] || [''])[0];
  return { mid: one('mid'), date: one('date'), from: one('from'), to: h.to || [], cc: h.cc || [], subject: one('subject'), type: one('type'), body: body.replace(/\r\n/g, '\n'), files };
}

// ---------------------------------------------------------------- session
const SOH = 1, STX = 2, EOT = 4;
class Session {
  constructor(o) {
    this.o = o; this.link = o.link; this.log = o.log || (() => {});
    this.buf = Buffer.alloc(0); this.closed = false;
    this.received = []; this.sent = [];
  }
  async more() {
    const c = await this.link.read();
    if (!c) { this.closed = true; throw new Error('connection closed'); }
    this.buf = Buffer.concat([this.buf, c]);
  }
  async line() {
    for (;;) {
      const i = this.buf.findIndex((b) => b === 0x0d || b === 0x0a);
      if (i >= 0) {
        const l = this.buf.toString('latin1', 0, i);
        let j = i + 1; if (this.buf[i] === 0x0d && this.buf[j] === 0x0a) j++;
        this.buf = this.buf.subarray(j);
        if (l.startsWith('***')) throw new Error('gateway: ' + l.replace(/^\*+\s*/, ''));
        if (l.trim() === '') continue;
        this.log('<', l);
        return l;
      }
      await this.more();
    }
  }
  async byte() { while (!this.buf.length) await this.more(); const b = this.buf[0]; this.buf = this.buf.subarray(1); return b; }
  async bytes(n) { while (this.buf.length < n) await this.more(); const b = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return Buffer.from(b); }
  send(s) { this.log('>', s); this.link.write(Buffer.from(s + '\r', 'latin1')); }
  async run() {
    const o = this.o;
    // their handshake, up to the prompt
    let sid = '', challenge = '';
    for (;;) {
      const l = await this.line();
      if (/^\[.*\]$/.test(l)) sid = l;
      else if (l.startsWith(';PQ')) challenge = l.slice(5).trim();
      else if (l.endsWith('>')) break;
    }
    if (!/B2/.test(sid.split('-').pop() || '')) throw new Error('gateway does not speak B2F (' + (sid || 'no SID') + ')');
    // ours
    const out = [';FW: ' + o.mycall.split('-')[0], "[Ke5ucy's Allmap-1.0-B2FHM$]"];
    if (challenge) {
      if (!o.password) throw new Error('the gateway asks for your Winlink password - set it first');
      out.push(';PR: ' + secureLoginResponse(challenge, o.password));
    }
    out.push('; ' + o.targetcall + ' DE ' + o.mycall + ' (' + (o.locator || 'AA00aa') + ')');
    for (const l of out) this.send(l);
    // turns: ours first
    let remoteNoMsgs = false, quit = false;
    for (let mine = true; !quit; mine = !mine) {
      if (mine) quit = await this.outbound(remoteNoMsgs);
      else { const r = await this.inbound(); quit = r.quit; remoteNoMsgs = r.noMsgs; }
    }
    return { received: this.received, sent: this.sent };
  }
  async outbound(remoteNoMsgs) {
    const queue = (this.o.outbox || []).filter((m) => !this.sent.includes(m.mid) && !m._rejected).slice(0, 5);
    if (!queue.length) { const c = remoteNoMsgs ? 'FQ' : 'FF'; this.send(c); return remoteNoMsgs; }
    const props = queue.map((m) => { const raw = buildMessage(m); const comp = lzhuf.compress(raw); return { m, raw, comp }; });
    let sum = 0;
    for (const p of props) {
      const line = `FC EM ${p.m.mid} ${p.raw.length} ${p.comp.length} 0`;
      for (const ch of line) sum += ch.charCodeAt(0);
      sum += 13;
      this.send(line);
    }
    this.send('F> ' + ((-sum) & 0xff).toString(16).toUpperCase().padStart(2, '0'));
    let ans;
    for (;;) { const l = await this.line(); if (l.startsWith('FS ')) { ans = l.slice(3); break; } if (!l.startsWith(';')) throw new Error('expected an answer to our messages, got: ' + l); }
    let k = 0;
    for (const p of props) {
      const c = ans[k++];
      if ('Yy+'.includes(c)) p.accept = true;
      else if ('Nn-Rr'.includes(c)) { p.m._rejected = true; this.sent.push(p.m.mid); if (this.o.onSent) this.o.onSent(p.m.mid, 'rejected'); }
      else if ('Aa!'.includes(c)) { p.accept = true; while (/\d/.test(ans[k] || '')) k++; }   // resume offsets aren't used: whole message
    }
    for (const p of props.filter((x) => x.accept)) {
      const title = (p.m.subject || 'No title').replace(/[^\x20-\x7e]/g, '?').slice(0, 80) || 'No title';
      const head = Buffer.concat([Buffer.from([SOH, title.length + 1 + 2]), Buffer.from(title, 'latin1'), Buffer.from([0]), Buffer.from('0', 'latin1'), Buffer.from([0])]);
      const blocks = [head];
      let cs = 0;
      for (let i = 0; i < p.comp.length; i += 125) {
        const chunk = p.comp.subarray(i, i + 125);
        blocks.push(Buffer.from([STX, chunk.length]), chunk);
        for (const b of chunk) cs += b;
      }
      blocks.push(Buffer.from([EOT, (-cs) & 0xff]));
      this.log('>', `[sending ${p.m.mid}, ${p.comp.length} bytes]`);
      this.link.write(Buffer.concat(blocks));
      this.sent.push(p.m.mid);
      if (this.o.onSent) this.o.onSent(p.m.mid, 'sent');
    }
    return false;
  }
  async inbound() {
    const props = [];
    let sum = 0;
    for (;;) {
      const l = await this.line();
      if (l.startsWith(';')) continue;
      if (/^F[ABCD] /.test(l)) {
        for (const ch of l) sum += ch.charCodeAt(0);
        sum += 13;
        const parts = l.slice(3).split(' ');
        props.push({ code: l[1], type: parts[0], mid: parts[1], size: +parts[2], csize: +parts[3] });
        continue;
      }
      if (l === 'FF') return { quit: false, noMsgs: true };
      if (l === 'FQ') return { quit: true, noMsgs: true };
      if (l.startsWith('F>')) {
        if (parseInt(l.slice(3), 16) !== ((-sum) & 0xff)) throw new Error('proposal checksum wrong');
        break;
      }
      throw new Error('unexpected from the gateway: ' + l);
    }
    if (!props.length) return { quit: false, noMsgs: true };
    const answers = props.map((p) => (p.code === 'C' && !this.received.includes(p.mid) ? '+' : '='));
    this.send('FS ' + answers.join(''));
    for (let i = 0; i < props.length; i++) {
      if (answers[i] !== '+') continue;
      const p = props[i];
      const first = await this.byte();
      if (first !== SOH) throw new Error('expected a message, got byte ' + first);
      const hl = await this.byte();
      await this.bytes(hl);                       // title NUL offset NUL
      const data = [];
      let cs = 0;
      for (;;) {
        const t = await this.byte();
        if (t === STX) { let n = await this.byte(); if (n === 0) n = 256; const d = await this.bytes(n); for (const b of d) cs += b; data.push(d); }
        else if (t === EOT) { const c = await this.byte(); if (((cs + c) & 0xff) !== 0) throw new Error('message checksum wrong'); break; }
        else throw new Error('unexpected byte in a message: ' + t);
      }
      const comp = Buffer.concat(data);
      if (comp.length !== p.csize) throw new Error('message length wrong');
      const msg = parseMessage(lzhuf.decompress(comp));
      this.received.push(p.mid);
      this.log('<', `[received ${p.mid}: ${msg.subject}]`);
      if (this.o.onMessage) await this.o.onMessage(msg);
    }
    return { quit: false, noMsgs: false };
  }
}

module.exports = { Session, secureLoginResponse, buildMessage, parseMessage, makeMid, winlinkDate };
