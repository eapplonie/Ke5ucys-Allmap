// Terminal panel - xterm.js in the page, a WebSocket to the Pi's shell.
(function () {
  var BASE = '/modules/piTerminal/lib/';
  var $ = function (id) { return document.getElementById(id); };
  var term = null, fit = null, ws = null;

  function loadCss(href) { var l = document.createElement('link'); l.rel = 'stylesheet'; l.href = href; document.head.appendChild(l); }
  function loadJs(src) {
    return new Promise(function (res, rej) { var s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.body.appendChild(s); });
  }
  function state(t, color) { $('ptState').textContent = t; $('ptState').style.color = color || 'var(--dim)'; }

  function sendSize() {
    if (ws && ws.readyState === 1 && term) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
  }
  function refit() {
    var panel = $('piTerminalPanel');
    if (!term || !fit || !panel || panel.style.display === 'none' || panel.classList.contains('collapsed')) return;
    try { fit.fit(); } catch (_) {}
    sendSize();
  }

  function connect() {
    if (ws) { try { ws.close(); } catch (_) {} }
    term.reset();
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/api/system/piTerminal/ws?cols=' + term.cols + '&rows=' + term.rows);
    ws.binaryType = 'arraybuffer';
    state('connecting...');
    ws.onopen = function () { state('connected - ' + location.hostname, '#6effb0'); term.focus(); sendSize(); };
    ws.onmessage = function (e) { term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data)); };
    ws.onclose = function () { state('shell closed - press New shell', '#ffcf6e'); };
    ws.onerror = function () { state('connection failed', '#ff9a9a'); };
  }

  loadCss(BASE + 'xterm.css');
  loadJs(BASE + 'xterm.js').then(function () { return loadJs(BASE + 'addon-fit.js'); }).then(function () {
    term = new window.Terminal({
      fontSize: 13, fontFamily: 'Consolas, "DejaVu Sans Mono", Menlo, monospace', cursorBlink: true, scrollback: 5000,
      theme: { background: '#05090e', foreground: '#cde0e8', cursor: '#66ccff', selectionBackground: '#3a5a78' }
    });
    fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('ptTerm'));
    try { fit.fit(); } catch (_) {}
    term.onData(function (d) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'in', data: d })); });
    // Keep keys typed in the terminal from reaching the map page's own shortcuts.
    $('ptTerm').addEventListener('keydown', function (e) { e.stopPropagation(); });
    if (window.ResizeObserver) new ResizeObserver(refit).observe($('ptTerm'));
    window.addEventListener('resize', refit);
    $('ptReconnect').addEventListener('click', connect);
    $('ptTerm').addEventListener('mousedown', function () { term.focus(); });
    connect();
  }).catch(function () { state('could not load the terminal files', '#ff9a9a'); });
})();
