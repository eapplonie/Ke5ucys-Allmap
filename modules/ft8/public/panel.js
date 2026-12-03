// FT8 panel + map layer. All settings live server-side (modules/ft8/data/
// settings.json); every control saves as soon as it changes.
(function () {
  var API = '/api/modules/ft8';
  var $ = function (id) { return document.getElementById(id); };
  var panel = $('ft8Panel');
  if (!panel) return;

  var settings = null, status = null, freqs = [];
  var calls = [], sortKey = 'utc', sortDir = -1;
  var RXF_HZ = 25; // Rx frequency window: decodes within this many Hz of Rx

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
  function snrStr(n) { return n == null ? '' : (n >= 0 ? '+' : '') + n; }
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
  function openSection(name) {
    var sec = panel.querySelector('.jSec[data-sec="' + name + '"]');
    if (sec && sec.classList.contains('closed')) sec.querySelector('.jSecHead').click();
  }

  // ---------- bands / frequencies ----------
  function renderBands() {
    var box = $('f8Bands'); box.innerHTML = '';
    freqs.forEach(function (f) {
      var b = document.createElement('button');
      b.className = 'jBtn sm' + (settings && Math.abs(settings.dialHz - f.hz) < 500 ? ' on' : '');
      b.textContent = f.band + ' ' + (f.hz / 1e6).toFixed(3);
      b.addEventListener('click', function () { tune(f.hz); });
      box.appendChild(b);
    });
    $('f8SchedBand').innerHTML = freqs.map(function (f) { return '<option value="' + f.hz + '">' + f.band + ' ' + (f.hz / 1e6).toFixed(3) + '</option>'; }).join('');
  }
  function tune(hz) {
    $('f8BandErr').textContent = 'tuning...'; $('f8BandErr').style.color = '';
    api('POST', '/band', { hz: hz }).then(function (r) {
      settings.dialHz = hz; renderBands(); $('f8Dial').value = (hz / 1e6).toFixed(3); renderSummaries();
      flash('f8BandErr', r.summary, true);
    }).catch(function (e) { flash('f8BandErr', e.message); });
  }
  $('f8Tune').addEventListener('click', function () { tune(Math.round(Number($('f8Dial').value) * 1e6)); });
  $('f8Dial').addEventListener('change', function () { save({ dialHz: Math.round(Number($('f8Dial').value) * 1e6) }).then(renderBands); });
  function setFreq(body) {
    return api('POST', '/freq', body).then(function (r) { settings.rxHz = r.rxHz; settings.txHz = r.txHz; $('f8RxHz').value = r.rxHz; $('f8TxHz').value = r.txHz; drawMarkers(); renderRxf(); renderSummaries(); });
  }
  $('f8RxHz').addEventListener('change', function () { setFreq({ rxHz: Number($('f8RxHz').value) }); });
  $('f8TxHz').addEventListener('change', function () { setFreq({ txHz: Number($('f8TxHz').value) }); });
  $('f8HoldTx').addEventListener('change', function () { save({ holdTxFreq: $('f8HoldTx').checked }); });

  // ---------- waterfall ----------
  var wfCanvas = $('f8WfCanvas'), wfCtx = wfCanvas.getContext('2d'), wfSeq = 0;
  function mk(color) { var d = document.createElement('div'); d.style.cssText = 'position:absolute; top:0; height:6px; background:' + color + '; pointer-events:none;'; $('f8Wf').appendChild(d); return d; }
  var rxMark = mk('rgba(110,255,176,0.7)'), txMark = mk('rgba(255,80,80,0.8)');
  txMark.style.top = '6px';
  var rxLine = document.createElement('div'); rxLine.style.cssText = 'position:absolute; top:0; bottom:0; width:1px; background:rgba(110,255,176,0.6); pointer-events:none;'; $('f8Wf').appendChild(rxLine);
  var txLine = document.createElement('div'); txLine.style.cssText = 'position:absolute; top:0; bottom:0; width:1px; background:rgba(255,80,80,0.7); pointer-events:none;'; $('f8Wf').appendChild(txLine);
  function drawMarkers() {
    if (!settings) return;
    var w = 50 / 3000 * 100;
    rxMark.style.left = (settings.rxHz / 3000 * 100) + '%'; rxMark.style.width = w + '%'; rxLine.style.left = (settings.rxHz / 3000 * 100) + '%';
    txMark.style.left = (settings.txHz / 3000 * 100) + '%'; txMark.style.width = w + '%'; txLine.style.left = (settings.txHz / 3000 * 100) + '%';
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
  function wfHz(e) { var rc = $('f8Wf').getBoundingClientRect(); return Math.round((e.clientX - rc.left) / rc.width * 3000); }
  $('f8Wf').addEventListener('click', function (e) { if (e.shiftKey) setFreq({ txHz: wfHz(e) }); else setFreq({ rxHz: wfHz(e) }); });
  $('f8Wf').addEventListener('contextmenu', function (e) { e.preventDefault(); setFreq({ txHz: wfHz(e) }); });
  function pollWaterfall() {
    if ($('f8Wf').offsetParent === null) return;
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

  // ---------- band activity / Rx frequency ----------
  var lines = [], decSeq = 0, byseq = {};
  function pollDecodes() {
    api('GET', '/decodes?since=' + decSeq).then(function (r) {
      if (r.seq < decSeq) { lines = []; byseq = {}; }
      decSeq = r.seq;
      if (!r.list.length) return;
      r.list.forEach(function (d) { lines.push(d); byseq[d.seq] = d; });
      if (lines.length > 900) { lines.splice(0, lines.length - 900).forEach(function (d) { delete byseq[d.seq]; }); }
      renderAct(); renderRxf();
    }).catch(function () {});
  }
  function lineHtml(d) {
    var hlOn = !!(settings && settings.highlight && settings.highlight.myCall);
    var cls = 'jRow' + (d.tx ? ' tx' : d.toMe && hlOn ? ' me' : d.cq ? ' cq' : '');
    return '<div class="' + cls + '"' + (d.tx ? '' : hlStyle(hlColor(d.text, d.from))) + ' data-seq="' + d.seq + '" title="' + (d.tx ? 'my transmission' : 'Double-click: call ' + esc(d.from || '') + '. Right-click: more') + '">' +
      '<span class="t">' + esc(d.utc) + '</span><span class="n">' + (d.tx ? 'Tx' : snrStr(d.snr)) + '</span><span class="d">' + (d.dt == null ? '' : d.dt.toFixed(1)) + '</span><span class="f">' + d.freq + '</span><span class="x">' + esc(d.text) + '</span></div>';
  }
  function renderList(el, list) {
    var stick = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
    var h = '', lastSlot = null;
    list.forEach(function (d) {
      if (d.slot !== lastSlot) { h += '<div class="jSlot">' + hms(d.slot) + (d.period ? ' odd' : ' even') + '</div>'; lastSlot = d.slot; }
      h += lineHtml(d);
    });
    el.innerHTML = h || '<div class="jNote" style="padding:4px;">Nothing decoded yet.</div>';
    if (stick) el.scrollTop = el.scrollHeight;
  }
  function renderAct() {
    if ($('f8Act').offsetParent === null) return;
    var list = lines.filter(function (d) { return !d.clearedBand && !d.tx; }).slice(-400);
    renderList($('f8Act'), list);
    var last = list.length ? list[list.length - 1].slot : null;
    $('f8SumAct').textContent = last ? list.filter(function (d) { return d.slot === last; }).length + ' last slot' : '';
  }
  function renderRxf() {
    if (!settings || $('f8Rxf').offsetParent === null) return;
    var list = lines.filter(function (d) { return !d.clearedRx && (d.tx || d.toMe || Math.abs(d.freq - settings.rxHz) <= RXF_HZ); }).slice(-200);
    renderList($('f8Rxf'), list);
  }
  $('f8ClearAct').addEventListener('click', function () { lines.forEach(function (d) { d.clearedBand = true; }); renderAct(); api('POST', '/clear', { what: 'band' }); });
  $('f8ClearRxf').addEventListener('click', function () { lines.forEach(function (d) { d.clearedRx = true; }); renderRxf(); api('POST', '/clear', { what: 'rx' }); });
  function answer(d) { // WSJT-X double-click: Rx (and Tx unless held) to their frequency, call them
    if (!d || d.tx || !d.from || d.from === '...') return;
    setFreq({ rxHz: d.freq }).then(function () {
      return api('POST', '/call', { seq: d.seq });
    }).then(function (r) { if (r && r.note) flash('f8TxErr', r.note); pollStatus(); openSection('qso'); })
      .catch(function (e) { openSection('qso'); flash('f8TxErr', e.message); });
  }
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
    $('f8HlMe').checked = !!h.myCall; $('f8HlMeColor').value = h.myColor || '#ff5050';
    $('f8HlList').innerHTML = (h.stations || []).map(function (s, i) {
      return '<span class="jHlTag" style="border-color:' + s.color + '; background:' + s.color + '30;"><input type="color" value="' + s.color + '" data-i="' + i + '" title="Change color">' +
        esc(s.call) + ' <b data-x="' + i + '" title="Remove">&times;</b></span>';
    }).join('');
  }
  function saveHl(patch) {
    return save({ highlight: patch }).then(function () { renderHl(); renderAct(); renderRxf(); }).catch(function (e) { flash('f8TxErr', e.message); });
  }
  function stationsCopy() { return ((settings.highlight || {}).stations || []).map(function (s) { return { call: s.call, color: s.color }; }); }
  $('f8HlMe').addEventListener('change', function () { saveHl({ myCall: this.checked }); });
  $('f8HlMeColor').addEventListener('change', function () { saveHl({ myColor: this.value }); });
  function addHl() {
    var call = $('f8HlCall').value.toUpperCase().replace(/[^A-Z0-9/]/g, ''); if (!call) return;
    var st = stationsCopy().filter(function (s) { return s.call !== call; });
    st.push({ call: call, color: $('f8HlColor').value });
    $('f8HlCall').value = '';
    saveHl({ stations: st });
  }
  $('f8HlAdd').addEventListener('click', addHl);
  $('f8HlCall').addEventListener('keydown', function (e) { if (e.key === 'Enter') addHl(); });
  $('f8HlList').addEventListener('change', function (e) {
    if (e.target.dataset.i === undefined) return;
    var st = stationsCopy(); st[Number(e.target.dataset.i)].color = e.target.value;
    saveHl({ stations: st });
  });
  $('f8HlList').addEventListener('click', function (e) {
    if (e.target.dataset.x === undefined) return;
    var st = stationsCopy(); st.splice(Number(e.target.dataset.x), 1);
    saveHl({ stations: st });
  });

  ['f8Act', 'f8Rxf'].forEach(function (id) {
    $(id).addEventListener('dblclick', function (e) { var row = e.target.closest('.jRow'); if (row) answer(byseq[row.dataset.seq]); });
    $(id).addEventListener('contextmenu', function (e) {
      var row = e.target.closest('.jRow'); if (!row) return;
      e.preventDefault();
      var d = byseq[row.dataset.seq];
      if (d && d.from && !d.tx) showCallMenu(e.clientX, e.clientY, d.from, d);
    });
  });

  // ---------- QSO / transmit ----------
  var STEP_NAMES = { 1: 'Tx1', 2: 'Tx2', 3: 'Tx3', 4: 'Tx4', 5: 'Tx5', 6: 'Tx6', 0: 'Free' };
  function renderQso() {
    var q = status.qso, box = $('f8Msgs');
    if (!box.dataset.built) {
      var h = '';
      [1, 2, 3, 4, 5, 6, 0].forEach(function (s) {
        h += '<input type="radio" name="f8Step" value="' + s + '" id="f8Step' + s + '"><label for="f8Step' + s + '">' + STEP_NAMES[s] + '</label>' +
          (s === 0 ? '<input type="text" id="f8Custom" placeholder="free text, 13 characters (A-Z 0-9 + - . / ?)" maxlength="13">' : '<div class="m" id="f8Msg' + s + '"></div>');
      });
      box.innerHTML = h; box.dataset.built = '1';
      Array.prototype.forEach.call(box.querySelectorAll('input[name=f8Step]'), function (r) {
        r.addEventListener('change', function () { api('POST', '/tx', { step: Number(r.value) }).then(pollStatus).catch(function (e) { flash('f8TxErr', e.message); }); });
      });
      $('f8Custom').addEventListener('change', function () { api('POST', '/tx', { custom: $('f8Custom').value, step: 0 }).then(pollStatus).catch(function (e) { flash('f8TxErr', e.message); }); });
    }
    [1, 2, 3, 4, 5, 6].forEach(function (s) {
      var el = $('f8Msg' + s); el.textContent = (s !== 6 && !q.dx) ? '(no DX call)' : q.messages[s];
      el.classList.toggle('cur', q.step === s);
    });
    var r = $('f8Step' + q.step); if (r && !r.checked) r.checked = true;
    if (document.activeElement !== $('f8Custom')) $('f8Custom').value = q.custom || '';
    if (document.activeElement !== $('f8Dx')) $('f8Dx').value = q.dx || '';
    if (document.activeElement !== $('f8DxGrid')) $('f8DxGrid').value = q.dxGrid || '';
    if (document.activeElement !== $('f8Rpt')) $('f8Rpt').value = q.rptSent == null ? '' : q.rptSent;
    if (document.activeElement !== $('f8Period')) $('f8Period').value = String(q.txPeriod);
    var en = $('f8Enable'); en.classList.toggle('on', !!status.tx.on); en.textContent = status.tx.on ? 'Tx enabled' : 'Enable Tx';
    $('f8TxNote').textContent = !status.tx.allowed ? 'Transmit allowed is off (Radio & audio) - nothing goes out' : (status.tx.note || (status.tx.on ? 'next: ' + (q.current || '') : ''));
    $('f8SumQso').textContent = q.dx ? q.dx + ' - ' + STEP_NAMES[q.step] : (q.step === 6 ? 'CQ' : '');
    var lp = status.logPending, lb = $('f8LogBox');
    lb.classList.toggle('on', !!lp);
    if (lp) $('f8LogWhat').textContent = 'QSO with ' + lp.call + (lp.grid ? ' (' + lp.grid + ')' : '') + ' - sent ' + snrStr(lp.rptSent) + ', got ' + snrStr(lp.rptRcvd) + '. Log it?';
    if (status.tx.error) flash('f8TxErr', status.tx.error);
  }
  $('f8Dx').addEventListener('change', function () { api('POST', '/tx', { dx: $('f8Dx').value }).then(pollStatus); });
  $('f8DxGrid').addEventListener('change', function () { api('POST', '/tx', { dxGrid: $('f8DxGrid').value }).then(pollStatus); });
  $('f8Rpt').addEventListener('change', function () { api('POST', '/tx', { rptSent: Number($('f8Rpt').value) }).then(pollStatus); });
  $('f8Period').addEventListener('change', function () { api('POST', '/tx', { txPeriod: Number($('f8Period').value) }).then(pollStatus); });
  $('f8Enable').addEventListener('click', function () {
    api('POST', '/tx', { enable: !(status && status.tx.on) }).then(pollStatus).catch(function (e) { flash('f8TxErr', e.message); });
  });
  function haltNow() { txNext = null; renderTxBar(); return api('POST', '/halt').then(pollStatus); }
  $('f8Halt').addEventListener('click', haltNow);
  $('f8HaltBig').addEventListener('click', haltNow);
  $('f8Cq').addEventListener('click', function () { api('POST', '/cq').then(pollStatus).catch(function (e) { flash('f8TxErr', e.message); }); });
  $('f8LogBtn').addEventListener('click', function () {
    var q = status && status.qso; if (!q || !q.dx) return flash('f8TxErr', 'no DX call to log');
    api('POST', '/log', { call: q.dx, grid: q.dxGrid, rptSent: q.rptSent, rptRcvd: q.rptRcvd }).then(function () { flash('f8TxErr', 'logged ' + q.dx, true); }).catch(function (e) { flash('f8TxErr', e.message); });
  });
  $('f8LogYes').addEventListener('click', function () { api('POST', '/log', { pending: true, comment: $('f8LogComment').value }).then(function () { $('f8LogComment').value = ''; flash('f8TxErr', 'logged', true); pollStatus(); }).catch(function (e) { flash('f8TxErr', e.message); }); });
  $('f8LogNo').addEventListener('click', function () { api('DELETE', '/log/pending').then(pollStatus); });

  // ---------- HALT bar ----------
  var txNext = null;
  function renderTxBar() {
    var bar = $('f8TxBar');
    if (!txNext) { bar.classList.remove('on', 'keyed'); return; }
    var ms = txNext.at - Date.now(), keyed = txNext.state === 'transmitting' || ms <= 0;
    bar.classList.add('on'); bar.classList.toggle('keyed', keyed);
    $('f8TxCount').textContent = keyed ? 'TRANSMITTING' : Math.ceil(ms / 1000) + ' s';
    $('f8TxWhat').textContent = (keyed ? '' : 'Transmitting in ' + Math.ceil(ms / 1000) + ' s: ') + (txNext.text || '');
  }
  setInterval(renderTxBar, 200);

  // ---------- right-click menu (map, heard stations, band activity) ----------
  var callMenu = null;
  function closeCallMenu() { if (callMenu) { callMenu.remove(); callMenu = null; } }
  document.addEventListener('mousedown', function (e) { if (callMenu && !callMenu.contains(e.target)) closeCallMenu(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeCallMenu(); });
  function showCallMenu(x, y, call, line) {
    closeCallMenu();
    var c = calls.filter(function (k) { return k.call === call; })[0] || {};
    var m = document.createElement('div'); m.className = 'ft8-menu';
    var h = '<div class="mHead">' + esc(call) + ' <span>' + esc(c.grid || (line && line.grid) || '') + ' ' + snrStr(line ? line.snr : c.snr) + ' dB</span></div>';
    h += '<div class="mGroup">Transmit (opposite slot to theirs)</div>';
    h += '<div class="mItem tx" data-step="1">Call ' + esc(call) + '<small>Tx1 with my grid</small></div>';
    h += '<div class="mItem tx" data-step="2">Send report<small>Tx2</small></div>';
    h += '<div class="mItem tx" data-step="3">Send R + report<small>Tx3</small></div>';
    h += '<div class="mItem tx" data-step="4">Send ' + (settings.rr73 ? 'RR73' : 'RRR') + '<small>Tx4</small></div>';
    h += '<div class="mItem tx" data-step="5">Send 73<small>Tx5</small></div>';
    h += '<div class="mGroup">Station</div>';
    h += '<div class="mItem" data-act="select">Put in DX call (no Tx)</div>';
    if (line || c.freq) h += '<div class="mItem" data-act="rx">Move Rx to ' + (line ? line.freq : c.freq) + ' Hz</div>';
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
      openSection('qso');
      if (it.dataset.step) {
        api('POST', '/call', { call: call, seq: line ? line.seq : undefined, step: Number(it.dataset.step) }).then(function (r2) { if (r2.note) flash('f8TxErr', r2.note); pollStatus(); })
          .catch(function (er) { flash('f8TxErr', er.message); });
      } else if (it.dataset.act === 'select') {
        api('POST', '/call', { call: call, seq: line ? line.seq : undefined, enable: false }).then(pollStatus).catch(function (er) { flash('f8TxErr', er.message); });
      } else if (it.dataset.act === 'rx') {
        setFreq({ rxHz: line ? line.freq : c.freq });
      } else if (it.dataset.act === 'log') {
        api('POST', '/log', { call: call }).then(function () { flash('f8TxErr', 'logged ' + call, true); }).catch(function (er) { flash('f8TxErr', er.message); });
      }
    });
  }

  // ---------- heard stations ----------
  function myPos() { return status && status.myGrid ? gridCenter(status.myGrid) : null; }
  function distKm(a, b) {
    var R = 6371, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function renderCalls() {
    var me = myPos();
    calls.forEach(function (c) { c.dist = me && c.pos ? Math.round(distKm(me, c.pos)) : null; });
    var list = calls.slice().sort(function (a, b) {
      var x = a[sortKey], y = b[sortKey];
      if (x == null) return 1; if (y == null) return -1;
      return (x < y ? -1 : x > y ? 1 : 0) * sortDir;
    });
    var dx = status && status.qso ? status.qso.dx : '';
    $('f8Calls').innerHTML = list.map(function (c) {
      return '<tr data-c="' + esc(c.call) + '" class="' + (c.call === dx ? 'sel' : '') + '"><td>' + esc(c.call) + '</td><td>' + esc(c.grid) +
        '</td><td>' + snrStr(c.snr) + '</td><td>' + ago(c.utc) + '</td><td>' + (c.freq || '') + '</td><td>' + (c.dist == null ? '' : c.dist) +
        '</td><td style="color:#ff9a3c">' + (c.heardMe ? ago(c.heardMe) : '') + '</td></tr>';
    }).join('');
    $('f8SumCalls').textContent = calls.length + ' heard';
  }
  Array.prototype.forEach.call(panel.querySelectorAll('table.jTbl th'), function (th) {
    th.addEventListener('click', function () {
      var k = th.dataset.k;
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = (k === 'call' || k === 'grid' || k === 'freq' || k === 'dist') ? 1 : -1; }
      renderCalls();
    });
  });
  $('f8Calls').addEventListener('click', function (e) {
    var tr = e.target.closest('tr'); if (!tr) return;
    api('POST', '/call', { call: tr.dataset.c, enable: false }).then(pollStatus).catch(function (er) { flash('f8TxErr', er.message); });
  });
  $('f8Calls').addEventListener('contextmenu', function (e) {
    var tr = e.target.closest('tr'); if (!tr) return;
    e.preventDefault(); showCallMenu(e.clientX, e.clientY, tr.dataset.c);
  });
  function pollCalls() { api('GET', '/calls').then(function (list) { calls = list; renderCalls(); drawStations(); }).catch(function () {}); }

  // ---------- settings controls ----------
  function bind(id, fn, ev) { $(id).addEventListener(ev || 'change', function () { save(fn($(id))).catch(function (e) { flash('f8RadioErr', e.message); flash('f8TxErr', e.message); }); }); }
  bind('f8Call', function (el) { el.value = el.value.toUpperCase().trim(); return { callsign: el.value }; });
  bind('f8Grid', function (el) { el.value = el.value.toUpperCase().trim(); return { gridManual: el.value }; });
  bind('f8GridGps', function (el) { return { gridFromGps: el.checked }; });
  bind('f8In', function (el) { return { audioIn: el.value }; });
  bind('f8Out', function (el) { return { audioOut: el.value }; });
  bind('f8Radio', function (el) { return { radioId: el.value }; });
  bind('f8Rx', function (el) { return { rxEnabled: el.checked }; });
  bind('f8Tx', function (el) { return { txEnabled: el.checked }; });
  $('f8TxLevel').addEventListener('input', function () { $('f8TxLevelVal').textContent = $('f8TxLevel').value + '%'; });
  bind('f8TxLevel', function (el) { return { txLevel: parseInt(el.value, 10) }; });
  bind('f8TxTiming', function (el) { return { txTimingMs: parseInt(el.value, 10) || 0 }; });
  bind('f8DecLo', function (el) { return { decodeLo: parseInt(el.value, 10) }; });
  bind('f8DecHi', function (el) { return { decodeHi: parseInt(el.value, 10) }; });
  bind('f8AutoSeq', function (el) { return { autoSeq: el.checked }; });
  bind('f8CallFirst', function (el) { return { callFirst: el.checked }; });
  bind('f8TxFirst', function (el) { return { txFirst: el.checked }; });
  bind('f8SkipTx1', function (el) { return { skipTx1: el.checked }; });
  bind('f8Rr73', function (el) { return { rr73: el.checked }; });
  bind('f8Dis73', function (el) { return { disableAfter73: el.checked }; });
  bind('f8CqMod', function (el) { el.value = el.value.toUpperCase().trim(); return { cqMod: el.value }; });
  bind('f8Watchdog', function (el) { return { watchdogMin: parseInt(el.value, 10) || 0 }; });
  bind('f8AutoLog', function (el) { return { autoLog: el.checked }; });
  bind('f8Drift', function (el) { return { clock: { driftMs: parseInt(el.value, 10) || 0 } }; });
  bind('f8AutoSync', function (el) { return { clock: { autoSync: el.checked } }; });
  bind('f8GpsSync', function (el) { return { clock: { gpsSync: el.checked } }; });
  $('f8GpsNow').addEventListener('click', function () {
    api('POST', '/clock/gps').then(function (r) { settings.clock.driftMs = r.driftMs; $('f8Drift').value = r.driftMs; flash('f8ClockErr', 'set from GPS: ' + r.driftMs + ' ms', true); })
      .catch(function (e) { flash('f8ClockErr', e.message); });
  });
  $('f8DriftZero').addEventListener('click', function () { save({ clock: { driftMs: 0 } }).then(function () { $('f8Drift').value = 0; }); });
  bind('f8SchedOn', function (el) { return { schedule: { enabled: el.checked } }; });
  var MAPIDS = { f8MapShow: 'show', f8MapLabels: 'labels', f8MapSnr: 'snrColors', f8MapLines: 'qsoLines', f8MapGlow: 'txGlow', f8MapHeard: 'heardMeRing', f8MapGrid: 'gridOverlay' };
  Object.keys(MAPIDS).forEach(function (id) {
    $(id).addEventListener('change', function () {
      var d = {}; d[MAPIDS[id]] = $(id).checked; settings.display[MAPIDS[id]] = $(id).checked; drawAll();
      save({ display: d });
    });
  });
  $('f8MapHeardColor').addEventListener('input', function () { settings.display.heardMeColor = $('f8MapHeardColor').value; renderSummaries(); });
  $('f8MapHeardColor').addEventListener('change', function () { save({ display: { heardMeColor: $('f8MapHeardColor').value } }); });
  $('f8MapAge').addEventListener('change', function () { settings.display.stationAgeMin = parseInt($('f8MapAge').value, 10); drawAll(); save({ display: { stationAgeMin: settings.display.stationAgeMin } }); });
  bind('f8Lookup', function (el) { return { lookupGrids: el.checked }; });
  $('f8ClearCalls').addEventListener('click', function () { api('POST', '/clear', { what: 'calls' }).then(function () { calls = []; onAir = []; renderCalls(); drawAll(); }); });
  [['f8AlMe', 'myCall'], ['f8AlCq', 'cq'], ['f8AlNew', 'newCall'], ['f8AlSound', 'sound']].forEach(function (x) {
    bind(x[0], function (el) { var a = {}; a[x[1]] = el.checked; return { alerts: a }; });
  });
  bind('f8LogAll', function (el) { return { logging: { all: el.checked } }; });

  // schedule list
  function renderSchedule() {
    var e = settings.schedule.entries || [];
    $('f8Sched').innerHTML = e.map(function (x, i) {
      return '<div class="jRow"><span class="t">' + esc(x.time) + ' UTC</span><span class="x">' + (Number(x.dialHz) / 1e6).toFixed(3) + ' MHz</span><span data-rm="' + i + '" style="color:#ff9a9a">remove</span></div>';
    }).join('') || '<div class="jNote" style="padding:4px;">No entries.</div>';
  }
  $('f8Sched').addEventListener('click', function (e) {
    var i = e.target.dataset.rm; if (i === undefined) return;
    var entries = settings.schedule.entries.slice(); entries.splice(Number(i), 1);
    save({ schedule: { entries: entries } }).then(renderSchedule);
  });
  $('f8SchedAdd').addEventListener('click', function () {
    var t = $('f8SchedTime').value.trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return flash('f8SchedErr', 'time must be HH:MM (UTC)');
    var entries = (settings.schedule.entries || []).concat([{ time: t, dialHz: Number($('f8SchedBand').value) }]);
    entries.sort(function (a, b) { return a.time < b.time ? -1 : 1; });
    save({ schedule: { entries: entries } }).then(renderSchedule);
  });

  function fillDevices() {
    return api('GET', '/devices').then(function (d) {
      [['f8In', d.in, settings.audioIn], ['f8Out', d.out, settings.audioOut]].forEach(function (x) {
        var sel = $(x[0]); sel.innerHTML = '<option value="">(none)</option>';
        var names = x[1].map(function (dev) { return dev.name; });
        if (x[2] && names.indexOf(x[2]) < 0) names.push(x[2]);
        names.forEach(function (n) { var o = document.createElement('option'); o.value = n; o.textContent = n + (x[1].some(function (dv) { return dv.name === n; }) ? '' : ' (not plugged in)'); sel.appendChild(o); });
        sel.value = x[2] || '';
      });
    }).catch(function (e) { $('f8RadioErr').textContent = 'Sound cards: ' + e.message; });
  }
  function fillRadios() {
    return api('GET', '/radios').then(function (list) {
      var sel = $('f8Radio'), cur = settings.radioId;
      sel.innerHTML = '<option value="">(none - VOX / tune by hand)</option>' + list.map(function (r) { return '<option value="' + esc(r.id) + '">' + esc(r.name) + (r.connected ? '' : ' (disconnected)') + '</option>'; }).join('');
      if (cur && !list.some(function (r) { return r.id === cur; })) sel.innerHTML += '<option value="' + esc(cur) + '">(radio no longer in Radio Control)</option>';
      sel.value = cur || '';
    }).catch(function () {});
  }
  function applySettingsToControls() {
    var s = settings, d = s.display;
    $('f8Call').value = s.callsign || ''; $('f8GridGps').checked = !!s.gridFromGps; showGrid();
    $('f8Rx').checked = !!s.rxEnabled; $('f8Tx').checked = !!s.txEnabled;
    $('f8TxLevel').value = s.txLevel; $('f8TxLevelVal').textContent = s.txLevel + '%'; $('f8TxTiming').value = s.txTimingMs || 0;
    $('f8DecLo').value = s.decodeLo; $('f8DecHi').value = s.decodeHi;
    $('f8Dial').value = (s.dialHz / 1e6).toFixed(3); $('f8RxHz').value = s.rxHz; $('f8TxHz').value = s.txHz; $('f8HoldTx').checked = !!s.holdTxFreq;
    $('f8AutoSeq').checked = !!s.autoSeq; $('f8CallFirst').checked = !!s.callFirst; $('f8TxFirst').checked = !!s.txFirst; $('f8SkipTx1').checked = !!s.skipTx1;
    $('f8Rr73').checked = !!s.rr73; $('f8Dis73').checked = !!s.disableAfter73; $('f8CqMod').value = s.cqMod || ''; $('f8Watchdog').value = s.watchdogMin; $('f8AutoLog').checked = !!s.autoLog;
    $('f8Drift').value = s.clock.driftMs || 0; $('f8AutoSync').checked = !!s.clock.autoSync; $('f8GpsSync').checked = !!s.clock.gpsSync;
    $('f8SchedOn').checked = !!s.schedule.enabled;
    Object.keys(MAPIDS).forEach(function (id) { $(id).checked = d[MAPIDS[id]] !== false && !!d[MAPIDS[id]]; });
    $('f8MapHeardColor').value = d.heardMeColor || '#ff9a3c'; $('f8MapAge').value = String(d.stationAgeMin || 60);
    $('f8Lookup').checked = s.lookupGrids !== false;
    var a = s.alerts; $('f8AlMe').checked = !!a.myCall; $('f8AlCq').checked = !!a.cq; $('f8AlNew').checked = !!a.newCall; $('f8AlSound').checked = !!a.sound;
    $('f8LogAll').checked = !!s.logging.all;
    applySections(); renderBands(); renderSchedule(); drawMarkers(); renderSummaries(); renderHl();
  }
  function renderSummaries() {
    if (!settings) return;
    var s = settings;
    $('f8SumBand').textContent = (s.dialHz / 1e6).toFixed(3) + ' MHz, Rx ' + s.rxHz + ' / Tx ' + s.txHz + ' Hz';
    $('f8SumStation').textContent = (s.callsign || 'no callsign') + (status && status.myGrid ? ' ' + status.myGrid : '');
    $('f8SumRadio').textContent = (s.audioIn ? 'RX ' + (s.rxEnabled ? 'on' : 'off') : 'no input') + ' - TX ' + (s.txEnabled ? 'allowed' : 'not allowed');
    $('f8SumClock').textContent = (s.clock.driftMs || 0) + ' ms' + (s.clock.gpsSync ? ' (GPS)' : s.clock.autoSync ? ' (auto)' : '');
    $('f8SumSched').textContent = s.schedule.enabled ? (s.schedule.entries || []).length + ' entries' : 'off';
    $('f8SumMap').textContent = s.display.show ? 'shown' : 'hidden';
    document.documentElement.style.setProperty('--ft8-heard-color', s.display.heardMeColor || '#ff9a3c');
  }

  // ---------- status ----------
  function renderStatus() {
    var s = status, st = settings;
    $('f8StRx').textContent = !s.running ? 'module stopped' : !st.audioIn ? 'no input picked' : !st.rxEnabled ? 'off' : s.rx.on ? 'decoding' : (s.rx.error || 'starting');
    $('f8StLevel').style.width = Math.min(100, s.rx.peak || 0) + '%';
    $('f8StLevel').style.background = (s.rx.peak || 0) > 95 ? '#ff6b6b' : (s.rx.peak || 0) < 3 ? '#ffcc33' : '#6effb0';
    $('f8StTx').textContent = !s.tx.allowed ? 'not allowed' : s.tx.busy ? 'TRANSMITTING' : s.tx.on ? 'Tx on (' + (s.qso.txPeriod ? 'odd' : 'even') + ')' : 'Tx off';
    $('f8StTx').style.color = s.tx.busy ? '#ff9a9a' : '';
    var c = s.clock;
    $('f8StClock').textContent = hms(c.utc) + ' ' + (c.slotPeriod ? 'odd' : 'even') + ' ' + c.slotSec + 's' + (c.avgDtSec !== null ? ' dt ' + (c.avgDtSec >= 0 ? '+' : '') + c.avgDtSec.toFixed(1) : '');
    $('f8StClock').style.color = c.avgDtSec !== null && Math.abs(c.avgDtSec) > 1 ? '#ffcc33' : '';
    $('f8StFreq').textContent = (s.dialHz / 1e6).toFixed(3) + ' Rx ' + s.rxHz + ' Tx ' + s.txHz;
    $('f8ClockInfo').textContent = 'Correction ' + (c.driftMs || 0) + ' ms. ' + (c.avgDtSec === null ? 'No decodes in the last 10 minutes to check against.' :
      'Average DT of the last ' + c.samples + ' decodes: ' + (c.avgDtSec >= 0 ? '+' : '') + c.avgDtSec.toFixed(2) + ' s' + (Math.abs(c.avgDtSec) > 1 ? ' - your clock looks off; sync it.' : ' - looks fine.')) +
      (c.gps ? (c.gps.offsetMs === null ? ' GPS time: none right now.' : ' GPS says ' + c.gps.offsetMs + ' ms.') : '');
    renderQso();
  }
  // the grid box shows the GPS grid (read-only) while "Grid from GPS module" is on and the GPS has a position
  function showGrid() {
    var g = $('f8Grid');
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
    return api('GET', '/status').then(function (s) {
      status = s; renderStatus(); setOnAir(s.onAir || []); showGrid();
      txNext = s.txNext ? Object.assign({ at: Date.now() + s.txNext.inMs }, s.txNext) : null;
      renderTxBar();
    }).catch(function () {});
  }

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
      if (alertSeq < 0) { alertSeq = r.seq; return; }
      alertSeq = r.seq;
      if (!r.alerts.length) return;
      var a = r.alerts[r.alerts.length - 1], d = a.detail || {};
      toast.textContent = { myCall: 'FT8: ' + (d.text || ''), cq: 'FT8: ' + (d.text || 'CQ ' + d.call), newCall: 'FT8: new station ' + d.call }[a.type] || ('FT8: ' + a.type);
      toast.style.display = 'block';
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
    var me = myPos(), h = '<b>' + esc(c.call) + '</b><br>';
    h += 'Grid ' + esc(c.grid || '?') + (c.gridSource === 'lookup' ? ' <span style="color:#8fa8bd">(looked up)</span>' : '') + '<br>';
    h += 'SNR ' + snrStr(c.snr) + ' dB · ' + (c.freq || '') + ' Hz · ' + (c.period ? 'odd' : 'even') + ' slots<br>';
    if (me && c.pos) { var km = distKm(me, c.pos); h += 'Distance ' + (km * 0.621371).toFixed(0) + ' mi (' + km.toFixed(0) + ' km)<br>'; }
    if (c.heardMe) h += '<span style="color:#ff9a3c">Heard me</span> ' + ago(c.heardMe) + ' ago<br>';
    if (c.text) h += '<span style="color:#cde">' + esc(c.text) + '</span><br>';
    h += '<span style="color:#8fa8bd">Heard ' + ago(c.utc) + ' ago</span>';
    return '<div class="ft8-popup">' + h + '</div>';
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
          var wrap = document.createElement('div'); wrap.className = 'ft8-wrap';
          var dot = document.createElement('div'); dot.className = 'ft8-dot';
          ['', ' g2', ' g3'].forEach(function (g) { var r = document.createElement('span'); r.className = 'ft8-glow' + g; dot.appendChild(r); });
          var label = document.createElement('div'); label.className = 'ft8-label';
          wrap.appendChild(dot); wrap.appendChild(label);
          var popup = new maplibregl.Popup({ offset: 10, className: 'ft8-popup', maxWidth: '320px' });
          var mk2 = new maplibregl.Marker({ element: wrap }).setLngLat([c.pos.lon, c.pos.lat]).setPopup(popup).addTo(window.map);
          wrap.addEventListener('contextmenu', function (e) { e.preventDefault(); e.stopPropagation(); showCallMenu(e.clientX, e.clientY, c.call); });
          m = markers[c.call] = { marker: mk2, wrap: wrap, dot: dot, label: label, popup: popup };
        }
        m.marker.setLngLat([c.pos.lon, c.pos.lat]);
        m.dot.style.background = snrColor(c.snr);
        m.label.textContent = c.call;
        m.label.style.display = d.labels ? '' : 'none';
        m.label.style.color = status && status.qso && c.call === status.qso.dx ? '#6effb0' : '';
        m.wrap.classList.toggle('ft8-tx', !!(d.txGlow !== false && glowing[c.call]));
        m.wrap.classList.toggle('ft8-heard', !!(d.heardMeRing && c.heardMe && now - c.heardMe < 3600000));
        m.popup.setHTML(popupHtml(c));
      });
    }
    Object.keys(markers).forEach(function (k) { if (!seen[k]) { markers[k].marker.remove(); delete markers[k]; } });
  }
  function styleReady(map) { return !!(map && map.style && map.style._loaded); }

  // on the air: moving dashed line sender -> recipient, radiating glow for CQ
  var onAir = [], glowing = {}, airRaf = null;
  function setOnAir(list) {
    var now = Date.now();
    onAir = list.map(function (a) { return { from: a.from, to: a.to, glow: a.glow, until: now + a.leftMs }; });
    var known = {}; calls.forEach(function (c) { known[c.call] = 1; });
    if (onAir.some(function (a) { return !known[a.from]; })) pollCalls();
    updateGlow();
    if (onAir.length && !airRaf) airRaf = requestAnimationFrame(airFrame);
  }
  function updateGlow() {
    var now = Date.now(), g = {}, on = settings && settings.display.show && settings.display.txGlow !== false;
    onAir.forEach(function (a) { if (a.glow && a.until > now) g[a.from] = 1; });
    glowing = g;
    Object.keys(markers).forEach(function (k) { markers[k].wrap.classList.toggle('ft8-tx', !!(on && g[k])); });
  }
  var DASH = 10, GAP = 8, SPEED = 40;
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
        var t0 = 0, t1 = 1, mg = 50;
        [[-dx, p.x + mg], [dx, cw + mg - p.x], [-dy, p.y + mg], [dy, ch + mg - p.y]].forEach(function (c) {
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
    if (map.getSource('ft8-air')) map.getSource('ft8-air').setData(data);
    else {
      map.addSource('ft8-air', { type: 'geojson', data: data });
      map.addLayer({ id: 'ft8-air', type: 'line', source: 'ft8-air', layout: { 'line-cap': 'round' }, paint: { 'line-color': '#ffcc33', 'line-width': 3 } });
    }
    if (onAir.length) airRaf = requestAnimationFrame(airFrame);
  }

  // Maidenhead grid overlay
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
            var el = document.createElement('div'); el.className = 'ft8-gridlabel'; el.textContent = gridOf(lo, la, level);
            gridLabels.push(new maplibregl.Marker({ element: el }).setLngLat([lo, la]).addTo(map));
          }
        }
      }
    }
    var data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('ft8-grid')) map.getSource('ft8-grid').setData(data);
    else {
      map.addSource('ft8-grid', { type: 'geojson', data: data });
      map.addLayer({ id: 'ft8-grid', type: 'line', source: 'ft8-grid', paint: { 'line-color': '#9fc3e0', 'line-width': 1, 'line-opacity': 0.35 } });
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
      pollStatus(); pollCalls(); pollDecodes(); pollAlerts();
      setInterval(pollStatus, 1000);
      setInterval(pollWaterfall, 400);
      setInterval(pollDecodes, 1000);
      setInterval(pollCalls, 3000);
      setInterval(pollAlerts, 2000);
      setInterval(fillRadios, 15000);
      var onMap = function () {
        drawAll();
        window.map.on('moveend', drawGridOverlay);
        window.map.on('styledata', function () { if (!window.map.getSource('ft8-grid')) drawGridOverlay(); });
      };
      if (window.map) onMap(); else window.addEventListener('allmap:mapReady', onMap);
    });
  }
  start();
})();
