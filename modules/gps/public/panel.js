// GPS panel + map: live position (blue X), last known position (grey dashed
// X), source picker with "Find device...", and a "center on my position"
// button on the map. Settings live server-side (modules/gps/data/).
(function () {
  var API = '/api/modules/gps';
  var $ = function (id) { return document.getElementById(id); };
  if (!$('gpsPanel') || !window.map) return;
  var map = window.map;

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
  function ago(sec) { return sec < 60 ? sec + ' s ago' : Math.round(sec / 60) + ' min ago'; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // Maidenhead locator, 6 characters (e.g. DM79nt).
  function grid(lat, lon) {
    var x = lon + 180, y = lat + 90;
    var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    var f1 = A[Math.floor(x / 20)] + A[Math.floor(y / 10)];
    var f2 = String(Math.floor((x % 20) / 2)) + String(Math.floor(y % 10));
    var f3 = A[Math.floor(((x % 2) / 2) * 24)].toLowerCase() + A[Math.floor((y % 1) * 24)].toLowerCase();
    return f1 + f2 + f3;
  }

  // ---------- small message at the bottom of the screen ----------
  var toastEl = document.createElement('div');
  toastEl.style.cssText = 'position:fixed; left:50%; bottom:24px; transform:translateX(-50%); z-index:1005; display:none; background:#16222f; border:1px solid #3a5a78; border-radius:4px; padding:8px 14px; font-size:12px; color:#cde;';
  document.body.appendChild(toastEl);
  var toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg; toastEl.style.display = 'block';
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { toastEl.style.display = 'none'; }, 4000);
  }

  // ---------- markers ----------
  var settings = { showLocation: true, showLastKnown: false };
  var liveFix = null;   // {lat, lon} while the selected source has a fix
  var liveMarker = null, lastMarker = null;

  function xMarker(color, dashed) {
    var el = document.createElement('div');
    el.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" stroke="' + color + '" stroke-width="3" stroke-linecap="round"' +
      (dashed ? ' stroke-dasharray="3,3"' : '') + '><path d="M5 5 L19 19 M19 5 L5 19"/></svg>';
    return el;
  }
  function drawLive() {
    if (!settings.showLocation || !liveFix) { if (liveMarker) { liveMarker.remove(); liveMarker = null; } return; }
    if (!liveMarker) liveMarker = new maplibregl.Marker({ element: xMarker('#4ab3ff') }).setLngLat([liveFix.lon, liveFix.lat]).addTo(map);
    else liveMarker.setLngLat([liveFix.lon, liveFix.lat]);
  }
  function drawLastKnown() {
    if (!settings.showLastKnown) { if (lastMarker) { lastMarker.remove(); lastMarker = null; } return; }
    api('GET', '/last-known').then(function (d) {
      if (!settings.showLastKnown) return;
      if (typeof d.lat !== 'number' || typeof d.lon !== 'number') { if (lastMarker) { lastMarker.remove(); lastMarker = null; } return; }
      if (!lastMarker) {
        lastMarker = new maplibregl.Marker({ element: xMarker('#8fa8bd', true) }).setLngLat([d.lon, d.lat]).addTo(map);
        lastMarker.getElement().title = 'Last known GPS position' + (d.timestamp ? ' - ' + new Date(d.timestamp).toLocaleString() : '');
      } else lastMarker.setLngLat([d.lon, d.lat]);
    }).catch(function () {});
  }

  $('gpsMarkerToggle').addEventListener('change', function (e) {
    settings.showLocation = e.target.checked; drawLive();
    api('PUT', '/settings', { showLocation: settings.showLocation }).catch(function () {});
  });
  $('gpsHoldSelect').addEventListener('change', function (e) {
    api('PUT', '/settings', { holdSec: parseInt(e.target.value, 10) }).then(refresh).catch(function () {});
  });
  $('gpsLastKnownToggle').addEventListener('change', function (e) {
    settings.showLastKnown = e.target.checked; drawLastKnown();
    api('PUT', '/settings', { showLastKnown: settings.showLastKnown }).catch(function () {});
  });

  // ---------- source + Find device ----------
  var sel = $('gpsSourceSelect');
  var currentSource = 'usb', editingSource = false;
  sel.addEventListener('mousedown', function () { editingSource = true; });
  sel.addEventListener('blur', function () { editingSource = false; });
  sel.addEventListener('change', function () {
    if (sel.value === '__find__') { sel.value = currentSource; editingSource = false; findDevice(); return; }
    currentSource = sel.value;
    api('POST', '/source', { source: sel.value }).then(function () { editingSource = false; refresh(); }).catch(function () { editingSource = false; });
  });

  function findDevice() {
    var picker = $('gpsPortPicker'), list = $('gpsPortList');
    list.textContent = 'scanning...';
    picker.style.display = 'block';
    api('GET', '/ports').then(function (ports) {
      list.innerHTML = '';
      if (!ports.length) list.innerHTML = '<div style="color:var(--dim);">no serial devices found</div>';
      ports.forEach(function (p) {
        var row = document.createElement('div');
        row.className = 'gpsPort';
        row.innerHTML = '<b>' + esc(p.path) + '</b>' +
          (p.looksLikeGps ? ' <span style="color:#7fe0a0;">(likely GPS)</span>' : '') +
          (p.inUseByGps ? ' <span style="color:#66ccff;">(in use)</span>' : '') +
          '<br><span style="color:var(--dim);">' + esc(p.manufacturer || 'unknown manufacturer') +
          (p.vendorId ? ' - VID:' + esc(p.vendorId) + (p.productId ? ' PID:' + esc(p.productId) : '') : '') + '</span>';
        row.addEventListener('click', function () {
          api('POST', '/port', { port: p.path })
            .then(function () { return api('POST', '/source', { source: 'usb' }); })
            .then(function () { picker.style.display = 'none'; refresh(); });
        });
        list.appendChild(row);
      });
      var reset = document.createElement('div');
      reset.className = 'gpsLink';
      reset.textContent = 'Reset to auto-detect';
      reset.addEventListener('click', function () {
        api('POST', '/port', { port: null }).then(function () { picker.style.display = 'none'; refresh(); });
      });
      list.appendChild(reset);
    }).catch(function () { list.innerHTML = '<div style="color:#ff9a9a;">scan failed</div>'; });
  }
  $('gpsPortPickerCancel').addEventListener('click', function () { $('gpsPortPicker').style.display = 'none'; });

  // ---------- status ----------
  function refresh() {
    api('GET', '/status').then(function (s) {
      currentSource = s.source;
      if (!editingSource) sel.value = s.source;
      var statusEl = $('gpsStatus'), sub = $('gpsSub');
      if (!s.active) {
        statusEl.textContent = 'not connected';
        liveFix = null;
      } else if (!s.hasFix) {
        statusEl.textContent = 'connected, no fix (' + (s.satellites || 0) + ' sats)';
        liveFix = null;
      } else {
        statusEl.textContent = s.lat.toFixed(5) + ', ' + s.lon.toFixed(5) + ' (' + (s.satellites || 0) + ' sats)';
        if (s.held) statusEl.textContent += ' - held, GPS dropped ' + ago(s.heldAgeSec);
        liveFix = { lat: s.lat, lon: s.lon };
      }
      statusEl.style.color = s.held ? '#ffcc33' : '';
      var g = $('gpsGrid'), fix = s.active && s.hasFix;
      g.textContent = fix ? grid(s.lat, s.lon) : '------';
      g.className = 'gpsGridVal' + (!fix ? ' none' : s.held ? ' held' : '');
      if (liveMarker) liveMarker.getElement().style.opacity = s.held ? '0.5' : '';
      // second line: where the data comes from / why there is none
      var bits = [];
      if (s.source === 'usb') {
        if (s.usb.port) bits.push(s.usb.port + (s.manualPort ? ' (picked)' : ' (auto)'));
        else if (s.usb.error) bits.push(s.usb.error);
        else if (s.manualPort) bits.push(s.manualPort + ' (picked)');
      } else {
        if (s.network.active) {
          if (s.network.name) bits.push(s.network.name);
          if (typeof s.network.batteryPercent === 'number') bits.push('battery ' + s.network.batteryPercent + '%');
        } else bits.push(s.network.error || (s.network.listening ? 'listening on UDP 8267' : 'not listening'));
      }
      if (s.hasFix && typeof s.altitude === 'number') bits.push(Math.round(s.altitude) + ' m');
      sub.textContent = bits.join(' · ');
      drawLive();
    }).catch(function () {
      $('gpsStatus').textContent = 'server unreachable';
      $('gpsGrid').textContent = '------'; $('gpsGrid').className = 'gpsGridVal none';
      liveFix = null; drawLive();
    });
  }

  // ---------- center on my position (map button) ----------
  var CenterControl = function () {};
  CenterControl.prototype.onAdd = function () {
    this._c = document.createElement('div');
    this._c.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.title = 'Center on my position (GPS)';
    btn.style.cssText = 'display:flex;align-items:center;justify-content:center;';
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/></svg>';
    btn.addEventListener('click', function () {
      if (liveFix) { map.flyTo({ center: [liveFix.lon, liveFix.lat], zoom: Math.max(map.getZoom(), 12) }); return; }
      // no live fix - fall back to the last known one
      api('GET', '/last-known').then(function (d) {
        if (typeof d.lat === 'number' && typeof d.lon === 'number') {
          map.flyTo({ center: [d.lon, d.lat], zoom: Math.max(map.getZoom(), 12) });
          toast('No live GPS fix - centered on the last known position');
        } else toast('No GPS fix or known position yet.');
      }).catch(function () { toast('No GPS fix or known position yet.'); });
    });
    this._c.appendChild(btn);
    return this._c;
  };
  CenterControl.prototype.onRemove = function () { this._c.remove(); };
  map.addControl(new CenterControl(), 'bottom-right');

  // ---------- start ----------
  api('GET', '/settings').then(function (s) {
    settings.showLocation = !!s.showLocation; settings.showLastKnown = !!s.showLastKnown;
    $('gpsMarkerToggle').checked = settings.showLocation;
    $('gpsLastKnownToggle').checked = settings.showLastKnown;
    $('gpsHoldSelect').value = String(s.holdSec != null ? s.holdSec : 120);
    drawLastKnown();
  }).catch(function () {});
  refresh();
  setInterval(refresh, 1000);
  setInterval(drawLastKnown, 5000);
})();
