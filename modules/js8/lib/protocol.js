'use strict';
// JS8 protocol behaviour - a port of the receive/command handling in JS8Call's
// mainwindow.cpp (processDecodeEvent, processRxActivity, processIdleActivity,
// processCompoundActivity, processBufferedActivity, processCommandActivity,
// logCallActivity, logHeardGraph, heartbeat + heartbeat ACK, relay, inbox
// commands). GPL-3.0 like JS8Call.
//
// No I/O here: the server feeds decodes in and provides hooks (settings,
// enqueue a reply, inbox store, notifications).

const V = require('./varicode');

const RX_THRESHOLD = { 0: 10, 1: 16, 2: 32, 4: 10, 8: 50 }; // Hz, per submode
const PERIOD = { 0: 15, 1: 10, 2: 6, 4: 30, 8: 4 };
const PRIORITY = { Low: 10, Normal: 100, High: 1000 };

const baseCall = (c) => String(c || '').split('/').reduce((best, p) => (p.length > best.length ? p : best), '');

class Protocol {
  constructor(hooks) {
    this.h = hooks; // see server.js for the list
    this.bandActivity = new Map();   // offset -> [activity]
    this.callActivity = new Map();   // call -> CallDetail
    this.messageBuffer = new Map();  // offset -> { cmd, compound: [], msgs: [] }
    this.rxActivityQueue = [];
    this.rxCommandQueue = [];
    this.rxCallQueue = [];           // calls to spot
    this.dupe = new Map();           // submode:frame -> time
    this.heardOut = new Map();       // call -> Set(calls it was heard talking to / heard by)
    this.heardIn = new Map();
    this.allcallCache = new Map();   // call -> time (avoid answering @ALLCALL too often)
    this.compoundCache = new Map();
  }

  mycall() { return String(this.h.settings().callsign || '').toUpperCase().trim(); }
  toMe(to) { const me = this.mycall(); return !!me && (to === me || to === baseCall(me)); }
  isAllCall(to) { return to === '@ALLCALL' || to === '@HB'; }
  isGroupCall(to) {
    const groups = (this.h.settings().groups || []).map((g) => String(g).toUpperCase());
    return to.startsWith('@') && to !== '@ALLCALL' && groups.includes(to);
  }

  bufferFor(offset) {
    if (!this.messageBuffer.has(offset)) this.messageBuffer.set(offset, { cmd: null, compound: [], msgs: [] });
    return this.messageBuffer.get(offset);
  }
  // Finds a message buffer within the RX threshold of `offset`; with `drift`
  // the buffer is moved to the new offset (signal drifted a few Hz).
  hasBuffer(submode, offset, drift) {
    if (this.messageBuffer.has(offset)) return offset;
    const range = RX_THRESHOLD[submode] || 10;
    for (let o = offset - range; o <= offset + range; o++) {
      if (!this.messageBuffer.has(o)) continue;
      if (drift) { this.messageBuffer.set(offset, this.messageBuffer.get(o)); this.messageBuffer.delete(o); return offset; }
      return o;
    }
    return null;
  }

  logCallActivity(d, spot) {
    if (!d.call || !d.call.trim() || d.call.includes('>')) return;
    const old = this.callActivity.get(d.call);
    if (old) {
      if (!d.grid && old.grid) d.grid = old.grid;
      if (!d.ackTimestamp && old.ackTimestamp) d.ackTimestamp = old.ackTimestamp;
      if (!d.cqTimestamp && old.cqTimestamp) d.cqTimestamp = old.cqTimestamp;
      if (!d.through && old.through) d.through = old.through;
      d.firstHeard = old.firstHeard;
    } else {
      d.firstHeard = d.utc;
      this.h.notify('call_new', { call: d.call });
    }
    this.callActivity.set(d.call, d);
    if (d.grid) this.h.rememberGrid(d.call, d.grid);
    if (spot) this.rxCallQueue.push(d);
    this.h.onCall(d);
  }

  logHeardGraph(from, to) {
    const me = this.mycall();
    const add = (m, a, b) => { if (!m.has(a)) m.set(a, new Set()); m.get(a).add(b); };
    if (me) { add(this.heardOut, me, from); add(this.heardIn, from, me); }
    if (to === '@ALLCALL') return;
    add(this.heardOut, from, to);
    add(this.heardIn, to, from);
    this.h.onLink(from, to);
  }

  // ---------------------------------------------------------------- decodes
  onDecode(dec, dial) {
    const now = Date.now();
    const dt = V.decodeFrame(dec.frame, dec.bits, dec.submode);
    const isCompound = dt.compound !== '';
    const isDirected = dt.directed.length > 2;
    const key = dec.submode + ':' + dec.frame;
    const seen = this.dupe.get(key);
    if (seen && (now - seen) / 1000 < 0.5 * (PERIOD[dec.submode] || 15)) return;
    this.dupe.set(key, now);
    for (const [k, t] of this.dupe) if (now - t > 120000) this.dupe.delete(k);

    const offset = Math.trunc(dec.freq);
    const lowConfidence = dec.quality < 0.17;
    this.h.onRawDecode({ t: now, dial, offset, snr: dec.snr, dt: dec.dt, submode: dec.submode, frame: dec.frame, bits: dec.bits, text: dt.message, lowConfidence });

    // band activity (follow small drifts)
    if (!this.bandActivity.has(offset)) {
      const range = RX_THRESHOLD[dec.submode] || 10;
      for (let o = offset - range; o <= offset + range; o++) {
        if (!this.bandActivity.has(o)) continue;
        this.bandActivity.set(offset, this.bandActivity.get(o)); this.bandActivity.delete(o); break;
      }
    }
    const d = { isLowConfidence: lowConfidence, isCompound, isDirected, bits: dec.bits, dial, offset, text: dt.message,
      utc: now, snr: dec.snr, isBuffered: false, submode: dec.submode, tdrift: dec.dt, isFirst: dt.isFirst, isLast: dt.isLast };
    if ((d.bits & V.TX.First) && this.hasBuffer(dec.submode, offset, true) !== null) this.messageBuffer.delete(offset);
    if (this.hasBuffer(dec.submode, offset, true) !== null && !isCompound && !isDirected) {
      d.isBuffered = true;
      this.bufferFor(offset).msgs.push(d);
    }
    this.rxActivityQueue.push(d);
    if (!this.bandActivity.has(offset)) this.bandActivity.set(offset, []);
    const ba = this.bandActivity.get(offset);
    ba.push(d);
    while (ba.length > 10) ba.shift();

    if (isCompound && !isDirected) {
      const cd = { call: dt.compound, grid: dt.extra.trim(), snr: dec.snr, dial, offset, utc: now, bits: dec.bits, submode: dec.submode, tdrift: dec.dt };
      const base = { from: cd.call, snr: cd.snr, bits: cd.bits, grid: cd.grid, dial, offset, utc: now, tdrift: cd.tdrift, submode: cd.submode, text: '', extra: '' };
      if (dt.isHeartbeat) {
        if (dt.isAlt) {
          cd.cqTimestamp = now;
          this.rxCommandQueue.push(Object.assign({}, base, { to: '@ALLCALL', cmd: ' CQ', text: dt.message }));
          this.h.notify('cq', { call: cd.call, grid: cd.grid });
        } else {
          this.rxCommandQueue.push(Object.assign({}, base, { to: '@HB', cmd: ' HEARTBEAT' }));
          this.h.notify('hb', { call: cd.call, grid: cd.grid });
        }
      } else {
        this.hasBuffer(cd.submode, offset, true);
        this.bufferFor(offset).compound.push(cd);
      }
    }

    if (isDirected) {
      const p = dt.directed;
      const cmd = { from: p[0], to: p[1], cmd: p[2], dial, offset, snr: dec.snr, utc: now, bits: dec.bits,
        extra: p.length > 2 ? p.slice(3).join(' ') : '', submode: dec.submode, tdrift: dec.dt, text: '', grid: '', relayPath: '' };
      if ((V.isCommandBuffered(cmd.cmd) && !(cmd.bits & V.TX.Last)) || cmd.from === '<....>' || cmd.to === '<....>') {
        if (cmd.from !== '<....>' && cmd.to !== '<....>') {
          this.logCallActivity({ call: cmd.from, bits: cmd.bits, snr: cmd.snr, dial, offset, utc: now,
            ackTimestamp: this.toMe(cmd.to) ? now : null, tdrift: cmd.tdrift, submode: cmd.submode }, false);
          this.logHeardGraph(cmd.from, cmd.to);
        }
        this.hasBuffer(cmd.submode, offset, true);
        const b = this.bufferFor(offset);
        b.cmd = cmd; b.msgs = [];
      } else {
        this.rxCommandQueue.push(cmd);
      }
    }
  }

  // Run after each decode batch and once a second.
  process() {
    this.processRxActivity();
    this.processIdleActivity();
    this.processCompoundActivity();
    this.processBufferedActivity();
    this.processCommandActivity();
    this.processSpots();
  }

  processIdleActivity() {
    const now = Date.now();
    const mfi = '……';
    for (const [offset, act] of this.bandActivity) {
      if (!act.length) continue;
      const last = act[act.length - 1];
      if (last.bits & V.TX.Last) continue;
      if (last.text === mfi) continue;
      if ((now - last.utc) / 1000 < (PERIOD[last.submode] || 15) * 1.5) continue;
      const d = { text: mfi, utc: last.utc, snr: last.snr, tdrift: last.tdrift, dial: last.dial, offset: last.offset, submode: last.submode, bits: 0, isIdle: true };
      const bo = this.hasBuffer(d.submode, offset, false);
      if (bo !== null) this.messageBuffer.get(bo).msgs.push(d);
      this.rxActivityQueue.push(d);
      act.push(d);
    }
  }

  processRxActivity() {
    const s = this.h.settings();
    const freqOffset = s.offsetHz;
    while (this.rxActivityQueue.length) {
      const d = this.rxActivityQueue.shift();
      let shouldDisplay = Math.abs(d.offset - freqOffset) <= (RX_THRESHOLD[d.submode] || 10);
      const prev = this.hasBuffer(d.submode, d.offset, false);
      const pb = prev !== null ? this.messageBuffer.get(prev) : null;
      if (pb && pb.cmd && (this.toMe(pb.cmd.to) || this.isGroupCall(pb.cmd.to))) {
        d.isBuffered = true;
        shouldDisplay = true;
        if (pb.compound.length) {
          const lc = pb.compound[pb.compound.length - 1];
          d.text = `${lc.call}: ${d.text}`;
          d.utc = Math.min(d.utc, lc.utc);
        }
      } else if (d.isDirected && d.text.includes('<....>')) {
        continue;
      } else if (d.isDirected && (d.text.includes(': HB ') || d.text.includes(': @ALLCALL HB'))) {
        continue;
      }
      if ((d.bits & V.TX.First) && !d.isDirected && !d.isCompound) {
        const calls = V.parseCallsigns(d.text);
        if (calls.length) {
          const their = calls[0];
          if (d.text.startsWith(their) && d.text.slice(their.length, their.length + 1) === ':') {
            this.logCallActivity({ call: their, dial: d.dial, offset: d.offset, snr: d.snr, bits: d.bits, tdrift: d.tdrift, utc: d.utc, submode: d.submode }, true);
          }
        }
      }
      if (!shouldDisplay) continue;
      const isFirst = !!(d.bits & V.TX.First), isLast = !!(d.bits & V.TX.Last);
      let text = d.text;
      if (isLast) text = `${V.rstrip(text)} ${s.eot || '♢'} `;
      this.h.onRxText({ offset: d.offset, utc: d.utc, text, isFirst, isLast, snr: d.snr });
    }
  }

  processCompoundActivity() {
    for (const [freq, b] of [...this.messageBuffer]) {
      if (!b.compound.length || !b.cmd) continue;
      const bits = b.cmd.bits;
      const valid = bits === V.TX.JS8Call || (bits & V.TX.First) || (bits & V.TX.Last) || (bits & V.TX.Data);
      if (!valid) continue;
      if (b.cmd.from === '<....>' && b.cmd.to === '<....>' && b.compound.length < 2) continue;
      if ((b.cmd.from === '<....>' || b.cmd.to === '<....>') && b.compound.length < 1) continue;
      if (b.cmd.from === '<....>') {
        const d = b.compound.shift();
        b.cmd.from = d.call; b.cmd.grid = d.grid; b.cmd.isCompound = true;
        b.cmd.utc = Math.min(b.cmd.utc, d.utc);
        if (d.bits & V.TX.Last) b.cmd.bits = d.bits;
      }
      if (b.cmd.to === '<....>') {
        const d = b.compound.shift();
        b.cmd.to = d.call; b.cmd.isCompound = true;
        b.cmd.utc = Math.min(b.cmd.utc, d.utc);
        if (d.bits & V.TX.Last) b.cmd.bits = d.bits;
      }
      if (!(b.cmd.bits & V.TX.Last)) continue;
      let dt = b.cmd.utc;
      for (const c of b.compound) dt = Math.min(dt, c.utc);
      for (const m of b.msgs) dt = Math.min(dt, m.utc);
      b.cmd.utc = dt;
      this.rxCommandQueue.push(b.cmd);
      this.messageBuffer.delete(freq);
    }
  }

  processBufferedActivity() {
    const now = Date.now();
    for (const [freq, b] of [...this.messageBuffer]) {
      let dt = now - 86400000;
      if (b.cmd && b.cmd.utc) dt = Math.max(dt, b.cmd.utc);
      if (b.compound.length) dt = Math.max(dt, b.compound[b.compound.length - 1].utc);
      if (b.msgs.length) dt = Math.max(dt, b.msgs[b.msgs.length - 1].utc);
      if ((now - dt) / 1000 > 60 && b.msgs.length) b.msgs[b.msgs.length - 1].bits |= V.TX.Last;
      if ((now - dt) / 1000 > 90) { this.messageBuffer.delete(freq); continue; }
      if (!b.msgs.length || !b.cmd) continue;
      if (!(b.msgs[b.msgs.length - 1].bits & V.TX.Last)) continue;
      let message = V.rstrip(b.msgs.map((m) => m.text).join(''));
      let valid = false;
      if (V.isCommandBuffered(b.cmd.cmd)) {
        const size = V.isCommandChecksumed(b.cmd.cmd);
        if (size === 32) {
          message = V.lstrip(message);
          const cs = message.slice(-6); message = message.slice(0, Math.max(0, message.length - 7));
          valid = V.checksum32Valid(cs, message);
        } else if (size === 16) {
          message = V.lstrip(message);
          const cs = message.slice(-3); message = message.slice(0, Math.max(0, message.length - 4));
          valid = V.checksum16Valid(cs, message);
        } else valid = true;
      } else valid = true;
      if (valid) {
        b.cmd.bits |= V.TX.Last;
        b.cmd.text = message;
        b.cmd.isBuffered = true;
        this.rxCommandQueue.push(b.cmd);
      }
      this.messageBuffer.delete(freq);
    }
  }

  parseRelayPathCallsigns(from, text) {
    const re = /\s([*]DE[*]|VIA)\s(?<callsign>\b(?<prefix>[A-Z0-9]{1,4}\/)?(?<base>([0-9A-Z])?([0-9A-Z])([0-9])([A-Z])?([A-Z])?([A-Z])?)(?<suffix>\/[A-Z0-9]{1,4})?)\b/g;
    const calls = [];
    let m;
    while ((m = re.exec(text))) calls.unshift(m.groups.callsign);
    calls.unshift(from);
    return calls;
  }

  processCommandActivity() {
    const s = this.h.settings();
    const me = this.mycall();
    const now = Date.now();
    while (this.rxCommandQueue.length) {
      const d = this.rxCommandQueue.shift();
      const isAllCall = this.isAllCall(d.to);
      const isGroupCall = this.isGroupCall(d.to);
      if (d.from === '<....>' || d.to === '<....>') continue;
      if (!V.isCommandAllowed(d.cmd)) continue;
      const toMe = this.toMe(d.to);
      this.logCallActivity({ call: d.from, grid: d.grid, snr: d.snr, dial: d.dial, offset: d.offset, bits: d.bits,
        ackTimestamp: (d.text || '').includes(': ACK') || toMe ? d.utc : null, utc: d.utc, tdrift: d.tdrift, submode: d.submode }, true);
      this.logHeardGraph(d.from, d.to);
      if (d.cmd === ' HEARING') for (const c of V.parseCallsigns(d.text)) this.logHeardGraph(d.from, c);
      if (d.cmd === ' GRID') {
        for (const g of V.parseGrids(d.text)) {
          this.logCallActivity({ bits: d.bits, call: d.from, dial: d.dial, offset: d.offset, grid: g, snr: d.snr, utc: d.utc, tdrift: d.tdrift, submode: d.submode }, true);
        }
      }
      const parts = [`${d.from}: ${d.to}${d.cmd}`];
      if (d.extra) parts.push(d.extra);
      if (d.text) parts.push(d.text);
      let text = parts.join(' ');
      const isLast = !!(d.bits & V.TX.Last);
      if (isLast) text = `${V.rstrip(text)} ${s.eot || '♢'} `;
      this.h.onDirected({ from: d.from, to: d.to, cmd: d.cmd, extra: d.extra, text: d.text, display: text, snr: d.snr, offset: d.offset, dial: d.dial, utc: d.utc, toMe, isAllCall, isGroupCall, submode: d.submode });

      if (isAllCall && s.avoidAllcall && d.cmd !== ' CQ' && d.cmd !== ' HB' && d.cmd !== ' HEARTBEAT') continue;
      if (!isAllCall && !toMe && !isGroupCall) continue;
      if (!isAllCall) this.h.notify('directed', { from: d.from, text });
      const wl = (s.autoWhitelist || []).map((x) => x.toUpperCase());
      if (wl.length && !(wl.includes(d.from) || wl.includes(baseCall(d.from)))) continue;
      const bl = (s.autoBlacklist || []).map((x) => x.toUpperCase());
      if (bl.length && (bl.includes(d.from) || bl.includes(baseCall(d.from)))) continue;
      if (isAllCall && this.allcallCache.has(d.from) && (now - this.allcallCache.get(d.from)) / 60000 < 15) continue;
      if (V.isCommandAutoreply(d.cmd) && d.relayPath && !d.cmd.startsWith(' MSG') && !d.cmd.startsWith(' QUERY')) d.from = d.relayPath;

      let reply = '';
      let callback = null;
      const priority = PRIORITY.Normal;
      if (d.cmd === ' SNR?' && !isAllCall) {
        reply = `${d.from} SNR ${V.formatSNR(d.snr)}`;
      } else if (d.cmd === ' INFO?' && !isAllCall) {
        if (!s.info) continue;
        reply = `${d.from} INFO ${this.h.macros(s.info)}`;
      } else if (d.cmd === ' STATUS?' && !isAllCall) {
        if (!s.status) continue;
        reply = `${d.from} STATUS ${this.h.macros(s.status)}`;
      } else if (d.cmd === ' GRID?' && !isAllCall) {
        const grid = this.h.myGrid();
        if (!grid) continue;
        reply = `${d.from} GRID ${grid}`;
      } else if (d.cmd === ' HEARING?' && !isAllCall) {
        const calls = [...this.callActivity.keys()].sort((a, b) => this.callActivity.get(b).utc - this.callActivity.get(a).utc);
        const aging = s.callsignAgingMin || 0;
        const lines = [];
        for (const c of calls) {
          if (lines.length >= 4) break;
          if (c === d.from) continue;
          const cd = this.callActivity.get(c);
          if (aging && (now - cd.utc) / 60000 >= aging) continue;
          lines.push(cd.call);
        }
        lines.unshift(`${d.from} HEARING`);
        reply = lines.join(' ');
      } else if (d.cmd === '>' && !isAllCall && !s.relayOff) {
        const re = /^(?<callsign>\b(?<prefix>[A-Z0-9]{1,4}\/)?(?<base>([0-9A-Z])?([0-9A-Z])([0-9])([A-Z])?([A-Z])?([A-Z])?)(?<suffix>\/[A-Z0-9]{1,4})?(?<type>[> ]))\b/;
        let t = d.text || '';
        const m = re.exec(t);
        if (m && !isGroupCall) {
          if (m.groups.type !== '>') { const i = m.index + m[0].length - 1; t = t.slice(0, i) + '>' + t.slice(i + 1); }
          reply = `${t} *DE* ${d.from}`;
        } else if (!t.startsWith('ACK')) {
          const calls = this.parseRelayPathCallsigns(d.from, t);
          for (const c of calls) this.logCallActivity({ call: c, snr: -64, dial: d.dial, offset: d.offset, through: d.from, utc: Date.now(), tdrift: d.tdrift, submode: d.submode }, false);
          d.relayPath = calls.join('>');
          this.h.onRelayPath(calls);
          reply = `${d.relayPath} ACK`;
          const relayed = t.split(' ');
          if (relayed.length) {
            let first = relayed[0];
            let valid = V.isCommandAllowed(first);
            if (!valid) { first = ' ' + first; valid = V.isCommandAllowed(first); if (valid) relayed.shift(); }
            if (relayed.length) {
              if (first === ' MSG') {
                const second = relayed[0];
                if (second === 'TO:') { first = ' MSG TO:'; relayed.shift(); } else if (second.startsWith('TO:')) { first = ' MSG TO:'; relayed[0] = second.slice(3); }
              } else if (first === ' QUERY') {
                const second = relayed[0];
                if (second === 'MSGS' || second === 'MSGS?') { first = ' QUERY MSGS'; relayed.shift(); } else if (second === 'CALL') { first = ' QUERY CALL'; relayed.shift(); }
              }
            }
            if (V.isCommandAllowed(first) && V.isCommandAutoreply(first)) {
              this.rxCommandQueue.unshift({ bits: d.bits, cmd: first, dial: d.dial, offset: d.offset, from: d.from, relayPath: d.relayPath,
                text: relayed.join(' '), to: d.to, utc: d.utc, snr: d.snr, tdrift: d.tdrift, submode: d.submode, extra: '', grid: '' });
              continue;
            }
          }
        }
      } else if (d.cmd === ' MSG TO:' && !isAllCall && !s.relayOff) {
        const segs = (d.text || '').split(' ');
        if (!segs.length) continue;
        const to = segs.shift();
        const t = segs.join(' ').trim();
        const calls = this.parseRelayPathCallsigns(d.from, t);
        d.relayPath = calls.join('>');
        this.h.inboxAdd('STORE', { FROM: d.from, TO: baseCall(to) || to, TEXT: t, PATH: d.relayPath, GRID: d.grid, EXTRA: d.extra, SNR: d.snr, DIAL: d.dial, OFFSET: d.offset, UTC: d.utc, SUBMODE: d.submode, CMD: d.cmd });
        reply = `${calls.length > 1 ? d.relayPath : d.from} ACK`;
      } else if (d.cmd === ' AGN?' && !isAllCall && !isGroupCall && this.h.lastTxMessage()) {
        reply = V.rstrip(this.h.lastTxMessage());
      } else if ((d.cmd === ' HB' || d.cmd === ' HEARTBEAT') && s.heartbeat.enabled && s.autoreply && s.heartbeat.ack) {
        if (this.messageBuffer.size) continue;
        if (s.heartbeat.qsoPause && s.selectedCall) continue;
        const hbl = (s.heartbeat.blacklist || []).map((x) => x.toUpperCase());
        if (hbl.includes(d.from) || hbl.includes(baseCall(d.from))) continue;
        let extra = '';
        let mid = this.h.inboxNextIdFor(d.from);
        if (mid === -1 && isGroupCall) mid = this.h.inboxNextGroupIdFor(d.to, d.from);
        if (mid !== -1) extra = `MSG ID ${mid}`;
        this.h.sendHeartbeatAck(d.from, d.snr, extra);
        if (isAllCall) this.allcallCache.set(d.from, now);
        continue;
      } else if (d.cmd === ' HEARTBEAT SNR') {
        if (toMe) this.h.onHeardMe(d.from, 'hb-ack', d);
        continue;
      } else if (d.cmd === ' CQ') {
        continue;
      } else if (d.cmd === ' MSG' && !isAllCall) {
        const t = d.text || '';
        const calls = this.parseRelayPathCallsigns(d.from, t);
        d.relayPath = calls.join('>');
        this.h.inboxAdd('UNREAD', { FROM: d.from, TO: d.to, TEXT: t, PATH: d.relayPath, GRID: d.grid, EXTRA: d.extra, SNR: d.snr, DIAL: d.dial, OFFSET: d.offset, UTC: d.utc, SUBMODE: d.submode, CMD: ' MSG ' });
        this.h.notify('inbox', { from: d.from, text: t });
        reply = `${calls.length > 1 ? d.relayPath : d.from} ACK`;
      } else if (d.cmd === ' ACK' && !isAllCall) {
        if (toMe) this.h.onHeardMe(d.from, 'ack', d);
        this.h.notify('ack', { from: d.from });
        continue;
      } else if (d.cmd === ' CMD' && !isAllCall) {
        continue;
      } else if (d.cmd === ' QUERY' && !isAllCall) {
        let who = d.from, replyPath = d.from;
        if ((d.relayPath || '').includes('>')) { const p = d.relayPath.split('>'); who = p[p.length - 1]; replyPath = d.relayPath; }
        const segs = (d.text || '').split(' ');
        if (!segs.length) continue;
        const c = segs.shift();
        if (c === 'MSG' && segs.length) {
          const mid = parseInt(segs[0], 10);
          if (!Number.isFinite(mid)) continue;
          const msg = this.h.inboxGet(mid);
          if (!msg) continue;
          const from = String(msg.params.FROM || '').trim(), to = String(msg.params.TO || '').trim();
          const isGroupMsg = to.startsWith('@');
          if (!isGroupMsg && to !== who && to !== baseCall(who)) continue;
          const mt = String(msg.params.TEXT || '').trim();
          if (!mt) continue;
          callback = isGroupMsg ? () => this.h.inboxMarkGroupDelivered(mid, who) : () => this.h.inboxMarkDelivered(mid);
          reply = `${replyPath} MSG ${mt} FROM ${from}`;
        }
      } else if (d.cmd === ' QUERY MSGS' && s.autoreply) {
        let who = d.from, replyPath = d.from;
        if ((d.relayPath || '').includes('>')) { const p = d.relayPath.split('>'); who = p[p.length - 1]; replyPath = d.relayPath; }
        let mid = this.h.inboxNextIdFor(who);
        if (mid === -1 && isGroupCall) mid = this.h.inboxNextGroupIdFor(d.to, d.from);
        if (mid !== -1) reply = `${replyPath} YES MSG ID ${mid}`;
        if (!isAllCall && !reply) reply = `${replyPath} NO`;
      } else if (d.cmd === ' QUERY CALL' && s.autoreply) {
        let replyPath = d.from;
        if ((d.relayPath || '').includes('>')) replyPath = d.relayPath;
        const who = d.text || '';
        if (!who) continue;
        const calls = V.parseCallsigns(who);
        if (!calls.length) continue;
        const aging = s.callsignAgingMin || 0;
        const bc = calls[0];
        const replies = [];
        for (const cd of this.callActivity.values()) {
          if (aging && (now - cd.utc) / 60000 >= aging) continue;
          if (bc === cd.call || bc === baseCall(cd.call)) { replies.push(`${V.formatSNR(cd.snr)} (${since(cd.utc)})`.trim()); break; }
        }
        if (replies.length) replies.unshift(`${replyPath} YES`);
        reply = replies.join(' ');
        if (reply && isAllCall) this.allcallCache.set(d.from, now);
      }

      if (!reply) continue;
      if (!s.autoreply && isAllCall) continue;
      if (this.hasBufferToMe()) continue;
      if (isAllCall) this.allcallCache.set(d.from, now);
      this.h.reply(priority, reply, callback);
    }
  }

  hasBufferToMe() {
    for (const b of this.messageBuffer.values()) if (b.cmd && b.cmd.utc && this.toMe(b.cmd.to)) return true;
    return false;
  }

  processSpots() {
    while (this.rxCallQueue.length) {
      const d = this.rxCallQueue.shift();
      if (!d.call) continue;
      this.h.spot(d);
    }
  }

  clearActivity() {
    this.bandActivity.clear(); this.callActivity.clear(); this.messageBuffer.clear();
    this.rxActivityQueue = []; this.rxCommandQueue = []; this.heardOut.clear(); this.heardIn.clear();
  }
}

function since(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

module.exports = { Protocol, RX_THRESHOLD, PERIOD, PRIORITY, baseCall };
