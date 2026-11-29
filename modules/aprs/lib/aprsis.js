// APRS-IS client (the internet APRS network). Plain TCP, one line per packet
// in TNC2 form; lines starting with "#" are server comments. Login:
//   user CALL pass PASSCODE vers SOFTWARE VERSION filter FILTER
// A valid passcode (computed from the callsign) is needed to SEND; with
// passcode -1 the connection is receive-only.
'use strict';

const net = require('net');

class AprsIs {
  // opts: host, port, call, passcode, filter, software, version,
  //       onPacket(line), onStatus({ connected, verified, server, error })
  constructor(opts) {
    this.o = opts;
    this.sock = null; this.buf = ''; this.verified = false; this.connected = false;
    this.server = ''; this.error = ''; this.stopped = true;
    this.retryMs = 10000; this.retryTimer = null; this.idleTimer = null;
  }
  status() { return { connected: this.connected, verified: this.verified, server: this.server, error: this.error }; }
  emit() { if (this.o.onStatus) this.o.onStatus(this.status()); }

  start() {
    this.stopped = false;
    if (!this.sock) this.connect();
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer); clearTimeout(this.idleTimer);
    if (this.sock) { try { this.sock.destroy(); } catch (_) {} }
    this.sock = null; this.connected = false; this.verified = false; this.server = '';
    this.emit();
  }
  setFilter(filter) {
    this.o.filter = filter;
    if (this.connected) this.write(`#filter ${filter}`);
  }

  connect() {
    clearTimeout(this.retryTimer);
    const { host, port } = this.o;
    const sock = net.createConnection({ host, port });
    this.sock = sock; this.buf = '';
    sock.setEncoding('latin1');
    sock.setKeepAlive(true, 60000);
    sock.on('connect', () => {
      this.connected = true; this.error = ''; this.retryMs = 10000;
      this.write(`user ${this.o.call} pass ${this.o.passcode} vers ${this.o.software} ${this.o.version}${this.o.filter ? ' filter ' + this.o.filter : ''}`);
      this.emit();
      this.kick();
    });
    sock.on('data', (d) => {
      this.kick();
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        if (line[0] === '#') {
          const m = /^# logresp \S+ (verified|unverified)(?:, server (\S+))?/.exec(line);
          if (m) { this.verified = m[1] === 'verified'; this.server = m[2] || this.server; this.emit(); }
          else if (!this.server) { const s = /^# (\S+ \S+)/.exec(line); if (s) this.server = s[1]; }
          continue;
        }
        if (this.o.onPacket) this.o.onPacket(line);
      }
      if (this.buf.length > 8192) this.buf = '';
    });
    const down = (err) => {
      if (this.sock !== sock) return;
      this.sock = null; this.connected = false; this.verified = false;
      if (err) this.error = err.message || String(err);
      clearTimeout(this.idleTimer);
      this.emit();
      if (!this.stopped) {
        this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 300000);
      }
    };
    sock.on('error', (e) => down(e));
    sock.on('close', () => down(null));
  }

  // The servers send a "#" comment about every 20 s; 2 minutes of silence = dead link.
  kick() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.error = 'no data from server for 2 minutes';
      if (this.sock) this.sock.destroy();
    }, 120000);
  }

  write(line) {
    if (!this.sock || !this.connected) return false;
    this.sock.write(line + '\r\n', 'latin1');
    return true;
  }
  // Sends a TNC2 packet; only allowed once the server has verified the login.
  send(tnc2) {
    if (!this.verified) return false;
    return this.write(tnc2);
  }
}

module.exports = { AprsIs };
