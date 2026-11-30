// System panel - the Windows launcher's controls, in the browser.
(function () {
  var API = '/api/system/piSystem';
  var $ = function (id) { return document.getElementById(id); };
  var folder = null, sub = '', uploadMode = null;

  function msg(t, bad) { $('sysMsg').textContent = t || ''; $('sysMsg').style.color = bad ? '#ff9a9a' : 'var(--dim)'; }
  function json(r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || r.status); return j; }); }
  function saveSetting(patch) {
    return fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }).then(json);
  }
  function q(o) { return Object.keys(o).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]); }).join('&'); }
  function size(b) { return b == null ? '' : b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(0) + ' KB' : b < 1073741824 ? (b / 1048576).toFixed(1) + ' MB' : (b / 1073741824).toFixed(1) + ' GB'; }

  // Waits for the server to answer again after a restart, then reloads the page.
  function waitForRestart(text) {
    msg(text || 'Restarting...');
    var tries = 0;
    setTimeout(function again() {
      fetch('/api/platform', { cache: 'no-store' }).then(function (r) { if (r.ok) location.reload(); else throw 0; })
        .catch(function () { if (++tries < 90) setTimeout(again, 1000); else msg('The server has not come back - check the Terminal or SSH.', true); });
    }, 1500);
  }

  function loadTop() {
    Promise.all([fetch('/api/platform').then(json), fetch('/api/settings').then(json)]).then(function (r) {
      var p = r[0], s = r[1];
      $('sysVersion').textContent = "Ke5ucy's Allmap v" + (p.version || '?') + ' · running on port ' + p.port;
      $('sysPort').value = s.serverPort || p.port;
      $('sysStartOffline').checked = !!s.startOffline;
    }).catch(function (e) { msg(e.message, true); });
    fetch(API + '/modules').then(json).then(function (mods) {
      var box = $('sysModules'); box.innerHTML = '';
      mods.forEach(function (m) {
        var row = document.createElement('label'); row.className = 'sysMod';
        var name = document.createElement('span'); name.textContent = m.name;
        var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = m.enabled;
        cb.addEventListener('change', function () {
          var patch = {}; patch[m.id] = cb.checked;
          fetch('/api/settings').then(json).then(function (s) {
            return saveSetting({ moduleEnabled: Object.assign({}, s.moduleEnabled || {}, patch) });
          }).then(function () { $('sysModNote').style.display = ''; }).catch(function (e) { msg(e.message, true); });
        });
        row.appendChild(name); row.appendChild(cb); box.appendChild(row);
      });
    });
  }

  function loadFolders() {
    fetch(API + '/folders').then(json).then(function (list) {
      var sel = $('sysFolder'); sel.innerHTML = '';
      list.forEach(function (f) { var o = document.createElement('option'); o.value = f.key; o.textContent = f.label; sel.appendChild(o); });
      folder = list.length ? list[0].key : null; sub = '';
      listFiles();
    });
  }
  function listFiles() {
    if (!folder) return;
    $('sysPath').textContent = '/' + sub;
    fetch(API + '/files?' + q({ folder: folder, sub: sub })).then(json).then(function (r) {
      var box = $('sysFiles'); box.innerHTML = '';
      if (sub) {
        var up = document.createElement('div'); up.className = 'sysFile';
        up.innerHTML = '<span class="n">.. (up)</span>';
        up.addEventListener('click', function () { sub = sub.split('/').slice(0, -1).join('/'); listFiles(); });
        box.appendChild(up);
      }
      if (!r.entries.length) { var e = document.createElement('div'); e.style.cssText = 'color:var(--dim); padding:3px;'; e.textContent = 'Empty'; box.appendChild(e); }
      r.entries.forEach(function (f) {
        var row = document.createElement('div'); row.className = 'sysFile';
        var n;
        if (f.dir) {
          n = document.createElement('span'); n.className = 'n'; n.textContent = f.name + '/';
          n.addEventListener('click', function () { sub = sub ? sub + '/' + f.name : f.name; listFiles(); });
        } else {
          n = document.createElement('a'); n.textContent = f.name; n.title = 'Download';
          n.href = API + '/file?' + q({ folder: folder, sub: sub, name: f.name });
        }
        var sz = document.createElement('span'); sz.style.color = 'var(--dim)'; sz.textContent = size(f.size);
        var del = document.createElement('span'); del.className = 'd'; del.textContent = '✕'; del.title = 'Delete';
        del.addEventListener('click', function () {
          if (!confirm('Delete ' + f.name + (f.dir ? ' and everything in it' : '') + '?')) return;
          fetch(API + '/file?' + q({ folder: folder, sub: sub, name: f.name }), { method: 'DELETE' }).then(json).then(listFiles).catch(function (e2) { msg(e2.message, true); });
        });
        row.appendChild(n); row.appendChild(sz); row.appendChild(del); box.appendChild(row);
      });
    }).catch(function (e) { msg(e.message, true); });
  }

  function pickFile(mode, accept) { uploadMode = mode; $('sysFileInput').accept = accept || ''; $('sysFileInput').value = ''; $('sysFileInput').click(); }
  function upload(url, file) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file }).then(json);
  }
  $('sysFileInput').addEventListener('change', function (e) {
    var file = e.target.files[0]; if (!file) return;
    if (uploadMode === 'settings') {
      msg('Importing settings...');
      upload(API + '/settings/import', file).then(function () { waitForRestart('Settings imported - restarting...'); }).catch(function (e2) { msg(e2.message, true); });
    } else if (uploadMode === 'mapdata') {
      msg('Uploading ' + file.name + ' (' + size(file.size) + ')...');
      upload(API + '/mapdata/import?' + q({ name: file.name }), file).then(function () { msg('Map data imported. Reload the page to see it.'); }).catch(function (e2) { msg(e2.message, true); });
    } else if (uploadMode === 'file') {
      msg('Uploading ' + file.name + '...');
      upload(API + '/file?' + q({ folder: folder, sub: sub, name: file.name }), file).then(function () { msg('Uploaded ' + file.name + '.'); listFiles(); }).catch(function (e2) { msg(e2.message, true); });
    }
  });

  $('sysPortSave').addEventListener('click', function () {
    var p = parseInt($('sysPort').value, 10);
    if (!(p > 0 && p < 65536)) return msg('Port must be 1-65535.', true);
    saveSetting({ serverPort: p }).then(function () { msg('Port ' + p + ' is used after Restart server. The address changes to http://' + location.hostname + (p === 80 ? '' : ':' + p) + '.'); });
  });
  $('sysStartOffline').addEventListener('change', function (e) { saveSetting({ startOffline: e.target.checked }); });
  $('sysRestart').addEventListener('click', function () {
    if (!confirm('Restart the server? Modules come back stopped, like any start.')) return;
    fetch('/api/settings').then(json).then(function (s) {
      var newPort = parseInt(s.serverPort, 10);
      fetch(API + '/restart', { method: 'POST' }).then(function () {
        if (newPort && String(newPort) !== (location.port || '80')) {
          msg('Restarting on port ' + newPort + '...');
          setTimeout(function () { location.href = location.protocol + '//' + location.hostname + (newPort === 80 ? '' : ':' + newPort) + '/'; }, 5000);
        } else waitForRestart();
      });
    });
  });
  $('sysSetExport').addEventListener('click', function () { location.href = API + '/settings/export'; });
  $('sysSetImport').addEventListener('click', function () { pickFile('settings', '.json'); });
  $('sysMapExport').addEventListener('click', function () { location.href = API + '/mapdata/export'; });
  $('sysMapImport').addEventListener('click', function () { pickFile('mapdata', '.zip,.gz,.tgz'); });
  $('sysFolder').addEventListener('change', function (e) { folder = e.target.value; sub = ''; listFiles(); });
  $('sysUpload').addEventListener('click', function () { pickFile('file'); });
  $('sysUpdCheck').addEventListener('click', function () {
    msg('Checking GitHub...');
    $('sysUpdInstall').style.display = 'none';
    fetch(API + '/update/check').then(function (r) { return r.json(); }).then(function (u) {
      if (u.error) return msg("Couldn't check: " + u.error, true);
      if (!u.newer) return msg('You have the latest version (v' + u.installed + ').');
      if (!u.hasLinuxDownload) return msg(u.latest + ' is out (you have v' + u.installed + '), but it has no Linux download.', true);
      msg(u.latest + ' is out (you have v' + u.installed + ').');
      $('sysUpdInstall').style.display = '';
    }).catch(function (e) { msg(e.message, true); });
  });
  $('sysUpdInstall').addEventListener('click', function () {
    if (!confirm('Download and install the update? The server restarts; settings, logs and maps are kept.')) return;
    msg('Downloading the update...');
    fetch(API + '/update/install', { method: 'POST' }).then(json).then(function (r) { waitForRestart('Updated to ' + r.version + ' - restarting...'); }).catch(function (e) { msg(e.message, true); });
  });

  loadTop();
  loadFolders();
})();
