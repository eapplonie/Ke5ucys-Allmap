// Pi Status panel - polls /api/system/piStatus/stats every 3 s.
(function () {
  var API = '/api/system/piStatus';
  var $ = function (id) { return document.getElementById(id); };
  var fanKind = null, fanSelBuilt = false, editingFan = false;

  // Header shows the panel's name from the server: "Pi Status" on a Raspberry
  // Pi, "Status" on any other Linux machine.
  fetch('/api/systemPanels').then(function (r) { return r.json(); }).then(function (list) {
    var me = list.filter(function (p) { return p.id === 'piStatus'; })[0];
    if (me && $('psTitle')) $('psTitle').textContent = me.name;
  }).catch(function () {});

  function gb(b) { return b == null ? '-' : (b / 1073741824).toFixed(b >= 10737418240 ? 0 : 1) + ' GB'; }
  function mb(b) { return b == null ? '-' : Math.round(b / 1048576) + ' MB'; }
  function bar(id, pct, warnAt, badAt) {
    var el = $(id); if (!el) return;
    pct = Math.max(0, Math.min(100, pct || 0));
    el.style.width = pct + '%';
    el.style.background = pct >= badAt ? '#e05a5a' : pct >= warnAt ? '#ffcf6e' : 'var(--accent)';
  }
  function uptime(s) {
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    return (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + m + 'm';
  }
  function post(path, body) {
    return fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); });
  }

  function buildFanSel(fan) {
    var sel = $('psFanSel');
    sel.innerHTML = '';
    var add = function (v, t) { var o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o); };
    add('auto', 'Auto');
    if (fan.kind === 'stock') { for (var i = 0; i <= fan.maxLevel; i++) add(String(i), i === 0 ? 'Off' : 'Level ' + i); }
    else add('manual', 'Manual');
    fanSelBuilt = true;
  }

  function render(s) {
    var ips = (s.addresses || []).map(function (a) { return a.address + ' (' + a.iface + ')'; }).join(', ') || 'no network';
    $('psInfo').innerHTML = '';
    [s.model, s.os + ' · kernel ' + s.kernel, s.hostname + ' · up ' + uptime(s.uptimeSeconds), ips].forEach(function (t) {
      var d = document.createElement('div'); d.textContent = t; $('psInfo').appendChild(d);
    });
    $('psTemp').textContent = s.tempC == null ? '-' : s.tempC.toFixed(1) + ' °C';
    bar('psTempBar', s.tempC == null ? 0 : (s.tempC / 85) * 100, 70, 85);
    $('psCpu').textContent = (s.cpuPct == null ? '-' : s.cpuPct + ' %') + ' · load ' + s.loadAvg.map(function (x) { return x.toFixed(2); }).join(' ');
    bar('psCpuBar', s.cpuPct, 75, 95);
    var m = s.mem || {};
    var used = m.totalBytes != null && m.availableBytes != null ? m.totalBytes - m.availableBytes : null;
    $('psRam').textContent = mb(used) + ' / ' + mb(m.totalBytes);
    bar('psRamBar', used != null ? used / m.totalBytes * 100 : 0, 80, 92);
    $('psSwap').textContent = m.swapTotalBytes ? mb(m.swapTotalBytes - m.swapFreeBytes) + ' / ' + mb(m.swapTotalBytes) : 'none';
    $('psSd').textContent = gb(s.sd.usedBytes) + ' / ' + gb(s.sd.totalBytes);
    bar('psSdBar', s.sd.totalBytes ? s.sd.usedBytes / s.sd.totalBytes * 100 : 0, 80, 92);
    var t = s.throttled;
    var thr = $('psThr');
    if (!t) { thr.textContent = 'unknown'; thr.style.color = 'var(--dim)'; }
    else if (t.now.length) { thr.textContent = t.now.join(', '); thr.style.color = '#ff9a9a'; }
    else if (t.sinceBoot.length) { thr.textContent = 'OK (earlier: ' + t.sinceBoot.join(', ') + ')'; thr.style.color = '#ffcf6e'; }
    else { thr.textContent = 'OK'; thr.style.color = '#6effb0'; }

    var f = s.fan;
    if (!f) { $('psFan').textContent = 'no fan found'; $('psFanSel').disabled = true; return; }
    $('psFanSel').disabled = false;
    if (!fanSelBuilt || fanKind !== f.kind) { fanKind = f.kind; buildFanSel(f); }
    if (f.kind === 'stock') {
      $('psFan').textContent = (f.level === 0 ? 'off' : 'level ' + f.level + ' of ' + f.maxLevel) + (f.rpm != null ? ' · ' + f.rpm + ' rpm' : '');
      if (!editingFan) $('psFanSel').value = f.setting == null ? 'auto' : String(f.setting);
      $('psFanPctRow').style.display = 'none';
    } else {
      $('psFan').textContent = 'Argon HAT · ' + (f.pct == null ? '-' : f.pct + ' %');
      if (!editingFan) {
        $('psFanSel').value = f.setting == null ? 'auto' : 'manual';
        $('psFanPctRow').style.display = f.setting == null ? 'none' : '';
        if (f.setting != null) { $('psFanPct').value = f.setting; $('psFanPctVal').textContent = f.setting + ' %'; }
      }
    }
  }

  function poll() {
    var panel = $('piStatusPanel');
    if (!panel) return;
    if (panel.style.display === 'none' || panel.classList.contains('collapsed')) return;
    fetch(API + '/stats').then(function (r) { return r.json(); }).then(render).catch(function () {});
  }

  $('psFanSel').addEventListener('focus', function () { editingFan = true; });
  $('psFanSel').addEventListener('blur', function () { editingFan = false; });
  $('psFanSel').addEventListener('change', function (e) {
    var v = e.target.value;
    var body;
    if (fanKind === 'stock') body = { level: v === 'auto' ? 'auto' : parseInt(v, 10) };
    else if (v === 'auto') body = { percent: 'auto' };
    else { $('psFanPctRow').style.display = ''; body = { percent: parseInt($('psFanPct').value, 10) || 50 }; }
    post('/fan', body).then(function () { $('psMsg').textContent = ''; poll(); }).catch(function (err) { $('psMsg').textContent = 'Fan: ' + err.message; });
  });
  $('psFanPct').addEventListener('input', function (e) { $('psFanPctVal').textContent = e.target.value + ' %'; });
  $('psFanPct').addEventListener('change', function (e) {
    post('/fan', { percent: parseInt(e.target.value, 10) }).then(poll).catch(function (err) { $('psMsg').textContent = 'Fan: ' + err.message; });
  });
  $('psReboot').addEventListener('click', function () {
    if (!confirm('Reboot the Pi? Everything stops for about a minute.')) return;
    post('/reboot').then(function () { $('psMsg').textContent = 'Rebooting... the page comes back when the Pi is up.'; }).catch(function (e) { $('psMsg').textContent = e.message; });
  });
  $('psShutdown').addEventListener('click', function () {
    if (!confirm('Shut down the Pi? It stays off until its power is cycled.')) return;
    post('/shutdown').then(function () { $('psMsg').textContent = 'Shutting down. Wait for the green light to stop before pulling power.'; }).catch(function (e) { $('psMsg').textContent = e.message; });
  });

  poll();
  setInterval(poll, 3000);
})();
