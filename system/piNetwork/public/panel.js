// Network panel - saved Wi-Fi list, scan, fallback hotspot, current connection.
(function () {
  var API = '/api/system/piNetwork';
  var $ = function (id) { return document.getElementById(id); };
  var networks = [], dirty = false;

  function msg(t, bad) { $('pnMsg').textContent = t || ''; $('pnMsg').style.color = bad ? '#ff9a9a' : 'var(--dim)'; }
  function req(method, path, body) {
    return fetch(API + path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); });
  }

  function renderNow(s) {
    var box = $('pnNow'); box.innerHTML = '';
    var line = function (t, color) { var d = document.createElement('div'); d.textContent = t; if (color) d.style.color = color; box.appendChild(d); };
    var w = s.wifi;
    if (!w) line('Wi-Fi: no wlan0 device');
    else if (w.onHotspot) line('Wi-Fi: hotspot on (' + (s.hotspot ? s.hotspot.ssid : 'allmap-hotspot') + ')' + (w.ip ? ' · ' + w.ip : ''), '#ffcf6e');
    else if (w.state === 'connected') line('Wi-Fi: ' + (w.ssid || w.connection) + (w.signal != null ? ' · signal ' + w.signal + ' %' : '') + (w.ip ? ' · ' + w.ip : ''), '#6effb0');
    else line('Wi-Fi: ' + w.state, '#ff9a9a');
    var e = s.ethernet;
    if (e) line('Ethernet: ' + (e.state === 'connected' ? 'connected' + (e.ip ? ' · ' + e.ip : '') : e.state), e.state === 'connected' ? '#6effb0' : null);
  }

  function renderList() {
    var box = $('pnList'); box.innerHTML = '';
    if (!networks.length) { var d = document.createElement('div'); d.style.color = 'var(--dim)'; d.textContent = 'None saved yet.'; box.appendChild(d); }
    networks.forEach(function (n, i) {
      var row = document.createElement('div'); row.className = 'pnRow';
      var ssid = document.createElement('input'); ssid.placeholder = 'Network name'; ssid.value = n.ssid || '';
      var pass = document.createElement('input'); pass.placeholder = 'Password'; pass.value = n.password || '';
      ssid.addEventListener('input', function () { n.ssid = ssid.value; dirty = true; });
      pass.addEventListener('input', function () { n.password = pass.value; dirty = true; });
      var up = document.createElement('button'); up.textContent = '▲'; up.title = 'Try this one earlier';
      up.disabled = i === 0;
      up.addEventListener('click', function () { networks.splice(i - 1, 0, networks.splice(i, 1)[0]); dirty = true; renderList(); });
      var del = document.createElement('button'); del.textContent = '✕'; del.title = 'Remove';
      del.addEventListener('click', function () { networks.splice(i, 1); dirty = true; renderList(); });
      row.appendChild(ssid); row.appendChild(pass); row.appendChild(up); row.appendChild(del);
      box.appendChild(row);
    });
    $('pnAdd').disabled = networks.length >= 10;
    $('pnSave').textContent = dirty ? 'Save *' : 'Save';
  }

  function load(full) {
    var panel = $('piNetworkPanel');
    if (!panel || panel.style.display === 'none' || panel.classList.contains('collapsed')) return;
    req('GET', '/status').then(function (s) {
      renderNow(s);
      if (full || !dirty) {
        networks = (s.networks || []).map(function (n) { return { ssid: n.ssid, password: n.password }; });
        dirty = false; renderList();
      }
      if (full && s.hotspot) { $('pnHsSsid').value = s.hotspot.ssid || ''; $('pnHsPass').value = s.hotspot.password || ''; }
    }).catch(function (e) { msg(e.message, true); });
  }

  $('pnAdd').addEventListener('click', function () { networks.push({ ssid: '', password: '' }); dirty = true; renderList(); });
  $('pnSave').addEventListener('click', function () {
    msg('Saving...');
    req('POST', '/networks', { networks: networks.filter(function (n) { return n.ssid; }) })
      .then(function () { dirty = false; msg('Saved.'); load(true); }).catch(function (e) { msg(e.message, true); });
  });
  $('pnScan').addEventListener('click', function () {
    var box = $('pnScanList');
    box.style.display = ''; box.textContent = 'Scanning...';
    req('GET', '/scan').then(function (r) {
      box.innerHTML = '';
      if (!r.networks.length) { box.textContent = 'Nothing found.'; return; }
      r.networks.forEach(function (n) {
        var row = document.createElement('div'); row.className = 'pnScanRow';
        row.innerHTML = '<span></span><span style="color:var(--dim);"></span>';
        row.children[0].textContent = n.ssid + (n.secured ? '' : ' (open)');
        row.children[1].textContent = n.signal + ' %';
        row.title = 'Add to the saved list';
        row.addEventListener('click', function () {
          if (networks.length >= 10) return msg('10 networks is the most.', true);
          if (!networks.some(function (x) { return x.ssid === n.ssid; })) networks.push({ ssid: n.ssid, password: '' });
          dirty = true; renderList(); box.style.display = 'none';
          msg('Added "' + n.ssid + '" - type its password, then Save.');
        });
        box.appendChild(row);
      });
    }).catch(function (e) { box.textContent = e.message; });
  });
  $('pnHsSave').addEventListener('click', function () {
    req('POST', '/hotspot', { ssid: $('pnHsSsid').value.trim(), password: $('pnHsPass').value })
      .then(function () { msg('Hotspot saved.'); }).catch(function (e) { msg(e.message, true); });
  });
  $('pnConnectNow').addEventListener('click', function () {
    msg('Trying the saved networks...');
    req('POST', '/connect-now').then(function (r) { msg('Connected to "' + r.connected + '".'); load(false); }).catch(function (e) { msg(e.message, true); });
  });

  load(true);
  setInterval(function () { load(false); }, 10000);
})();
