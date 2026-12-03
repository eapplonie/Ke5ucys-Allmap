// JS8 panel + map layer. All settings live server-side (modules/js8/data/
// settings.json); every control saves as soon as it changes.
(function () {
  var API = '/api/modules/js8';
  var $ = function (id) { return document.getElementById(id); };
  var panel = $('js8Panel');
  if (!panel) return;

  var settings = null, status = null, freqs = [];
  var calls = [], selected = '', sortKey = 'utc', sortDir = -1;

  function api(method, url, body) {
    return fetch(API + url, {
      method: method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        if (!r.ok) throw new Error(b.error || ('HTTP ' + r.status));
        return b;
      });
    });
  }
  function save(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; renderSummaries(); return s; }); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ago(t) {
    if (!t) return '';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.round(s / 60) + 'm';
    return Math.round(s / 3600) + 'h';
  }
  function hms(t) { var d = new Date(t); return ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2) + ':' + ('0' + d.getUTCSeconds()).slice(-2); }
  function snrStr(n) { return (n >= 0 ? '+' : '') + n; }
  function flash(id, msg, ok) { var el = $(id); if (!el) return; el.textContent = msg; el.style.color = ok ? '#6effb0' : ''; setTimeout(function () { if (el.textContent === msg) el.textContent = ''; }, 7000); }

  // ---------- sections (open/closed remembered server-side) ----------
  Array.prototype.forEach.call(panel.querySelectorAll('.jSec'), function (sec) {
    var head = sec.querySelector('.jSecHead');
    var arrow = head.querySelector('.collapseArrow');
    head.addEventListener('click', function () {
      var closed = !sec.classList.contains('closed');
      sec.classList.toggle('closed', closed);
      arrow.innerHTML = closed ? '&#9654;' : '&#9660;';
      var ui = {}; ui[sec.dataset.sec] = closed;
      save({ ui: ui });
    });
  });
  function applySections() {
    Array.prototype.forEach.call(panel.querySelectorAll('.jSec'), function (sec) {
      var v = (settings.ui || {})[sec.dataset.sec];
      if (v === undefined) return;
      sec.classList.toggle('closed', !!v);
      sec.querySelector('.collapseArrow').innerHTML = v ? '&#9654;' : '&#9660;';
    });
  }

  // ---------- bands ----------
  function renderBands() {
    var box = $('j8Bands'); box.innerHTML = '';
    freqs.forEach(function (f) {
      var b = document.createElement('button');
      b.className = 'jBtn sm' + (settings && Math.abs(settings.dialHz - f.hz) < 500 ? ' on' : '');
      b.textContent = f.band + ' ' + (f.hz / 1e6).toFixed(3);
      b.addEventListener('click', function () { tune(f.hz); });
      box.appendChild(b);
    });
    var sb = $('j8SchedBand');
    sb.innerHTML = freqs.map(function (f) { return '<option value="' + f.hz + '">' + f.band + ' ' + (f.hz / 1e6).toFixed(3) + '</option>'; }).join('');
  }
  function tune(hz) {
    $('j8BandErr').textContent = 'tuning...'; $('j8BandErr').style.color = '';
    api('POST', '/band', { hz: hz }).then(function (r) {
      settings.dialHz = hz; renderBands(); $('j8Dial').value = (hz / 1e6).toFixed(3);
      flash('j8BandErr', r.summary, true);
    }).catch(function (e) { flash('j8BandErr', e.message); });
  }
  $('j8Tune').addEventListener('click', function () { tune(Math.round(Number($('j8Dial').value) * 1e6)); });
  $('j8Dial').addEventListener('change', function () { save({ dialHz: Math.round(Number($('j8Dial').value) * 1e6) }).then(renderBands); });
  $('j8Offset').addEventListener('change', function () { setOffset(Number($('j8Offset').value)); });
  $('j8Speed').addEventListener('change', function () { save({ txSpeed: $('j8Speed').value }); });
  function setOffset(hz) {
    hz = Math.max(200, Math.min(3000, Math.round(hz)));
    api('POST', '/select', { call: selected, offset: hz }).then(function (r) { settings.offsetHz = r.offsetHz; $('j8Offset').value = r.offsetHz; drawOffsetMarker(); });
  }

  // ---------- waterfall ----------
  var wfCanvas = $('j8WfCanvas'), wfCtx = wfCanvas.getContext('2d'), wfSeq = 0;
  var marker = document.createElement('div');
  marker.style.cssText = 'position:absolute; top:0; bottom:0; width:2px; background:rgba(255,80,80,0.8); pointer-events:none;';
  $('j8Wf').appendChild(marker);
  var bandMark = document.createElement('div');
  bandMark.style.cssText = 'position:absolute; top:0; height:6px; background:rgba(255,80,80,0.35); pointer-events:none;';
  $('j8Wf').appendChild(bandMark);
  function drawOffsetMarker() {
    if (!settings) return;
    var pct = settings.offsetHz / 3000 * 100;
    marker.style.left = pct + '%';
    var bw = { normal: 50, fast: 80, turbo: 160, slow: 25 }[settings.txSpeed] || 50;
    bandMark.style.left = pct + '%'; bandMark.style.width = (bw / 3000 * 100) + '%';
  }
  var palette = (function () {
    var p = [];
    for (var i = 0; i < 256; i++) {
      var t = i / 255, r, g, b;
      if (t < 0.25) { r = 0; g = 0; b = Math.round(60 + t * 4 * 140); }
      else if (t < 0.5) { r = 0; g = Math.round((t - 0.25) * 4 * 255); b = 200; }
      else if (t < 0.75) { r = Math.round((t - 0.5) * 4 * 255); g = 255; b = Math.round(200 - (t - 0.5) * 4 * 200); }
      else { r = 255; g = Math.round(255 - (t - 0.75) * 4 * 200); b = 0; }
      p.push([r, g, b]);
    }
    return p;
  })();
  $('j8Wf').addEventListener('click', function (e) {
    var rc = this.getBoundingClientRect();
    setOffset((e.clientX - rc.left) / rc.width * 3000);
  });
  function pollWaterfall() {
    if ($('j8Wf').offsetParent === null) return; // section closed / panel hidden
    api('GET', '/waterfall?since=' + wfSeq).then(function (r) {
      if (wfSeq === 0 || r.seq < wfSeq) wfSeq = Math.max(0, r.seq - r.rows.length);
      var rows = r.rows; wfSeq = r.seq;
      if (!rows.length) return;
      var n = Math.min(rows.length, wfCanvas.height);
      wfCtx.drawImage(wfCanvas, 0, n);
      var img = wfCtx.createImageData(wfCanvas.width, n);
      for (var k = 0; k < n; k++) {
        var bin = atob(rows[rows.length - 1 - k]);
        for (var x = 0; x < wfCanvas.width && x < bin.length; x++) {
          var c = palette[bin.charCodeAt(x)], o = (k * wfCanvas.width + x) * 4;
          img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
        }
      }
      wfCtx.putImageData(img, 0, 0);
    }).catch(function () {});
  }

  // ---------- band activity ----------
  function pollActivity() {
    if ($('j8Act').offsetParent === null) return;
    api('GET', '/activity?ageMin=' + ((settings && settings.display.stationAgeMin) || 15)).then(function (list) {
      $('j8Act').innerHTML = list.map(function (a) {
        var near = settings && Math.abs(a.offset - settings.offsetHz) <= 10;
        return '<div class="jRow' + (near ? ' sel' : '') + '"' + hlStyle(hlColor(a.text, a.call)) + ' data-o="' + a.offset + '" data-c="' + esc(a.call || '') + '" title="Click: move your offset here. Right-click: message ' + esc(a.call || 'this station') + '"><span class="o">' + a.offset + '</span><span class="t">' + ago(a.utc) + '</span><span class="n">' + snrStr(a.snr) + '</span><span class="x">' + esc(a.text) + '</span></div>';
      }).join('') || '<div class="jNote" style="padding:4px;">Nothing heard yet.</div>';
      $('j8SumAct').textContent = list.length + ' signal' + (list.length === 1 ? '' : 's');
    }).catch(function () {});
  }
  $('j8ClearAct').addEventListener('click', function () {
    $('j8Act').innerHTML = '<div class="jNote" style="padding:4px;">Nothing heard yet.</div>'; $('j8SumAct').textContent = '';
    api('POST', '/clear', { what: 'band' }).then(pollActivity).catch(function () {});
  });
  $('j8Act').addEventListener('contextmenu', function (e) {
    var row = e.target.closest('.jRow'); if (!row) return;
    e.preventDefault();
    if (row.dataset.c) showCallMenu(e.clientX, e.clientY, row.dataset.c);
    else { openSendSection(); flash('j8SendErr', 'no callsign heard at ' + row.dataset.o + ' Hz yet'); }
  });
  $('j8Act').addEventListener('click', function (e) {
    var row = e.target.closest('.jRow'); if (!row) return;
    setOffset(Number(row.dataset.o));
  });

  // ---------- band activity highlights: my call + stations picked here ----------
  function hasCall(text, call, c) {
    if (!c) return false;
    if (call && String(call).toUpperCase() === c) return true;
    var t = String(text || '').toUpperCase(), i = -1;
    while ((i = t.indexOf(c, i + 1)) !== -1) {
      if (!/[A-Z0-9]/.test(t.charAt(i - 1)) && !/[A-Z0-9]/.test(t.charAt(i + c.length))) return true;
    }
    return false;
  }
  function hlColor(text, call) {
    var h = settings && settings.highlight; if (!h) return '';
    var me = String(settings.callsign || '').toUpperCase().trim();
    if (h.myCall && me && hasCall(text, call, me)) return h.myColor;
    var st = h.stations || [];
    for (var i = 0; i < st.length; i++) if (hasCall(text, call, st[i].call)) return st[i].color;
    return '';
  }
  function hlStyle(color) { return color ? ' style="background:' + color + '40; box-shadow:inset 3px 0 0 ' + color + ';"' : ''; }
  function renderHl() {
    var h = (settings && settings.highlight) || { stations: [] };
    $('j8HlMe').checked = !!h.myCall; $('j8HlMeColor').value = h.myColor || '#ff5050';
    $('j8HlList').innerHTML = (h.stations || []).map(function (s, i) {
      return '<span class="jHlTag" style="border-color:' + s.color + '; background:' + s.color + '30;"><input type="color" value="' + s.color + '" data-i="' + i + '" title="Change color">' +
        esc(s.call) + ' <b data-x="' + i + '" title="Remove">&times;</b></span>';
    }).join('');
  }
  function saveHl(patch) {
    return save({ highlight: patch }).then(function () { renderHl(); pollActivity(); }).catch(function (e) { flash('j8SendErr', e.message); });
  }
  function stationsCopy() { return ((settings.highlight || {}).stations || []).map(function (s) { return { call: s.call, color: s.color }; }); }
  $('j8HlMe').addEventListener('change', function () { saveHl({ myCall: this.checked }); });
  $('j8HlMeColor').addEventListener('change', function () { saveHl({ myColor: this.value }); });
  function addHl() {
    var call = $('j8HlCall').value.toUpperCase().replace(/[^A-Z0-9/]/g, ''); if (!call) return;
    var st = stationsCopy().filter(function (s) { return s.call !== call; });
    st.push({ call: call, color: $('j8HlColor').value });
    $('j8HlCall').value = '';
    saveHl({ stations: st });
  }
  $('j8HlAdd').addEventListener('click', addHl);
  $('j8HlCall').addEventListener('keydown', function (e) { if (e.key === 'Enter') addHl(); });
  $('j8HlList').addEventListener('change', function (e) {
    if (e.target.dataset.i === undefined) return;
    var st = stationsCopy(); st[Number(e.target.dataset.i)].color = e.target.value;
    saveHl({ stations: st });
  });
  $('j8HlList').addEventListener('click', function (e) {
    if (e.target.dataset.x === undefined) return;
    var st = stationsCopy(); st.splice(Number(e.target.dataset.x), 1);
    saveHl({ stations: st });
  });

  // ---------- heard stations ----------
  function myPos() {
    if (!status || !status.myGrid) return null;
    return gridCenter(status.myGrid);
  }
  function distKm(a, b) {
    var R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }
  function renderCalls() {
    var me = myPos();
    calls.forEach(function (c) { c.dist = me && c.pos ? Math.round(distKm(me, c.pos)) : null; });
    var list = calls.slice().sort(function (a, b) {
      var x = a[sortKey], y = b[sortKey];
      if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sortDir;
    });
    $('j8Calls').innerHTML = list.map(function (c) {
      return '<tr data-c="' + esc(c.call) + '" class="' + (c.call === selected ? 'sel' : '') + '"><td>' + esc(c.call) + (c.through ? ' <span style="color:var(--dim)">via ' + esc(c.through) + '</span>' : '') + '</td><td>' + esc(c.grid) +
        '</td><td>' + snrStr(c.snr) + '</td><td>' + ago(c.utc) + '</td><td>' + c.offset + '</td><td>' + (c.dist == null ? '' : c.dist) +
        '</td><td style="color:#ff9a3c">' + (c.heardMe ? ago(c.heardMe) : '') + '</td></tr>';
    }).join('');
    $('j8SumCalls').textContent = calls.length + ' heard';
    $('j8ToList').innerHTML = ['@ALLCALL', '@HB'].concat((settings && settings.groups) || []).concat(calls.map(function (c) { return c.call; }))
      .map(function (c) { return '<option value="' + esc(c) + '">'; }).join('');
  }
  panel.querySelectorAll('table.jTbl th').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.dataset.k;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = (k === 'call' || k === 'grid' || k === 'offset' || k === 'dist') ? 1 : -1; }
      renderCalls();
    });
  });
  $('j8Calls').addEventListener('click', function (e) {
    var tr = e.target.closest('tr'); if (!tr) return;
    selectCall(tr.dataset.c);
  });
  $('j8Calls').addEventListener('contextmenu', function (e) {
    var tr = e.target.closest('tr'); if (!tr) return;
    e.preventDefault();
    showCallMenu(e.clientX, e.clientY, tr.dataset.c);
  });

  // ---------- right-click a station (map or Heard stations): messaging ----------
  // "Send now" items go straight to the transmit queue (the HALT bar counts
  // down to them); the others fill in Send so you can type the rest.
  var SEND_NOW = [['SNR?', 'what is my signal'], ['GRID?', 'your grid'], ['INFO?', ''], ['STATUS?', ''], ['HEARING?', 'who do you hear'],
    ['QUERY MSGS', 'any messages for me'], ['AGN?', 'repeat'], ['ACK', ''], ['RR', ''], ['73', '']];
  var COMPOSE = [['MSG', 'Message...', 'goes in their inbox'], ['MSG TO:', 'Leave a message for someone else...', 'they store and pass it on'],
    ['>', 'Relay through them...', '<call>> <text>'], ['QUERY CALL', 'Did you hear...', 'a call'], ['QUERY MSG', 'Get message by ID...', ''], ['', 'Reply / free text...', 'e.g. answer a CQ']];
  var callMenu = null;
  function closeCallMenu() { if (callMenu) { callMenu.remove(); callMenu = null; } }
  document.addEventListener('mousedown', function (e) { if (callMenu && !callMenu.contains(e.target)) closeCallMenu(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeCallMenu(); });
  function setTo(call) {
    selected = call; $('j8To').value = call;
    api('POST', '/select', { call: call }).catch(function () {});
    renderCalls(); drawStations();
  }
  function openSendSection() {
    var sec = panel.querySelector('.jSec[data-sec="send"]');
    if (sec && sec.classList.contains('closed')) sec.querySelector('.jSecHead').click();
  }
  function showCallMenu(x, y, call) {
    closeCallMenu();
    var c = calls.filter(function (k) { return k.call === call; })[0] || {};
    var m = document.createElement('div'); m.className = 'js8-menu';
    var h = '<div class="mHead">' + esc(call) + ' <span>' + esc(c.grid || '') + (c.snr != null ? ' ' + snrStr(c.snr) + ' dB' : '') + '</span></div>';
    h += '<div class="mGroup">Send now</div>';
    SEND_NOW.forEach(function (it) { h += '<div class="mItem tx" data-now="' + esc(it[0]) + '">' + esc(call + ' ' + it[0]) + (it[1] ? '<small>' + esc(it[1]) + '</small>' : '') + '</div>'; });
    h += '<div class="mGroup">Write</div>';
    COMPOSE.forEach(function (it, i) { h += '<div class="mItem" data-compose="' + i + '">' + esc(it[1]) + (it[2] ? '<small>' + esc(it[2]) + '</small>' : '') + '</div>'; });
    h += '<div class="mGroup">Station</div>';
    h += '<div class="mItem" data-act="select">' + (selected === call ? 'Deselect' : 'Select (put in To)') + '</div>';
    h += '<div class="mItem" data-act="log">Log QSO</div>';
    m.innerHTML = h;
    document.body.appendChild(m);
    var r = m.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
    m.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
    callMenu = m;
    m.addEventListener('click', function (e) {
      var it = e.target.closest('.mItem'); if (!it) return;
      closeCallMenu();
      if (it.dataset.now !== undefined) {
        var text = it.dataset.now;
        api('POST', '/send', { to: call, text: text }).then(function () { rxNote('queued: ' + call + ' ' + text); })
          .catch(function (err) { openSendSection(); flash('j8SendErr', err.message); });
      } else if (it.dataset.compose !== undefined) {
        var cm = COMPOSE[parseInt(it.dataset.compose, 10)];
        setTo(call); openSendSection();
        $('j8Cmd').value = cm[0]; $('j8Text').value = ''; $('j8Text').focus();
      } else if (it.dataset.act === 'select') {
        selectCall(call);
      } else if (it.dataset.act === 'log') {
        api('POST', '/log', { call: call }).then(function () { flash('j8SendErr', 'logged ' + call, true); }).catch(function (err) { flash('j8SendErr', err.message); });
      }
    });
  }
  function selectCall(call) {
    selected = selected === call ? '' : call;
    $('j8To').value = selected;
    api('POST', '/select', { call: selected }).catch(function () {});
    renderCalls(); drawStations();
  }
  function pollCalls() {
    api('GET', '/calls').then(function (list) { calls = list; renderCalls(); drawStations(); }).catch(function () {});
  }

  // ---------- RX text ----------
  var rxSeq = 0;
  function pollRx() {
    api('GET', '/rx?since=' + rxSeq).then(function (r) {
      if (r.seq < rxSeq) rxSeq = 0;
      if (!r.lines.length) { rxSeq = r.seq; return; }
      rxSeq = r.seq;
      var box = $('j8RxText'), atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 5;
      var me = status && status.myCall;
      r.lines.forEach(function (l) {
        var div = document.createElement('span');
        if (me && l.text.indexOf(me) >= 0) div.className = 'me';
        div.innerHTML = (l.isFirst ? '\n<span class="t">' + hms(l.utc) + ' (' + l.offset + ')</span> ' : '') + esc(l.text);
        box.appendChild(div);
      });
      while (box.childNodes.length > 400) box.removeChild(box.firstChild);
      if (atEnd) box.scrollTop = box.scrollHeight;
    }).catch(function () {});
  }
  function rxNote(text, cls) {
    var box = $('j8RxText'), s = document.createElement('span');
    s.className = cls || 'tx'; s.innerHTML = '\n<span class="t">' + hms(Date.now()) + '</span> ' + esc(text);
    box.appendChild(s); box.scrollTop = box.scrollHeight;
  }
  $('j8ClearRx').addEventListener('click', function () { $('j8RxText').innerHTML = ''; api('POST', '/clear', { what: 'rx' }); });

  // ---------- send ----------
  var CMDS = [['', '(free text)'], ['SNR?', 'SNR? - what is my signal'], ['GRID?', 'GRID? - your grid'], ['INFO?', 'INFO?'], ['STATUS?', 'STATUS?'],
    ['HEARING?', 'HEARING? - who do you hear'], ['QUERY MSGS', 'QUERY MSGS - any messages for me'], ['QUERY MSG', 'QUERY MSG <id>'], ['QUERY CALL', 'QUERY CALL <call> - did you hear'],
    ['MSG', 'MSG <text> - message to them'], ['MSG TO:', 'MSG TO:<call> <text> - store at their station'], ['>', '> relay: <call>> <text>'],
    ['ACK', 'ACK'], ['NACK', 'NACK'], ['AGN?', 'AGN? - repeat'], ['QSL?', 'QSL?'], ['QSL', 'QSL'], ['HW CPY?', 'HW CPY?'], ['RR', 'RR'], ['FB', 'FB'],
    ['YES', 'YES'], ['NO', 'NO'], ['SNR', 'SNR <+nn>'], ['GRID', 'GRID <grid>'], ['INFO', 'INFO <text>'], ['STATUS', 'STATUS <text>'],
    ['HEARING', 'HEARING <calls>'], ['73', '73'], ['SK', 'SK'], ['DIT DIT', 'DIT DIT'], ['CMD', 'CMD <text>'], ['QUERY', 'QUERY <text>']];
  $('j8Cmd').innerHTML = CMDS.map(function (c) { return '<option value="' + esc(c[0]) + '">' + esc(c[1]) + '</option>'; }).join('');
  function composeText() {
    var cmd = $('j8Cmd').value, t = $('j8Text').value.trim().toUpperCase();
    if (!cmd) return t;
    if (cmd === '>') return '>' + (t ? ' ' + t : '');
    if (cmd === 'MSG TO:') return 'MSG TO:' + t;
    if (cmd === 'QUERY MSG') return 'QUERY MSG ' + t;
    return cmd + (t ? ' ' + t : '');
  }
  function doSend() {
    var to = $('j8To').value.trim().toUpperCase(), text = composeText();
    api('POST', '/send', { to: to, text: text }).then(function (r) {
      $('j8Preview').textContent = r.frames + ' frame' + (r.frames === 1 ? '' : 's') + ': ' + r.preview;
      rxNote('queued: ' + (to ? to + ' ' : '') + text);
      $('j8Text').value = '';
    }).catch(function (e) { flash('j8SendErr', e.message); });
  }
  $('j8Send').addEventListener('click', doSend);
  $('j8Text').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSend(); });
  $('j8Hb').addEventListener('click', function () { api('POST', '/hb').then(function () { rxNote('queued: HEARTBEAT'); }).catch(function (e) { flash('j8SendErr', e.message); }); });
  $('j8Cq').addEventListener('click', function () { api('POST', '/cq').then(function () { rxNote('queued: CQ'); }).catch(function (e) { flash('j8SendErr', e.message); }); });
  function haltNow() {
    txNext = null; renderTxBar(); // hide right away; the next status confirms
    return api('POST', '/halt');
  }
  $('j8Halt').addEventListener('click', function () { haltNow().then(function () { flash('j8SendErr', 'transmit stopped and queue cleared', true); }); });
  $('j8HaltBig').addEventListener('click', haltNow);
  $('j8LogQso').addEventListener('click', function () {
    var call = ($('j8To').value || selected).trim().toUpperCase();
    if (!call || call[0] === '@') return flash('j8SendErr', 'pick a station (click it in Heard stations) first');
    api('POST', '/log', { call: call }).then(function () { flash('j8SendErr', 'logged ' + call, true); }).catch(function (e) { flash('j8SendErr', e.message); });
  });
  function renderQueue() {
    var t = status.tx, parts = [];
    if (t.current) parts.push('Sending (' + t.current.speed + '): "' + esc(t.current.text) + '" - ' + t.current.left + ' of ' + t.current.total + ' frames left');
    if (t.queue.length) parts.push('Queued: ' + t.queue.map(function (q) { return '"' + esc(q.text) + '"'; }).join(', '));
    $('j8Queue').innerHTML = parts.join('<br>');
    $('j8Pending').innerHTML = (status.pending || []).map(function (p) {
      var left = Math.max(0, 90 - Math.round((Date.now() - p.t) / 1000));
      return '<div class="jPend">Auto reply: <b>' + esc(p.text) + '</b><span style="margin-left:auto;" class="jNote">' + left + 's</span>' +
        '<button class="jBtn sm warn" data-send="' + p.id + '">Send</button><button class="jBtn sm" data-drop="' + p.id + '">Cancel</button></div>';
    }).join('');
    var dr = status.drafts || [];
    $('j8Drafts').innerHTML = dr.length ? 'Not sent (' + (status.tx.enabled ? 'auto reply off' : 'transmit off') + '): ' + dr.slice(-3).map(function (d) { return '"' + esc(d.text) + '"'; }).join(', ') : '';
  }
  $('j8Pending').addEventListener('click', function (e) {
    var s = e.target.dataset.send, d = e.target.dataset.drop;
    if (s) api('POST', '/pending/' + s).catch(function (er) { flash('j8SendErr', er.message); });
    if (d) api('DELETE', '/pending/' + d);
  });

  // ---------- inbox ----------
  function pollInbox() {
    if ($('j8Inbox').offsetParent === null) return;
    api('GET', '/inbox').then(function (list) {
      $('j8Inbox').innerHTML = list.map(function (m) {
        var p = m.params || {}, col = m.type === 'UNREAD' ? '#6effb0' : m.type === 'STORE' ? '#ffb070' : 'var(--dim)';
        var who = m.type === 'STORE' ? 'for ' + esc(p.TO) + (p.FROM ? ' from ' + esc(p.FROM) : '') : 'from ' + esc(p.FROM) + (p.PATH && p.PATH !== p.FROM ? ' via ' + esc(p.PATH) : '');
        return '<div class="jRow" data-id="' + m.id + '" title="' + esc(p.TEXT) + '"><span class="t">' + (p.UTC ? hms(p.UTC) : '') + '</span><span style="color:' + col + '; flex:0 0 70px;">' + m.type.toLowerCase() + '</span><span style="flex:0 0 auto;">' + who + '</span><span class="x">' + esc(p.TEXT) + '</span><span data-del="' + m.id + '" style="color:#ff9a9a; flex:0 0 auto;">delete</span></div>';
      }).join('') || '<div class="jNote" style="padding:4px;">No messages.</div>';
    }).catch(function () {});
  }
  $('j8Inbox').addEventListener('click', function (e) {
    var del = e.target.dataset.del;
    if (del) { api('DELETE', '/inbox/' + del).then(pollInbox); return; }
    var row = e.target.closest('.jRow'); if (row) api('POST', '/inbox/' + row.dataset.id + '/read').then(pollInbox);
  });
  $('j8Store').addEventListener('click', function () {
    api('POST', '/inbox/store', { to: $('j8StoreTo').value, text: $('j8StoreText').value }).then(function () { $('j8StoreText').value = ''; pollInbox(); })
      .catch(function (e) { flash('j8MsgErr', e.message); });
  });

  // ---------- settings controls ----------
  function bind(id, fn, ev) { $(id).addEventListener(ev || 'change', function () { save(fn($(id))).catch(function (e) { flash('j8RadioErr', e.message); }); }); }
  bind('j8Call', function (el) { el.value = el.value.toUpperCase().trim(); return { callsign: el.value }; });
  bind('j8Grid', function (el) { el.value = el.value.toUpperCase().trim(); return { gridManual: el.value }; });
  bind('j8GridGps', function (el) { return { gridFromGps: el.checked }; });
  bind('j8Info', function (el) { return { info: el.value.toUpperCase() }; });
  bind('j8Status', function (el) { return { status: el.value.toUpperCase() }; });
  bind('j8Groups', function (el) { return { groups: el.value.toUpperCase() }; });
  bind('j8In', function (el) { return { audioIn: el.value }; });
  bind('j8Out', function (el) { return { audioOut: el.value }; });
  bind('j8Radio', function (el) { return { radioId: el.value }; });
  bind('j8Rx', function (el) { return { rxEnabled: el.checked }; });
  bind('j8Tx', function (el) { return { txEnabled: el.checked }; });
  $('j8TxLevel').addEventListener('input', function () { $('j8TxLevelVal').textContent = $('j8TxLevel').value + '%'; });
  bind('j8TxLevel', function (el) { return { txLevel: parseInt(el.value, 10) }; });
  bind('j8TxTiming', function (el) { return { txTimingMs: parseInt(el.value, 10) || 0 }; });
  bind('j8Auto', function (el) { return { autoreply: el.checked }; });
  bind('j8AutoConfirm', function (el) { return { autoreplyConfirm: el.checked }; });
  bind('j8AvoidAll', function (el) { return { avoidAllcall: el.checked }; });
  bind('j8HbOn', function (el) { return { heartbeat: { enabled: el.checked } }; });
  bind('j8HbMin', function (el) { return { heartbeat: { intervalMin: parseInt(el.value, 10) } }; });
  bind('j8HbAck', function (el) { return { heartbeat: { ack: el.checked } }; });
  bind('j8HbPause', function (el) { return { heartbeat: { qsoPause: el.checked } }; });
  bind('j8HbAnywhere', function (el) { return { heartbeat: { anywhere: el.checked } }; });
  bind('j8RelayOff', function (el) { return { relayOff: el.checked }; });
  bind('j8DecN', function (el) { return { decodeSpeeds: { normal: el.checked } }; });
  bind('j8DecF', function (el) { return { decodeSpeeds: { fast: el.checked } }; });
  bind('j8DecT', function (el) { return { decodeSpeeds: { turbo: el.checked } }; });
  bind('j8DecS', function (el) { return { decodeSpeeds: { slow: el.checked } }; });
  bind('j8Aging', function (el) { return { callsignAgingMin: parseInt(el.value, 10) || 0 }; });
  bind('j8Black', function (el) { return { autoBlacklist: el.value.toUpperCase() }; });
  bind('j8Drift', function (el) { return { clock: { driftMs: parseInt(el.value, 10) || 0 } }; });
  bind('j8AutoSync', function (el) { return { clock: { autoSync: el.checked } }; });
  bind('j8GpsSync', function (el) { return { clock: { gpsSync: el.checked } }; });
  $('j8GpsNow').addEventListener('click', function () {
    api('POST', '/clock/gps').then(function (r) { settings.clock.driftMs = r.driftMs; $('j8Drift').value = r.driftMs; flash('j8ClockErr', 'set from GPS: ' + r.driftMs + ' ms', true); })
      .catch(function (e) { flash('j8ClockErr', e.message); });
  });
  $('j8DriftZero').addEventListener('click', function () { save({ clock: { driftMs: 0 } }).then(function () { $('j8Drift').value = 0; }); });
  bind('j8SchedOn', function (el) { return { schedule: { enabled: el.checked } }; });
  bind('j8MapShow', function (el) { return { display: { show: el.checked } }; });
  bind('j8MapLabels', function (el) { return { display: { labels: el.checked } }; });
  bind('j8MapSnr', function (el) { return { display: { snrColors: el.checked } }; });
  bind('j8MapLines', function (el) { return { display: { qsoLines: el.checked } }; });
  bind('j8MapLineMin', function (el) { return { display: { qsoLineMin: parseInt(el.value, 10) || 10 } }; });
  bind('j8MapRelay', function (el) { return { display: { relayPaths: el.checked } }; });
  bind('j8MapGlow', function (el) { return { display: { txGlow: el.checked } }; });
  bind('j8MapHeard', function (el) { return { display: { heardMeRing: el.checked } }; });
  bind('j8MapHeardColor', function (el) { return { display: { heardMeColor: el.value } }; }, 'input');
  bind('j8MapGrid', function (el) { return { display: { gridOverlay: el.checked } }; });
  bind('j8MapAge', function (el) { return { display: { stationAgeMin: parseInt(el.value, 10) } }; });
  bind('j8Lookup', function (el) { return { lookupGrids: el.checked }; });
  ['j8MapShow', 'j8MapLabels', 'j8MapSnr', 'j8MapLines', 'j8MapGlow', 'j8MapLineMin', 'j8MapRelay', 'j8MapHeard', 'j8MapHeardColor', 'j8MapGrid', 'j8MapAge'].forEach(function (id) {
    $(id).addEventListener(id === 'j8MapHeardColor' ? 'input' : 'change', function () {
      // apply locally right away; the save above makes it stick
      var d = settings.display;
      d.show = $('j8MapShow').checked; d.labels = $('j8MapLabels').checked; d.snrColors = $('j8MapSnr').checked; d.qsoLines = $('j8MapLines').checked;
      d.qsoLineMin = parseInt($('j8MapLineMin').value, 10) || 10; d.relayPaths = $('j8MapRelay').checked; d.heardMeRing = $('j8MapHeard').checked;
      d.txGlow = $('j8MapGlow').checked; d.heardMeColor = $('j8MapHeardColor').value; d.gridOverlay = $('j8MapGrid').checked; d.stationAgeMin = parseInt($('j8MapAge').value, 10);
      drawAll();
    });
  });
  $('j8ClearCalls').addEventListener('click', function () {
    api('POST', '/clear', { what: 'calls' }).then(function () { calls = []; linkData = []; onAir = []; renderCalls(); drawAll(); });
  });
  ['j8AlDirected', 'j8AlInbox', 'j8AlAck', 'j8AlCq', 'j8AlHb', 'j8AlNew', 'j8AlSound'].forEach(function (id) {
    var key = { j8AlDirected: 'directed', j8AlInbox: 'inbox', j8AlAck: 'ack', j8AlCq: 'cq', j8AlHb: 'hb', j8AlNew: 'call_new', j8AlSound: 'sound' }[id];
    bind(id, function (el) { var a = {}; a[key] = el.checked; return { alerts: a }; });
  });
  bind('j8LogAll', function (el) { return { logging: { all: el.checked } }; });

  // schedule list
  function renderSchedule() {
    var e = (settings.schedule.entries || []);
    $('j8Sched').innerHTML = e.map(function (x, i) {
      return '<div class="jRow"><span class="t">' + esc(x.time) + ' UTC</span><span class="x">' + (Number(x.dialHz) / 1e6).toFixed(3) + ' MHz' + (x.speed ? ' ' + esc(x.speed) : '') + '</span><span data-rm="' + i + '" style="color:#ff9a9a">remove</span></div>';
    }).join('') || '<div class="jNote" style="padding:4px;">No entries.</div>';
  }
  $('j8Sched').addEventListener('click', function (e) {
    var i = e.target.dataset.rm; if (i === undefined) return;
    var entries = settings.schedule.entries.slice(); entries.splice(Number(i), 1);
    save({ schedule: { entries: entries } }).then(renderSchedule);
  });
  $('j8SchedAdd').addEventListener('click', function () {
    var t = $('j8SchedTime').value.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return flash('j8SchedErr', 'time must be HH:MM (UTC)');
    var entries = (settings.schedule.entries || []).concat([{ time: t, dialHz: Number($('j8SchedBand').value), speed: $('j8SchedSpeed').value }]);
    entries.sort(function (a, b) { return a.time < b.time ? -1 : 1; });
    save({ schedule: { entries: entries } }).then(renderSchedule);
  });

  function fillDevices() {
    return api('GET', '/devices').then(function (d) {
      [['j8In', d.in, settings.audioIn], ['j8Out', d.out, settings.audioOut]].forEach(function (x) {
        var sel = $(x[0]); sel.innerHTML = '<option value="">(none)</option>';
        var names = x[1].map(function (dev) { return dev.name; });
        if (x[2] && names.indexOf(x[2]) < 0) names.push(x[2]);
        names.forEach(function (n) { var o = document.createElement('option'); o.value = n; o.textContent = n + (x[1].some(function (dv) { return dv.name === n; }) ? '' : ' (not plugged in)'); sel.appendChild(o); });
        sel.value = x[2] || '';
      });
    }).catch(function (e) { $('j8RadioErr').textContent = 'Sound cards: ' + e.message; });
  }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('j8Radio'), cur = settings.radioId;
      sel.innerHTML = '<option value="">(none - VOX / tune by hand)</option>' + list.map(function (r) { return '<option value="' + esc(r.id) + '">' + esc(r.name) + (r.connected ? '' : ' (disconnected)') + '</option>'; }).join('');
      if (cur && !list.some(function (r) { return r.id === cur; })) sel.innerHTML += '<option value="' + esc(cur) + '">(radio no longer in Radio Control)</option>';
      sel.value = cur || '';
    }).catch(function () {});
  }
  function applySettingsToControls() {
    var s = settings;
    $('j8Call').value = s.callsign || ''; $('j8GridGps').checked = !!s.gridFromGps; showGrid();
    $('j8Info').value = s.info || ''; $('j8Status').value = s.status || ''; $('j8Groups').value = (s.groups || []).join(' ');
    $('j8Rx').checked = !!s.rxEnabled; $('j8Tx').checked = !!s.txEnabled;
    $('j8TxLevel').value = s.txLevel; $('j8TxLevelVal').textContent = s.txLevel + '%'; $('j8TxTiming').value = s.txTimingMs || 0;
    $('j8Dial').value = (s.dialHz / 1e6).toFixed(3); $('j8Offset').value = s.offsetHz; $('j8Speed').value = s.txSpeed;
    $('j8Auto').checked = !!s.autoreply; $('j8AutoConfirm').checked = !!s.autoreplyConfirm; $('j8AvoidAll').checked = !!s.avoidAllcall;
    $('j8HbOn').checked = !!s.heartbeat.enabled; $('j8HbMin').value = s.heartbeat.intervalMin; $('j8HbAck').checked = !!s.heartbeat.ack;
    $('j8HbPause').checked = !!s.heartbeat.qsoPause; $('j8HbAnywhere').checked = !!s.heartbeat.anywhere; $('j8RelayOff').checked = !!s.relayOff;
    $('j8DecN').checked = !!s.decodeSpeeds.normal; $('j8DecF').checked = !!s.decodeSpeeds.fast; $('j8DecT').checked = !!s.decodeSpeeds.turbo; $('j8DecS').checked = !!s.decodeSpeeds.slow;
    $('j8Aging').value = s.callsignAgingMin || 0; $('j8Black').value = (s.autoBlacklist || []).join(' ');
    $('j8Drift').value = s.clock.driftMs || 0; $('j8AutoSync').checked = !!s.clock.autoSync; $('j8GpsSync').checked = !!s.clock.gpsSync;
    $('j8SchedOn').checked = !!s.schedule.enabled;
    var d = s.display;
    $('j8MapShow').checked = !!d.show; $('j8MapLabels').checked = !!d.labels; $('j8MapSnr').checked = !!d.snrColors; $('j8MapLines').checked = !!d.qsoLines;
    $('j8MapLineMin').value = d.qsoLineMin || 10; $('j8MapRelay').checked = !!d.relayPaths; $('j8MapHeard').checked = !!d.heardMeRing;
    $('j8MapGlow').checked = d.txGlow !== false;
    $('j8MapHeardColor').value = d.heardMeColor || '#ff9a3c'; $('j8MapGrid').checked = !!d.gridOverlay; $('j8MapAge').value = String(d.stationAgeMin || 60);
    $('j8Lookup').checked = s.lookupGrids !== false;
    var a = s.alerts;
    $('j8AlDirected').checked = !!a.directed; $('j8AlInbox').checked = !!a.inbox; $('j8AlAck').checked = !!a.ack; $('j8AlCq').checked = !!a.cq;
    $('j8AlHb').checked = !!a.hb; $('j8AlNew').checked = !!a.call_new; $('j8AlSound').checked = !!a.sound; $('j8LogAll').checked = !!s.logging.all;
    applySections(); renderSchedule(); renderBands(); drawOffsetMarker(); renderSummaries(); renderHl();
  }
  function renderSummaries() {
    if (!settings) return;
    var s = settings;
    $('j8SumBand').textContent = (s.dialHz / 1e6).toFixed(3) + ' MHz +' + s.offsetHz + ' Hz, ' + s.txSpeed;
    $('j8SumStation').textContent = (s.callsign || 'no callsign') + (status && status.myGrid ? ' ' + status.myGrid : '');
    $('j8SumRadio').textContent = (s.audioIn ? 'RX ' + (s.rxEnabled ? 'on' : 'off') : 'no input') + ' - TX ' + (s.txEnabled ? 'enabled' : 'disabled');
    $('j8SumAuto').textContent = (s.autoreply ? 'AUTO' : 'auto off') + (s.heartbeat.enabled ? ', HB ' + s.heartbeat.intervalMin + ' min' : ', HB off');
    $('j8SumClock').textContent = (s.clock.driftMs || 0) + ' ms' + (s.clock.gpsSync ? ' (GPS)' : s.clock.autoSync ? ' (auto)' : '');
    $('j8SumSched').textContent = s.schedule.enabled ? (s.schedule.entries || []).length + ' entries' : 'off';
    $('j8SumMap').textContent = s.display.show ? 'shown' : 'hidden';
    document.documentElement.style.setProperty('--js8-heard-color', s.display.heardMeColor || '#ff9a3c');
  }

  // ---------- status ----------
  function renderStatus() {
    var s = status, st = settings;
    var rx = !s.running ? 'module stopped' : !st.audioIn ? 'no input picked' : !st.rxEnabled ? 'off' : s.rx.on ? 'decoding' : (s.rx.error || 'starting');
    $('j8StRx').textContent = rx;
    $('j8StLevel').style.width = Math.min(100, s.rx.peak || 0) + '%';
    $('j8StLevel').style.background = (s.rx.peak || 0) > 95 ? '#ff6b6b' : (s.rx.peak || 0) < 3 ? '#ffcc33' : '#6effb0';
    $('j8StTx').textContent = !s.tx.enabled ? 'disabled' : s.tx.busy ? 'TRANSMITTING' : s.tx.current ? 'sending ' + (s.tx.current.total - s.tx.current.left) + '/' + s.tx.current.total : s.tx.error ? s.tx.error : s.tx.queue.length ? s.tx.queue.length + ' queued' : 'ready';
    $('j8StTx').style.color = s.tx.busy ? '#ff9a9a' : '';
    var c = s.clock;
    $('j8StClock').textContent = hms(c.utc) + ' UTC' + (c.avgDtSec !== null ? ' dt ' + (c.avgDtSec >= 0 ? '+' : '') + c.avgDtSec.toFixed(1) : '');
    $('j8StClock').style.color = c.avgDtSec !== null && Math.abs(c.avgDtSec) > 1 ? '#ffcc33' : '';
    $('j8StFreq').textContent = (s.dialHz / 1e6).toFixed(3) + ' +' + s.offsetHz;
    $('j8ClockInfo').textContent = 'Correction ' + (c.driftMs || 0) + ' ms. ' + (c.avgDtSec === null ? 'No decodes in the last 10 minutes to check against.' :
      'Average timing of the last ' + c.samples + ' decodes: ' + (c.avgDtSec >= 0 ? '+' : '') + c.avgDtSec.toFixed(2) + ' s' + (Math.abs(c.avgDtSec) > 1 ? ' - your clock looks off; sync it.' : ' - looks fine.')) +
      (c.gps ? (c.gps.offsetMs === null ? ' GPS time: none right now.' : ' GPS says ' + c.gps.offsetMs + ' ms.') : '');
    $('j8SumMsg').textContent = s.unread ? s.unread + ' unread' : '';
    $('j8SumSend').textContent = s.tx.current ? 'sending' : s.tx.queue.length ? s.tx.queue.length + ' queued' : '';
    renderQueue();
  }
  // the grid box shows the GPS grid (read-only) while "Grid from GPS module" is on and the GPS has a position
  function showGrid() {
    var g = $('j8Grid');
    if (!g || !settings) return;
    var fromGps = status && status.gridFromGpsNow && status.myGrid;
    g.disabled = !!fromGps;
    if (fromGps) { g.value = status.myGrid; g.title = 'From the GPS module - untick Grid from GPS module to type your own'; }
    else {
      if (document.activeElement !== g) g.value = settings.gridManual || '';
      g.title = settings.gridFromGps ? 'No GPS position - this grid is used until there is one' : 'Your Maidenhead grid square';
    }
  }
  function pollStatus() {
    api('GET', '/status').then(function (s) {
      status = s; renderStatus(); setOnAir(s.onAir || []); showGrid();
      txNext = s.txNext ? Object.assign({ at: Date.now() + s.txNext.inMs }, s.txNext) : null;
      renderTxBar();
    }).catch(function () {});
  }
  // HALT bar: shown whenever something is about to transmit or is on the air,
  // with a countdown to when the radio keys.
  var txNext = null;
  function renderTxBar() {
    var bar = $('j8TxBar');
    if (!txNext) { bar.classList.remove('on', 'keyed'); return; }
    var ms = txNext.at - Date.now(), keyed = txNext.state === 'transmitting' || ms <= 0;
    bar.classList.add('on');
    bar.classList.toggle('keyed', keyed);
    var part = txNext.total > 1 ? ' (frame ' + txNext.frame + ' of ' + txNext.total + ')' : '';
    $('j8TxCount').textContent = keyed ? 'TRANSMITTING' : Math.ceil(ms / 1000) + ' s';
    $('j8TxWhat').textContent = (keyed ? '' : 'Transmitting in ' + Math.ceil(ms / 1000) + ' s' + part + ': ') + (txNext.text || '') + (keyed ? part : '');
  }
  setInterval(renderTxBar, 200);

  // ---------- alerts ----------
  var alertSeq = -1;
  var toast = document.createElement('div');
  toast.style.cssText = 'position:fixed; left:50%; top:60px; transform:translateX(-50%); z-index:2000; background:#16222f; border:1px solid #3a7a55; color:#cde; padding:8px 14px; border-radius:4px; font-size:12px; display:none; max-width:60vw;';
  document.body.appendChild(toast);
  function beep() {
    try {
      var ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ac.destination); g.gain.value = 0.08; o.start(); o.stop(ac.currentTime + 0.25);
    } catch (_) {}
  }
  function pollAlerts() {
    api('GET', '/alerts?since=' + Math.max(0, alertSeq)).then(function (r) {
      if (alertSeq < 0) { alertSeq = r.seq; return; } // don't replay old alerts on page load
      alertSeq = r.seq;
      if (!r.alerts.length) return;
      var a = r.alerts[r.alerts.length - 1], d = a.detail || {};
      var text = { directed: 'JS8: ' + (d.text || ''), inbox: 'JS8 message from ' + d.from + ': ' + d.text, ack: 'JS8: ACK from ' + d.from,
        cq: 'JS8: CQ from ' + d.call, hb: 'JS8: heartbeat from ' + d.call, call_new: 'JS8: new station ' + d.call }[a.type] || ('JS8: ' + a.type);
      toast.textContent = text; toast.style.display = 'block';
      clearTimeout(toast._t); toast._t = setTimeout(function () { toast.style.display = 'none'; }, 6000);
      if (settings.alerts.sound) beep();
    }).catch(function () {});
  }

  // ---------- map ----------
  function gridCenter(g) {
    g = String(g || '').toUpperCase();
    if (!/^[A-R]{2}[0-9]{2}/.test(g)) return null;
    var lon = (g.charCodeAt(0) - 65) * 20 - 180 + Number(g[2]) * 2, lat = (g.charCodeAt(1) - 65) * 10 - 90 + Number(g[3]);
    if (/^[A-R]{2}[0-9]{2}[A-X]{2}/.test(g)) { lon += (g.charCodeAt(4) - 65) * (2 / 24) + 1 / 24; lat += (g.charCodeAt(5) - 65) * (1 / 24) + 0.5 / 24; }
    else { lon += 1; lat += 0.5; }
    return { lat: lat, lon: lon };
  }
  var markers = {};
  function snrColor(snr) {
    if (!settings.display.snrColors) return '#66ccff';
    if (snr >= -5) return '#6effb0';
    if (snr >= -12) return '#c6f06a';
    if (snr >= -18) return '#ffcc33';
    return '#ff7b6b';
  }
  function popupHtml(c) {
    var me = myPos(), h = '<b>' + esc(c.call) + '</b>' + (c.through ? ' <span style="color:#8fa8bd">(heard via ' + esc(c.through) + ')</span>' : '') + '<br>';
    h += 'Grid ' + esc(c.grid || '?') + (c.gridSource === 'lookup' ? ' <span style="color:#8fa8bd">(looked up)</span>' : '') + '<br>';
    h += 'SNR ' + snrStr(c.snr) + ' dB · offset ' + c.offset + ' Hz · ' + ((c.dial + c.offset) / 1e6).toFixed(6) + ' MHz<br>';
    if (me && c.pos) { var km = distKm(me, c.pos); h += 'Distance ' + (km * 0.621371).toFixed(0) + ' mi (' + km.toFixed(0) + ' km)<br>'; }
    if (c.heardMe) h += '<span style="color:#ff9a3c">Heard me</span> ' + ago(c.heardMe) + ' ago<br>';
    if (c.cq) h += 'CQ ' + ago(c.cq) + ' ago<br>';
    h += '<span style="color:#8fa8bd">Heard ' + ago(c.utc) + ' ago</span>';
    return '<div class="js8-popup">' + h + '</div>';
  }
  function drawStations() {
    if (!window.map || !settings) return;
    var d = settings.display, now = Date.now(), seen = {};
    if (d.show) {
      calls.forEach(function (c) {
        if (!c.pos || (now - c.utc) > (d.stationAgeMin || 60) * 60000) return;
        seen[c.call] = 1;
        var m = markers[c.call];
        if (!m) {
          var wrap = document.createElement('div'); wrap.className = 'js8-wrap';
          var dot = document.createElement('div'); dot.className = 'js8-dot';
          ['', ' g2', ' g3'].forEach(function (g) { var r = document.createElement('span'); r.className = 'js8-glow' + g; dot.appendChild(r); });
          var label = document.createElement('div'); label.className = 'js8-label';
          wrap.appendChild(dot); wrap.appendChild(label);
          var popup = new maplibregl.Popup({ offset: 10, className: 'js8-popup', maxWidth: '320px' });
          var mk = new maplibregl.Marker({ element: wrap }).setLngLat([c.pos.lon, c.pos.lat]).setPopup(popup).addTo(window.map);
          wrap.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); showCallMenu(e.clientX, e.clientY, c.call); });
          m = markers[c.call] = { marker: mk, wrap: wrap, dot: dot, label: label, popup: popup };
        }
        m.marker.setLngLat([c.pos.lon, c.pos.lat]);
        m.dot.style.background = snrColor(c.snr);
        m.label.textContent = c.call;
        m.label.style.display = d.labels ? '' : 'none';
        m.label.style.color = c.call === selected ? '#6effb0' : '';
        m.wrap.classList.toggle('js8-tx', !!(d.txGlow !== false && glowing[c.call]));
        m.wrap.classList.toggle('js8-heard', !!(d.heardMeRing && c.heardMe && now - c.heardMe < 3600000));
        m.popup.setHTML(popupHtml(c));
      });
    }
    Object.keys(markers).forEach(function (k) { if (!seen[k]) { markers[k].marker.remove(); delete markers[k]; } });
    drawLinks();
  }
  var linkData = [];
  function pollLinks() {
    if (!settings || !settings.display.relayPaths) { linkData = []; drawLinks(); return; }
    api('GET', '/links?min=' + (settings.display.qsoLineMin || 10)).then(function (l) { linkData = l; drawLinks(); }).catch(function () {});
  }
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }
  function drawLinks() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    var d = settings.display, pos = {}, me = status && status.myCall, now = Date.now();
    calls.forEach(function (c) { if (c.pos) pos[c.call] = c.pos; });
    if (me && myPos()) pos[me] = myPos();
    var feats = [], seenPair = {};
    if (d.show) {
      linkData.slice().reverse().forEach(function (l) {
        if (!l.relay || !d.relayPaths) return; // QSO lines are the moving on-air lines below
        var a = pos[l.from], b = pos[l.to];
        if (!a || !b) return;
        var key = l.from + '|' + l.to + '|' + (l.relay ? 1 : 0);
        if (seenPair[key]) return;
        seenPair[key] = 1;
        var age = (now - l.t) / ((d.qsoLineMin || 10) * 60000);
        feats.push({ type: 'Feature', properties: { relay: l.relay ? 1 : 0, op: Math.max(0.25, 1 - age) }, geometry: { type: 'LineString', coordinates: [[a.lon, a.lat], [b.lon, b.lat]] } });
      });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('js8-links')) { map.getSource('js8-links').setData(data); return; }
    map.addSource('js8-links', { type: 'geojson', data: data });
    map.addLayer({ id: 'js8-links', type: 'line', source: 'js8-links',
      paint: { 'line-color': ['case', ['==', ['get', 'relay'], 1], '#c58bff', '#ffcc33'], 'line-width': 2, 'line-opacity': ['get', 'op'], 'line-dasharray': [2, 2] } });
  }

  // ---------- on the air: moving line sender -> recipient, glow for CQ / @ALLCALL ----------
  // The server says who is transmitting (from each frame as it decodes) and for
  // how much longer (to the end of the transmission + a few seconds).
  var onAir = [], glowing = {}, airRaf = null;
  function setOnAir(list) {
    var now = Date.now();
    onAir = list.map(function (a) { return { from: a.from, to: a.to, glow: a.glow, until: now + a.leftMs }; });
    // a station that just started isn't in the heard list yet: fetch it now, not on the next 3 s poll
    var known = {}; calls.forEach(function (c) { known[c.call] = 1; });
    if (onAir.some(function (a) { return !known[a.from] || (a.to && a.to.charAt(0) !== '@' && !known[a.to] && a.to !== (status && status.myCall)); })) pollCalls();
    updateGlow();
    if (onAir.length && !airRaf) airRaf = requestAnimationFrame(airFrame);
  }
  function updateGlow() {
    var now = Date.now(), g = {}, on = settings && settings.display.show && settings.display.txGlow !== false;
    onAir.forEach(function (a) { if (a.glow && a.until > now) g[a.from] = 1; });
    glowing = g;
    Object.keys(markers).forEach(function (k) { markers[k].wrap.classList.toggle('js8-tx', !!(on && g[k])); });
  }
  var DASH = 10, GAP = 8, SPEED = 40; // px, px, px per second
  function airFrame() {
    airRaf = null;
    var map = window.map, now = Date.now();
    onAir = onAir.filter(function (a) { return a.until > now; });
    updateGlow();
    if (!styleReady(map) || !settings) { if (onAir.length) airRaf = requestAnimationFrame(airFrame); return; }
    var d = settings.display, pos = {}, me = status && status.myCall, feats = [];
    calls.forEach(function (c) { if (c.pos) pos[c.call] = c.pos; });
    if (me && myPos()) pos[me] = myPos();
    if (d.show && d.qsoLines) {
      var cw = map.getCanvas().clientWidth, ch = map.getCanvas().clientHeight, period = DASH + GAP;
      var phase = (now / 1000 * SPEED) % period;
      onAir.forEach(function (a) {
        var A = pos[a.from], B = a.to && pos[a.to];
        if (!A || !B || a.from === a.to) return;
        var p = map.project([A.lon, A.lat]), q = map.project([B.lon, B.lat]);
        var dx = q.x - p.x, dy = q.y - p.y, L = Math.sqrt(dx * dx + dy * dy);
        if (L < 1) return;
        // only the part of the line on screen (plus a margin)
        var t0 = 0, t1 = 1, m = 50;
        [[-dx, p.x + m], [dx, cw + m - p.x], [-dy, p.y + m], [dy, ch + m - p.y]].forEach(function (c) {
          if (c[0] === 0) { if (c[1] < 0) t1 = -1; return; }
          var r = c[1] / c[0];
          if (c[0] < 0) t0 = Math.max(t0, r); else t1 = Math.min(t1, r);
        });
        if (t1 <= t0) return;
        var s0 = Math.floor((t0 * L - phase) / period) * period + phase, segs = [];
        for (var sx = s0; sx < t1 * L && segs.length < 600; sx += period) {
          var u = Math.max(sx, 0), v = Math.min(sx + DASH, L);
          if (v <= u) continue;
          var a1 = map.unproject([p.x + dx * u / L, p.y + dy * u / L]), b1 = map.unproject([p.x + dx * v / L, p.y + dy * v / L]);
          segs.push([[a1.lng, a1.lat], [b1.lng, b1.lat]]);
        }
        if (segs.length) feats.push({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: segs } });
      });
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('js8-air')) map.getSource('js8-air').setData(data);
    else {
      map.addSource('js8-air', { type: 'geojson', data: data });
      map.addLayer({ id: 'js8-air', type: 'line', source: 'js8-air', layout: { 'line-cap': 'round' },
        paint: { 'line-color': '#ffcc33', 'line-width': 3 } });
    }
    if (onAir.length) airRaf = requestAnimationFrame(airFrame);
  }

  // Maidenhead grid overlay: fields (20x10 deg) when zoomed out, squares (2x1)
  // in the middle, subsquares (5' x 2.5') close in.
  var gridLabels = [];
  function drawGridOverlay() {
    var map = window.map;
    if (!styleReady(map) || !settings) return;
    gridLabels.forEach(function (m) { m.remove(); }); gridLabels = [];
    var feats = [];
    if (settings.display.gridOverlay) {
      var z = map.getZoom(), b = map.getBounds();
      var w = Math.max(-180, b.getWest()), e = Math.min(180, b.getEast()), s = Math.max(-90, b.getSouth()), n = Math.min(90, b.getNorth());
      var dLon, dLat, level;
      if (z < 4) { dLon = 20; dLat = 10; level = 2; } else if (z < 8.5) { dLon = 2; dLat = 1; level = 4; } else { dLon = 2 / 24; dLat = 1 / 24; level = 6; }
      var lon0 = Math.floor((w + 180) / dLon) * dLon - 180, lat0 = Math.floor((s + 90) / dLat) * dLat - 90;
      var nx = Math.ceil((e - lon0) / dLon), ny = Math.ceil((n - lat0) / dLat);
      if (nx * ny <= 2500) {
        for (var i = 0; i <= nx; i++) { var x = lon0 + i * dLon; feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[x, Math.max(-85, s)], [x, Math.min(85, n)]] } }); }
        for (var j = 0; j <= ny; j++) { var y = lat0 + j * dLat; feats.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[w, y], [e, y]] } }); }
        if (nx * ny <= 400) {
          for (var ix = 0; ix < nx; ix++) for (var iy = 0; iy < ny; iy++) {
            var lo = lon0 + (ix + 0.5) * dLon, la = lat0 + (iy + 0.5) * dLat;
            var el = document.createElement('div'); el.className = 'js8-gridlabel'; el.textContent = gridOf(lo, la, level);
            gridLabels.push(new maplibregl.Marker({ element: el }).setLngLat([lo, la]).addTo(map));
          }
        }
      }
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('js8-grid')) map.getSource('js8-grid').setData(data);
    else {
      map.addSource('js8-grid', { type: 'geojson', data: data });
      map.addLayer({ id: 'js8-grid', type: 'line', source: 'js8-grid', paint: { 'line-color': '#9fc3e0', 'line-width': 1, 'line-opacity': 0.35 } });
    }
  }
  function gridOf(lon, lat, len) {
    var x = lon + 180, y = lat + 90, A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    var g = A[Math.floor(x / 20)] + A[Math.floor(y / 10)];
    if (len >= 4) g += Math.floor((x % 20) / 2) + '' + Math.floor(y % 10);
    if (len >= 6) g += A[Math.floor((x % 2) * 12)].toLowerCase() + A[Math.floor((y % 1) * 24)].toLowerCase();
    return g;
  }
  function drawAll() { renderSummaries(); drawStations(); drawGridOverlay(); }

  // ---------- start ----------
  function start() {
    Promise.all([api('GET', '/settings'), api('GET', '/frequencies')]).then(function (res) {
      settings = res[0]; freqs = res[1];
      applySettingsToControls();
      fillDevices(); fillRadios();
      pollStatus(); pollCalls(); pollRx(); pollInbox(); pollAlerts();
      setInterval(pollStatus, 1000);
      setInterval(pollWaterfall, 400);
      setInterval(pollActivity, 2000);
      setInterval(pollCalls, 3000);
      setInterval(pollRx, 1000);
      setInterval(pollInbox, 5000);
      setInterval(pollAlerts, 2000);
      setInterval(pollLinks, 3000);
      setInterval(fillRadios, 15000);
      var onMap = function () {
        drawAll();
        window.map.on('moveend', drawGridOverlay);
        window.map.on('styledata', function () {
          if (!window.map.getSource('js8-links')) drawLinks();
          if (!window.map.getSource('js8-grid')) drawGridOverlay();
        });
      };
      if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
    });
  }
  start();
})();
