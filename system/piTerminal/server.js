// Terminal (Linux / Raspberry Pi only) - a real shell on the Pi in the
// browser, the same as SSHing in: a login bash as the user Ke5ucy's Allmap runs as
// (sudo asks for that user's password as usual). No separate password here.
//
// Each browser connection (a WebSocket at /api/system/piTerminal/ws) gets its
// own shell through pty-helper.py; closing the panel/page ends that shell.
// Messages from the browser are JSON: {type:'in', data} keystrokes,
// {type:'resize', cols, rows}. Shell output goes back as binary frames.

const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const router = express.Router();
const moduleslog = require('../../moduleslog');

const HELPER = path.join(__dirname, 'pty-helper.py');
const WS_PATH = '/api/system/piTerminal/ws';
let open = 0;

router.get('/info', (req, res) => res.json({ sessions: open }));

function attach(server) {
  const { WebSocketServer } = require('ws');
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== WS_PATH) return; // not ours - other handlers may want it
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws, req) => {
    const q = new URL(req.url, 'http://x').searchParams;
    const cols = Math.max(20, Math.min(500, parseInt(q.get('cols'), 10) || 80));
    const rows = Math.max(5, Math.min(200, parseInt(q.get('rows'), 10) || 24));
    const proc = spawn('python3', [HELPER, String(cols), String(rows)], { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    open++;
    const who = req.socket.remoteAddress;
    moduleslog.log('piTerminal', 'config', `Terminal opened from ${who}`);
    proc.stdout.on('data', (d) => { if (ws.readyState === 1) ws.send(d); });
    proc.stderr.on('data', (d) => { if (ws.readyState === 1) ws.send(d); });
    proc.on('error', (e) => { if (ws.readyState === 1) ws.send(Buffer.from(`\r\n[terminal failed to start: ${e.message}]\r\n`)); ws.close(); });
    proc.on('close', () => {
      open--;
      moduleslog.log('piTerminal', 'config', `Terminal closed (${who})`);
      if (ws.readyState === 1) { ws.send(Buffer.from('\r\n[shell ended]\r\n')); ws.close(); }
    });
    proc.stdin.on('error', () => {});
    proc.stdio[3].on('error', () => {});
    ws.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (_) { return; }
      if (m.type === 'in' && typeof m.data === 'string') proc.stdin.write(m.data);
      else if (m.type === 'resize') {
        const c = parseInt(m.cols, 10), r = parseInt(m.rows, 10);
        if (c > 0 && r > 0) proc.stdio[3].write(`${r} ${c}\n`);
      }
    });
    ws.on('close', () => { try { proc.stdin.end(); proc.kill('SIGHUP'); } catch (_) {} });
  });
}

module.exports = router;
module.exports.attach = attach;
