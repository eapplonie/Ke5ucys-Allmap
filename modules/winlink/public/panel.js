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
  var WAY = { packet: 'Packet 1200', kiss: 'Packet (KISS)', ardop: 'ARDOP', vara: 'VARA', telnet: 'Telnet' };
  var settings = null, editing = null, lastLine = 0;
  function note(t, bad) { var e = $('wlStatus'); e.textContent = t; e.style.color = bad ? '#ff9a9a' : ''; }
  function put(patch) { return api('PUT', '/settings', patch).then(function (s) { settings = s; render(); return s; }).catch(function (e) { note(e.message, true); }); }

  function fillDevices() {
    return Promise.all([api('GET', '/radios').catch(function () { return []; }), api('GET', '/audio-devices').catch(function () { return { in: [], out: [] }; })]).then(function (r) {
      var radios = r[0], dev = r[1];
      var ro = '<option value="">- VOX / no PTT -</option>' + radios.map(function (x) { return '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>'; }).join('');
      $('wlRadio').innerHTML = ro;
      $('wlIn').innerHTML = '<option value="">- audio in -</option>' + (dev.in || []).map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('');
      $('wlOut').innerHTML = '<option value="">- audio out -</option>' + (dev.out || []).map(function (x) { return '<option value="' + esc(x.name) + '">' + esc(x.name) + '</option>'; }).join('');
      render();
    });
  }
  function render() {
    if (!settings) return;
    var s = settings;
    if (editing !== 'wlCall') $('wlCall').value = s.mycall;
    $('wlPass').placeholder = s.hasPassword ? '(set - type to change)' : '(not set)';
    $('wlGps').checked = !!s.useGps;
    showGrid();
    $('wlRadio').value = s.radio.radioId; $('wlIn').value = s.radio.audioIn; $('wlOut').value = s.radio.audioOut;
    if (editing !== 'wlPkLevel') $('wlPkLevel').value = s.packet.txLevel;
    if (editing !== 'wlPk48Level') $('wlPk48Level').value = s.packet.txLevel4800 == null ? 50 : s.packet.txLevel4800;
    if (editing !== 'wlPk96Level') $('wlPk96Level').value = s.packet.txLevel9600 == null ? 50 : s.packet.txLevel9600;
    if (editing !== 'wlPkDelay') $('wlPkDelay').value = s.packet.txDelayMs;
    if (editing !== 'wlKissHost') $('wlKissHost').value = s.kiss.host;
    if (editing !== 'wlKissPort') $('wlKissPort').value = s.kiss.port;
    if (editing !== 'wlArLevel') $('wlArLevel').value = s.ardop.txLevel == null ? 100 : s.ardop.txLevel;
    $('wlArBw').value = s.ardop.bandwidth || '500MAX';
    if (editing !== 'wlVaHost') $('wlVaHost').value = s.vara.host;
    if (editing !== 'wlVaPort') $('wlVaPort').value = s.vara.port;
    var col = (s.ui && s.ui.collapsed) || {};
    Array.prototype.forEach.call(document.querySelectorAll('#winlinkPanel [data-sec]'), function (h) {
      var k = h.getAttribute('data-sec'), shut = !!col[k];
      h.classList.toggle('shut', shut);
      document.querySelector('#winlinkPanel [data-body="' + k + '"]').classList.toggle('shut', shut);
    });
    var gb = $('wlGws');
    gb.innerHTML = s.gateways.length ? '' : '<div class="wlSub" style="margin-bottom:4px;">No gateways yet - press Find gateways near me.</div>';
    s.gateways.forEach(function (g) {
      var d = document.createElement('div');
      d.className = 'wlGw';
      d.innerHTML = '<span><b>' + esc(g.call) + '</b> <span class="wlSub">' + esc(g.note || WAY[g.transport] || g.transport) + (g.freqKHz ? ' ' + fmtFreq(g.freqKHz) : '') + (g.via ? ' via ' + esc(g.via) : '') + (g.hours ? ' ' + hoursHtml(g.hours) : '') + '</span></span>' +
        '<button class="wlBtn go" title="Connect: send what is in the outbox, receive what is waiting (this transmits)">Connect</button><button class="wlBtn" title="Remove this gateway">x</button>';
      var b = d.querySelectorAll(':scope > button');
      b[0].addEventListener('click', function () { lastLine = 0; $('wlLog').textContent = ''; api('POST', '/connect', { id: g.id }).catch(function (e) { note(e.message, true); }); });
      b[1].addEventListener('click', function () { if (confirm('Remove ' + g.call + '?')) api('DELETE', '/gateways/' + g.id).then(load); });
      gb.appendChild(d);
    });
  }
  // a gateway's listed hours (UTC: "01-15", "13-04", "00-23", "08:00-22:00", "22-23,00-07", "0800/2000"):
  // true = on the air now, false = not now, null = can't tell from what's listed
  function onNow(hours) {
    var parts = String(hours || '').split(','), now = new Date(), m = now.getUTCHours() * 60 + now.getUTCMinutes(), any = false, on = false;
    for (var i = 0; i < parts.length; i++) {
      var r = /^\s*(\d{1,2})(?::?(\d{2}))?\s*[-\/]\s*(\d{1,2})(?::?(\d{2}))?\s*$/.exec(parts[i]);
      if (!r || (parts[i].indexOf('/') >= 0 && (r[2] === undefined || r[4] === undefined))) return null;   // "23/7" and such: not hours
      var a = +r[1] * 60 + (+r[2] || 0), b = r[4] === undefined ? +r[3] * 60 + 59 : +r[3] * 60 + +r[4];   // "15" = to the end of 15:xx
      if (a > 1439 || b > 1439) return null;
      any = true;
      if (a <= b ? (m >= a && m <= b) : (m >= a || m <= b)) on = true;
    }
    return any ? on : null;
  }
  function hoursHtml(hours) {
    var on = onNow(hours);
    var col = on === true ? '#3fd47a' : on === false ? '#ff5a5a' : 'var(--dim,#8fa8bd)';
    var tip = on === true ? 'On the air now (hours are UTC)' : on === false ? 'Not on the air now (hours are UTC)' : 'Hours not clear in the list';
    return '<span style="color:' + col + '; font-weight:bold;" title="' + tip + '">hours ' + esc(hours || '?') + '</span>';
  }
  function fmtFreq(k) { return k >= 30000 ? (k / 1000).toFixed(3) + ' MHz' : k + ' kHz'; }
  setInterval(function () { if (settings) render(); }, 60000);   // hours colors follow the clock
  function load() { return api('GET', '/settings').then(function (s) { settings = s; render(); showFindChoices(); }); }
  // the grid box shows the GPS grid square (read-only) while "Grid square from GPS" is on and the GPS has a position
  var gpsGrid = null, gpsState = '';
  var GPS_SAYS = { off: 'GPS module is off - start it in the Module Manager', nofix: 'The GPS has no position yet' };
  function showGrid() {
    if (!settings) return;
    var g = $('wlGrid'), fromGps = settings.useGps && gpsGrid;
    var gn = $('wlGpsNote'), say = settings.useGps && GPS_SAYS[gpsState];
    gn.style.display = say ? '' : 'none';
    if (say) gn.textContent = say + (settings.grid ? ' - using the grid square below until then' : ' - type your grid square below until then');
    g.disabled = !!fromGps;
    if (fromGps) { g.value = gpsGrid.grid; g.title = 'From the ' + gpsGrid.from + ' - untick Grid square from GPS to type your own'; }
    else {
      if (editing !== 'wlGrid') g.value = settings.grid;
      g.placeholder = settings.useGps ? 'no GPS position yet - type one (4 or 6 characters)' : 'grid square, 4 or 6 characters';
      g.title = settings.useGps ? 'No GPS position - this is used until there is one' : 'Your grid square';
    }
  }
  function track(id) { $(id).addEventListener('focus', function () { editing = id; }); $(id).addEventListener('blur', function () { if (editing === id) editing = null; }); }
  ['wlCall', 'wlGrid', 'wlPkLevel', 'wlPk96Level', 'wlPkDelay', 'wlArLevel', 'wlKissHost', 'wlKissPort', 'wlVaHost', 'wlVaPort'].forEach(track);
  $('wlCall').addEventListener('change', function (e) { editing = null; put({ mycall: e.target.value }); });
  $('wlPass').addEventListener('change', function (e) { var v = e.target.value; e.target.value = ''; if (v) put({ password: v }).then(function () { note('Password saved'); }); });
  $('wlGps').addEventListener('change', function (e) { put({ useGps: e.target.checked }); });
  $('wlGrid').addEventListener('change', function (e) { editing = null; put({ grid: e.target.value }); });
  var bind = function (id, key, field, conv) { $(id).addEventListener('change', function (e) { editing = null; var o = {}; o[key] = {}; o[key][field] = conv ? conv(e.target) : e.target.value; put(o); }); };
  bind('wlRadio', 'radio', 'radioId'); bind('wlIn', 'radio', 'audioIn'); bind('wlOut', 'radio', 'audioOut');
  bind('wlPkLevel', 'packet', 'txLevel', function (t) { return +t.value; }); bind('wlPkDelay', 'packet', 'txDelayMs', function (t) { return +t.value; });
  bind('wlPk48Level', 'packet', 'txLevel4800', function (t) { return +t.value; });
  bind('wlPk96Level', 'packet', 'txLevel9600', function (t) { return +t.value; });
  bind('wlKissHost', 'kiss', 'host'); bind('wlKissPort', 'kiss', 'port', function (t) { return +t.value; });
  bind('wlArLevel', 'ardop', 'txLevel', function (t) { return +t.value; });
  bind('wlArBw', 'ardop', 'bandwidth');
  bind('wlVaHost', 'vara', 'host'); bind('wlVaPort', 'vara', 'port', function (t) { return +t.value; });
  Array.prototype.forEach.call(document.querySelectorAll('#winlinkPanel [data-sec]'), function (h) {
    h.addEventListener('click', function () { var o = {}; o[h.getAttribute('data-sec')] = !h.classList.contains('shut'); put({ ui: { collapsed: o } }); });
  });
  $('wlAddGw').addEventListener('click', function () {
    api('POST', '/gateways', { call: $('wlNewCall').value, transport: $('wlNewWay').value, freqKHz: parseFloat($('wlNewFreq').value) || null, via: $('wlNewVia').value })
      .then(function () { $('wlNewCall').value = ''; $('wlNewFreq').value = ''; $('wlNewVia').value = ''; return load(); }).catch(function (e) { note(e.message, true); });
  });
  $('wlAbort').addEventListener('click', function () { api('POST', '/abort').catch(function () {}); });
  // find gateways near me (Winlink's list, shipped with the module)
  var COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  var FIND_WAYS = {
    vhf: [['packet', 'Packet 1200'], ['packet4800', 'Packet 4800'], ['packet9600', 'Packet 9600'], ['varafm', 'VARA FM'], ['all', 'Every VHF/UHF mode']],
    hf: [['varahf', 'VARA HF'], ['ardop', 'ARDOP'], ['all', 'Every HF mode']]
  };
  // the finder's band, mode and frequency band are kept (server-side, per band)
  var METERS = { hf: ['160m', '80m', '60m', '40m', '30m', '20m', '17m', '15m', '12m', '10m'], vhf: ['6m', '2m', '1.25m', '70cm', '33cm', '23cm'] };
  function fillFindWays() {
    var band = $('wlFindBand').value, sel = $('wlFindWay'), want = ((settings && settings.ui.findWay) || {})[band];
    sel.innerHTML = FIND_WAYS[band].map(function (w) { return '<option value="' + w[0] + '">' + w[1] + '</option>'; }).join('');
    if (FIND_WAYS[band].some(function (w) { return w[0] === want; })) sel.value = want;
    var ms = METERS[band], wantM = ((settings && settings.ui.findMeters) || {})[band] || 'all';
    $('wlFindMeters').innerHTML = '<option value="all">Every band</option>' + ms.map(function (m) { return '<option value="' + m + '">' + m + '</option>'; }).join('') + '<option value="other">Other frequencies</option>';
    $('wlFindMeters').value = ms.indexOf(wantM) >= 0 || wantM === 'other' ? wantM : 'all';
  }
  function showFindChoices() {
    if (!settings) return;
    if (settings.ui.findBand && $('wlFindBand').value !== settings.ui.findBand) $('wlFindBand').value = settings.ui.findBand;
    fillFindWays();
    if (settings.ui.newWay && document.activeElement !== $('wlNewWay')) $('wlNewWay').value = settings.ui.newWay;
  }
  fillFindWays();
  function findGateways() {
    var band = $('wlFindBand').value;
    $('wlFindTitle').textContent = findAll ? 'All Winlink gateways' : 'Winlink gateways near you';
    $('wlFindNear').style.display = findAll ? 'none' : '';
    if (document.activeElement !== $('wlFindMiles')) $('wlFindMiles').value = (settings.nearMiles || {})[band] || '';
    api('GET', '/gateway-list?way=' + $('wlFindWay').value + '&band=' + band + '&meters=' + $('wlFindMeters').value + (findAll ? '&all=1' : '&maxMi=' + ((settings.nearMiles || {})[band] || ''))).then(function (d) {
      var gpsSays = GPS_SAYS[d.gps];
      $('wlFindFrom').textContent = (d.from ? '(from ' + d.from + (gpsSays ? ' - ' + gpsSays : '') + ')' : '') + ' - list of ' + d.listDate + (d.outdated ? ' (over a year old)' : '');
      if (d.needLocation) {
        // without a location the nearest can't be found: say why, and ask for the grid square right here
        $('wlFindTable').innerHTML = '<tr><td style="padding:4px 0;">No gateways listed: there is no location to find the nearest from' + (gpsSays ? ' - <b style="color:#ffb347;">' + esc(gpsSays) + '</b>' : '') + ', and no grid square is set. ' + (gpsSays ? 'Start the GPS, or type' : 'Type') + ' your grid square (4 or 6 characters):<div style="display:flex; gap:6px; margin-top:6px;"><input type="text" id="wlFindGrid" style="width:120px;" placeholder="e.g. EM12ab"><button id="wlFindGridGo" class="wlBtn go">Find</button></div></td></tr>';
        var go = function () { var v = $('wlFindGrid').value.trim(); if (!v) return; put({ grid: v }).then(findGateways); };
        $('wlFindGridGo').addEventListener('click', go);
        $('wlFindGrid').addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
        $('wlFindGrid').focus();
        return;
      }
      var rows = d.gateways.map(function (g, i) {
        var f = g.dialKHz >= 30000 ? (g.dialKHz / 1000).toFixed(3) + ' MHz' : g.dialKHz.toFixed(1) + ' kHz';
        return '<tr style="border-bottom:1px solid var(--border,#2a3d52);"><td style="padding:3px;"><b>' + esc(g.call) + '</b><br><span class="wlSub">' + esc(g.grid) + '</span></td>' +
          '<td>' + (g.distMi !== null ? g.distMi + ' mi ' + COMPASS[Math.round(g.az / 22.5) % 16] : '') + '</td><td>' + esc(g.mode) + '</td><td>' + f + '</td><td class="wlSub">' + hoursHtml(g.hours) + '</td>' +
          '<td><button class="wlBtn go" data-i="' + i + '">Add</button></td></tr>';
      }).join('');
      $('wlFindTable').innerHTML = '<tr style="color:var(--dim,#8fa8bd);"><td>Gateway</td><td>Distance</td><td>Mode</td><td>Dial</td><td></td><td></td></tr>' + (rows || '<tr><td colspan="6">' + (findAll ? 'None found for this mode.' : 'None within ' + (settings.nearMiles || {})[band] + ' mi for this mode - set a longer distance, or All gateways.') + '</td></tr>');
      Array.prototype.forEach.call($('wlFindTable').querySelectorAll('button[data-i]'), function (b) {
        b.addEventListener('click', function () {
          var g = d.gateways[+b.getAttribute('data-i')];
          api('POST', '/gateways', { call: g.call, transport: g.way, baud: g.baud, freqKHz: g.dialKHz, note: g.mode, hours: g.hours }).then(function () { b.textContent = 'Added'; b.disabled = true; return load(); }).catch(function (e) { alert(e.message); });
        });
      });
    }).catch(function (e) { $('wlFindTable').innerHTML = '<tr><td>' + esc(e.message) + '</td></tr>'; });
  }
  var findAll = false;
  $('wlFind').addEventListener('click', function () { findAll = false; $('wlFindWin').style.display = 'block'; findGateways(); });
  $('wlFindAll').addEventListener('click', function () { findAll = true; $('wlFindWin').style.display = 'block'; findGateways(); });
  $('wlFindMiles').addEventListener('change', function () { var p = {}; p[$('wlFindBand').value] = +$('wlFindMiles').value; put({ nearMiles: p }).then(function () { $('wlFindMiles').blur(); findGateways(); }); });
  $('wlFindWay').addEventListener('change', function () { var w = {}; w[$('wlFindBand').value] = $('wlFindWay').value; put({ ui: { findWay: w } }); findGateways(); });
  $('wlFindBand').addEventListener('change', function () { put({ ui: { findBand: $('wlFindBand').value } }); fillFindWays(); findGateways(); });
  $('wlFindMeters').addEventListener('change', function () { var m = {}; m[$('wlFindBand').value] = $('wlFindMeters').value; put({ ui: { findMeters: m } }); findGateways(); });
  $('wlNewWay').addEventListener('change', function () { put({ ui: { newWay: $('wlNewWay').value } }); });
  $('wlFindClose').addEventListener('click', function () { $('wlFindWin').style.display = 'none'; });
  // moving: while the window is open, re-sort from wherever you are now
  setInterval(function () { if ($('wlFindWin').style.display === 'block') findGateways(); }, 30000);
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
  // pop-up windows close on a click outside them, or Escape (what's typed in them is kept)
  var POPUPS = ['wlFindWin', 'wlCompWin', 'wlCatWin'];
  document.addEventListener('mousedown', function (e) {
    POPUPS.forEach(function (id) { var w = $(id); if (w.style.display === 'block' && !w.contains(e.target)) w.style.display = 'none'; });
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') POPUPS.forEach(function (id) { $(id).style.display = 'none'; });
  });

  // status + live log
  function pollStatus() {
    api('GET', '/status?since=' + lastLine).then(function (st) {
      var lg = $('wlLog'), atBottom = lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 4;
      st.lines.forEach(function (l) { lastLine = Math.max(lastLine, l.at); lg.textContent += (l.kind === 'tx' ? '> ' : l.kind === 'rx' ? '< ' : l.kind === 'error' ? '!! ' : '') + l.text + '\n'; });
      if (lg.textContent.length > 20000) lg.textContent = lg.textContent.slice(-15000);
      if (atBottom) lg.scrollTop = lg.scrollHeight;
      var busy = st.state !== 'idle';
      $('wlAbort').style.display = busy ? '' : 'none';
      $('wlAbort').textContent = st.state === 'connecting' ? 'Stop trying' : 'Disconnect';
      if (busy) note((st.state === 'connecting' ? 'Connecting to ' : 'Connected to ') + st.gateway.call + ' (' + (st.gateway.transport === 'packet' && (+st.gateway.baud === 9600 || +st.gateway.baud === 4800) ? 'Packet ' + st.gateway.baud : (WAY[st.gateway.transport] || '')) + ')');
      else if (st.result && st.result.stopped) note('Last connection: stopped');
      else if (st.result && st.result.error) note('Last connection: ' + st.result.error, true);
      else if (st.result) note('Last connection: ' + st.result.sent + ' sent, ' + st.result.received + ' received');
      gpsGrid = st.grid && /^GPS/.test(st.gridFrom || '') ? { grid: st.grid, from: st.gridFrom } : null;
      gpsState = st.gps || '';
      showGrid();
      var ga = st.gwList || {};
      $('wlGwAge').style.display = ga.outdated ? '' : 'none';
      if (ga.outdated) $('wlGwAge').innerHTML = 'Gateway list from ' + esc(ga.date) + ', over a year old - <a href="/modules/winlink/manual.html#update" target="_blank" style="color:#ffb347;">how to update</a>';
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
