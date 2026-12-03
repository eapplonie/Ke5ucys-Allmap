// Winlink panel: callsign / password / grid, gateways + Connect with the live
// session log, mail (newest received, write, mailbox), weather requests
// (Winlink catalog, Saildocs), radio setup per way. Settings live server-side.
(function () {
  var API = '/api/modules/winlink';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('winlinkPanel')) return;
  function api(method, url, body) {
    return fetch(API + url, { method: method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) { if (!r.ok) throw new Error(b.error || ('HTTP ' + r.status)); return b; });
    });
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function ago(ms) { var s = Math.round((Date.now() - ms) / 1000); return s < 90 ? s + ' s ago' : s < 5400 ? Math.round(s / 60) + ' min ago' : s < 172800 ? Math.round(s / 3600) + ' h ago' : Math.round(s / 86400) + ' d ago'; }
  var WAY = { packet: 'Packet', kiss: 'Packet (KISS)', ardop: 'ARDOP', vara: 'VARA', telnet: 'Telnet' };
  var settings = null, editing = null, lastLine = 0;
  function note(t, bad) { var e = $('wlStatus'); e.textContent = t; e.style.color = bad ? '#ff9a9a' : ''; }
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { note(e.message, true); }); }

  function fillDevices() {
    return Promise.all([api('GET', '/radios').catch(function () { return []; }), api('GET', '/audio-devices').catch(function () { return { in: [], out: [] }; })]).then(function (r) {
      var radios = r[0], dev = r[1];
      var ro = '<option value="">- VOX / no PTT -</option>' + radios.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>'; }).join('');
      ['wlPkRadio', 'wlArRadio', 'wlVaRadio'].forEach(function (id) { $(id).innerHTML = ro; });
      $('wlPkIn').innerHTML = '<option value="">- audio in -</option>' + (dev.in || []).map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('');
      $('wlPkOut').innerHTML = '<option value="">- audio out -</option>' + (dev.out || []).map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('');
      render();
    });
  }
  function render() {
    if (!settings) return;
    var s = settings;
    if (editing !== 'wlCall') $('wlCall').value = s.mycall;
    $('wlPass').placeholder = s.hasPassword ? '(set - type to change)' : '(not set)';
    $('wlGps').checked = !!s.useGps;
    if (editing !== 'wlGrid') $('wlGrid').value = s.grid;
    $('wlPkRadio').value = s.packet.radioId; $('wlPkIn').value = s.packet.audioIn; $('wlPkOut').value = s.packet.audioOut;
    if (editing !== 'wlPkLevel') $('wlPkLevel').value = s.packet.txLevel;
    if (editing !== 'wlPkDelay') $('wlPkDelay').value = s.packet.txDelayMs;
    $('wlPkCat').checked = !!s.packet.catTune;
    if (editing !== 'wlKissHost') $('wlKissHost').value = s.kiss.host;
    if (editing !== 'wlKissPort') $('wlKissPort').value = s.kiss.port;
    if (editing !== 'wlArHost') $('wlArHost').value = s.ardop.host;
    if (editing !== 'wlArPort') $('wlArPort').value = s.ardop.port;
    $('wlArRadio').value = s.ardop.radioId; $('wlArBw').value = s.ardop.bandwidth || '500MAX'; $('wlArCat').checked = !!s.ardop.catTune;
    if (editing !== 'wlVaHost') $('wlVaHost').value = s.vara.host;
    if (editing !== 'wlVaPort') $('wlVaPort').value = s.vara.port;
    $('wlVaRadio').value = s.vara.radioId; $('wlVaCat').checked = !!s.vara.catTune;
    var col = (s.ui && s.ui.collapsed) || {};
    Array.prototype.forEach.call(document.querySelectorAll('#winlinkPanel [data-sec]'), function (h) {
      var k = h.getAttribute('data-sec'), shut = !!col[k];
      h.classList.toggle('shut', shut);
      document.querySelector('#winlinkPanel [data-body="' + k + '"]').classList.toggle('shut', shut);
    });
    var gb = $('wlGws');
    gb.innerHTML = s.gateways.length ? '' : '<div class="wlSub" style="margin-bottom:4px;">No gateways yet - add one below.</div>';
    s.gateways.forEach(function (g) {
      var d = document.createElement('div');
      d.className = 'wlGw';
      d.innerHTML = '<span><b>' + esc(g.call) + '</b> <span class="wlSub">' + esc(WAY[g.transport] || g.transport) + (g.freqKHz ? ' ' + g.freqKHz + ' kHz' : '') + (g.via ? ' via ' + esc(g.via) : '') + '</span></span>' +
        '<button class="wlBtn go" title="Connect: send what is in the outbox, receive what is waiting (this transmits)">Connect</button><button class="wlBtn" title="Remove this gateway">x</button>';
      d.children[1].addEventListener('click', function () { lastLine = 0; $('wlLog').textContent = ''; api('POST', '/connect', { id: g.id }).catch(function (e) { note(e.message, true); }); });
      d.children[2].addEventListener('click', function () { if (confirm('Remove ' + g.call + '?')) api('DELETE', '/gateways/' + g.id).then(load); });
      gb.appendChild(d);
    });
  }
  function load() { return api('GET', '/settings').then(function (s) { settings = s; render(); }); }
  function track(id) { $(id).addEventListener('focus', function () { editing = id; }); $(id).addEventListener('blur', function () { if (editing === id) editing = null; }); }
  ['wlCall', 'wlGrid', 'wlPkLevel', 'wlPkDelay', 'wlKissHost', 'wlKissPort', 'wlArHost', 'wlArPort', 'wlVaHost', 'wlVaPort'].forEach(track);
  $('wlCall').addEventListener('change', function (e) { editing = null; put({ mycall: e.target.value }); });
  $('wlPass').addEventListener('change', function (e) { var v = e.target.value; e.target.value = ''; if (v) put({ password: v }).then(function () { note('Password saved'); }); });
  $('wlGps').addEventListener('change', function (e) { put({ useGps: e.target.checked }); });
  $('wlGrid').addEventListener('change', function (e) { editing = null; put({ grid: e.target.value }); });
  var bind = function (id, key, field, conv) { $(id).addEventListener('change', function (e) { editing = null; var o = {}; o[key] = {}; o[key][field] = conv ? conv(e.target) : e.target.value; put(o); }); };
  bind('wlPkRadio', 'packet', 'radioId'); bind('wlPkIn', 'packet', 'audioIn'); bind('wlPkOut', 'packet', 'audioOut');
  bind('wlPkLevel', 'packet', 'txLevel', function (t) { return +t.value; }); bind('wlPkDelay', 'packet', 'txDelayMs', function (t) { return +t.value; });
  bind('wlPkCat', 'packet', 'catTune', function (t) { return t.checked; });
  bind('wlKissHost', 'kiss', 'host'); bind('wlKissPort', 'kiss', 'port', function (t) { return +t.value; });
  bind('wlArHost', 'ardop', 'host'); bind('wlArPort', 'ardop', 'port', function (t) { return +t.value; }); bind('wlArRadio', 'ardop', 'radioId'); bind('wlArBw', 'ardop', 'bandwidth');
  bind('wlArCat', 'ardop', 'catTune', function (t) { return t.checked; });
  bind('wlVaHost', 'vara', 'host'); bind('wlVaPort', 'vara', 'port', function (t) { return +t.value; }); bind('wlVaRadio', 'vara', 'radioId');
  bind('wlVaCat', 'vara', 'catTune', function (t) { return t.checked; });
  Array.prototype.forEach.call(document.querySelectorAll('#winlinkPanel [data-sec]'), function (h) {
    h.addEventListener('click', function () { var o = {}; o[h.getAttribute('data-sec')] = !h.classList.contains('shut'); put({ ui: { collapsed: o } }); });
  });
  $('wlAddGw').addEventListener('click', function () {
    api('POST', '/gateways', { call: $('wlNewCall').value, transport: $('wlNewWay').value, freqKHz: parseFloat($('wlNewFreq').value) || null, via: $('wlNewVia').value })
      .then(function () { $('wlNewCall').value = ''; $('wlNewFreq').value = ''; $('wlNewVia').value = ''; return load(); }).catch(function (e) { note(e.message, true); });
  });
  $('wlAbort').addEventListener('click', function () { api('POST', '/abort').catch(function () {}); });
  // compose
  $('wlCompose').addEventListener('click', function () { $('wlCompWin').style.display = 'block'; });
  $('wlCompCancel').addEventListener('click', function () { $('wlCompWin').style.display = 'none'; });
  $('wlCompSend').addEventListener('click', function () {
    api('POST', '/outbox', { to: $('wlTo').value, cc: $('wlCc').value, subject: $('wlSubj').value, body: $('wlBodyIn').value }).then(function () {
      $('wlCompWin').style.display = 'none'; ['wlTo', 'wlCc', 'wlSubj', 'wlBodyIn'].forEach(function (id) { $(id).value = ''; }); pollMail();
    }).catch(function (e) { alert(e.message); });
  });
  $('wlMailbox').addEventListener('click', function () { window.open('/modules/winlink/mailbox.html', '_blank'); });
  // weather requests
  var done = function (t) { return function () { note(t + ' - in the outbox, goes out on the next connection'); pollMail(); }; };
  $('wlCatList').addEventListener('click', function () { api('POST', '/catalog-request', { items: 'LIST' }).then(done('Catalog request')).catch(function (e) { note(e.message, true); }); });
  $('wlCatReq').addEventListener('click', function () { api('POST', '/catalog-request', { items: $('wlCatItems').value }).then(function () { $('wlCatItems').value = ''; }).then(done('Catalog request')).catch(function (e) { note(e.message, true); }); });
  $('wlSpot').addEventListener('click', function () { api('POST', '/weather-request', { kind: 'spot', days: 5 }).then(done('Point forecast request')).catch(function (e) { note(e.message, true); }); });
  $('wlNws').addEventListener('click', function () { api('POST', '/weather-request', { kind: 'nws' }).then(done('NWS forecast request')).catch(function (e) { note(e.message, true); }); });
  // catalog picker
  var catalog = [];
  function drawCat() {
    var q = $('wlCatQ').value.toLowerCase();
    var list = catalog.filter(function (c) { return !q || (c.id + ' ' + c.description + ' ' + c.category).toLowerCase().indexOf(q) >= 0; }).slice(0, 300);
    $('wlCatList2').innerHTML = list.map(function (c, i) { return '<div class="wlItem" data-i="' + i + '"><b>' + esc(c.id) + '</b> ' + esc(c.description) + (c.category ? ' <span class="wlSub">' + esc(c.category) + '</span>' : '') + '</div>'; }).join('') ||
      '<div class="wlSub">' + (catalog.length ? 'Nothing matches.' : 'No catalog received yet: press "Request the catalog", connect, and connect again a little later to collect it.') + '</div>';
    Array.prototype.forEach.call($('wlCatList2').children, function (el) {
      el.addEventListener('click', function () { var c = list[+el.getAttribute('data-i')]; if (!c) return; var cur = $('wlCatItems').value.trim(); $('wlCatItems').value = (cur ? cur + '\n' : '') + c.id; el.style.background = '#1f3a2f'; });
    });
  }
  $('wlCatPick').addEventListener('click', function () {
    api('GET', '/catalog').then(function (d) { catalog = d.items || []; $('wlCatFrom').textContent = d.from ? '(' + catalog.length + ' items, received ' + ago(d.at) + ')' : ''; $('wlCatWin').style.display = 'block'; drawCat(); });
  });
  $('wlCatQ').addEventListener('input', drawCat);
  $('wlCatClose').addEventListener('click', function () { $('wlCatWin').style.display = 'none'; });

  // status + live log
  function pollStatus() {
    api('GET', '/status?since=' + lastLine).then(function (st) {
      var lg = $('wlLog'), atBottom = lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 4;
      st.lines.forEach(function (l) { lastLine = Math.max(lastLine, l.at); lg.textContent += (l.kind === 'tx' ? '> ' : l.kind === 'rx' ? '< ' : l.kind === 'error' ? '!! ' : '') + l.text + '\n'; });
      if (lg.textContent.length > 20000) lg.textContent = lg.textContent.slice(-15000);
      if (atBottom) lg.scrollTop = lg.scrollHeight;
      var busy = st.state !== 'idle';
      $('wlAbort').style.display = busy ? '' : 'none';
      if (busy) note((st.state === 'connecting' ? 'Connecting to ' : 'Connected to ') + st.gateway.call + ' (' + (WAY[st.gateway.transport] || '') + ')');
      else if (st.result && st.result.error) note('Last connection: ' + st.result.error, true);
      else if (st.result) note('Last connection: ' + st.result.sent + ' sent, ' + st.result.received + ' received');
      else if (!$('wlStatus').textContent) note(st.grid ? 'Grid ' + st.grid + (st.gridFrom ? ' (' + st.gridFrom + ')' : '') : '');
      $('wlCounts').textContent = 'Inbox ' + st.counts.inbox + ' - outbox ' + st.counts.outbox + ' (goes out on the next connection) - sent ' + st.counts.sent;
    }).catch(function () {});
  }
  var lastMail = '';
  function pollMail() {
    api('GET', '/mail/inbox').then(function (list) {
      var key = list.slice(0, 4).map(function (m) { return m.mid; }).join(',');
      if (key === lastMail) return;
      lastMail = key;
      $('wlInbox').innerHTML = list.slice(0, 4).map(function (m) { return '<div class="wlItem" data-mid="' + esc(m.mid) + '"><div>' + esc(m.subject || '(no subject)') + '</div><div class="wlSub">' + esc(m.from) + ' - ' + ago(m.at) + '</div></div>'; }).join('') || '<div class="wlSub">Nothing yet</div>';
      Array.prototype.forEach.call($('wlInbox').children, function (el) { el.addEventListener('click', function () { window.open('/modules/winlink/mailbox.html#inbox/' + el.getAttribute('data-mid'), '_blank'); }); });
    }).catch(function () {});
  }
  load().then(fillDevices).then(function () {
    pollStatus(); pollMail();
    setInterval(pollStatus, 1000);
    setInterval(pollMail, 5000);
    setInterval(fillDevices, 30000);
  });
})();
