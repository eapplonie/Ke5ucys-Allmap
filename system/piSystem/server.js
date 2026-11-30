// System (Linux / Raspberry Pi only) - what the Windows launcher window does,
// in the browser, for the headless Pi. systemd runs the server (starts it at
// boot, restarts it after a crash or after Restart here).
//
// Settings that the launcher keeps (port, start offline, which modules load)
// are plain config/settings.json values written through the base /api/settings,
// so this file only handles what the browser can't do by itself:
//   GET  /modules                 every module folder + whether it loads at the next start
//   POST /restart                 exit; systemd starts the server again
//   GET  /settings/export         download config/settings.json
//   POST /settings/import         upload a settings file (raw body), then restart
//   GET  /mapdata/export          download public/maps as .tar.gz (planet.pmtiles left out)
//   POST /mapdata/import?name=    upload a .zip (Windows export) or .tar.gz, unpacked into public/
//   GET  /folders                 the folders the launcher has buttons for
//   GET  /files?folder=&sub=      list a folder;  GET /file?folder=&sub=&name=  download
//   POST /file?folder=&sub=&name= upload (raw body);  DELETE /file?...  delete
//   GET  /update/check            latest GitHub release vs VERSION.txt
//   POST /update/install          download the Linux release and unpack it over the program, then restart

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawn, execFile } = require('child_process');
const router = express.Router();
const moduleslog = require('../../moduleslog');

const APP = path.join(__dirname, '..', '..');
const MODULES_DIR = path.join(APP, 'modules');
const SETTINGS_PATH = path.join(APP, 'config', 'settings.json');
const UPDATE_REPO = 'eapplonie/Ke5ucys-Allmap';
const LINUX_ASSET = /linux.*\.tar\.gz$/i;

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return d; } };
const version = () => { try { return fs.readFileSync(path.join(APP, 'VERSION.txt'), 'utf8').trim(); } catch (_) { return '0.0.0'; } };

function restartSoon(why) {
  moduleslog.log('piSystem', 'config', `Restarting the server (${why})`);
  setTimeout(() => process.exit(0), 400); // systemd's Restart=always brings it back
}

// Upload helper: streams the raw request body to a file.
function receive(req, dest) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    req.pipe(out);
    out.on('finish', resolve);
    out.on('error', reject);
    req.on('error', reject);
  });
}

// ---- modules to load at the next start
router.get('/modules', (req, res) => {
  const enabled = (readJson(SETTINGS_PATH, {}).moduleEnabled) || {};
  let list = [];
  try {
    list = fs.readdirSync(MODULES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
      const m = readJson(path.join(MODULES_DIR, d.name, 'manifest.json'), null);
      const id = (m && m.id) || d.name;
      return { id, name: (m && m.name) || d.name, enabled: enabled[id] !== false };
    }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (_) {}
  res.json(list);
});

router.post('/restart', (req, res) => { res.json({ ok: true }); restartSoon('Restart pressed'); });

// ---- settings export / import
router.get('/settings/export', (req, res) => {
  if (!fs.existsSync(SETTINGS_PATH)) return res.status(404).json({ error: 'no settings file yet' });
  res.download(SETTINGS_PATH, 'allmap-settings.json');
});
router.post('/settings/import', async (req, res) => {
  const tmp = path.join(os.tmpdir(), 'allmap-settings-import.json');
  try {
    await receive(req, tmp);
    const parsed = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a settings file');
    fs.copyFileSync(tmp, SETTINGS_PATH);
    res.json({ ok: true });
    restartSoon('settings imported');
  } catch (e) { res.status(400).json({ error: 'Import failed: ' + e.message }); }
  finally { fs.rm(tmp, { force: true }, () => {}); }
});

// ---- map data export / import
router.get('/mapdata/export', (req, res) => {
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', 'attachment; filename="allmap-map-data.tar.gz"');
  const tar = spawn('tar', ['-czf', '-', '--exclude=maps/planet.pmtiles', '-C', path.join(APP, 'public'), 'maps']);
  tar.stdout.pipe(res);
  tar.on('error', () => res.end());
  req.on('close', () => { try { tar.kill(); } catch (_) {} });
});
router.post('/mapdata/import', async (req, res) => {
  const name = String(req.query.name || '');
  const isZip = /\.zip$/i.test(name);
  if (!isZip && !/\.(tar\.gz|tgz)$/i.test(name)) return res.status(400).json({ error: 'pick a .zip (from the Windows launcher) or a .tar.gz (from here)' });
  const tmp = path.join(os.tmpdir(), 'allmap-mapdata-import' + (isZip ? '.zip' : '.tar.gz'));
  try {
    await receive(req, tmp);
    const publicDir = path.join(APP, 'public');
    await new Promise((resolve, reject) => {
      // The Windows export zips the whole public/ folder; ours is a tar of public/maps.
      const args = isZip ? ['-m', 'zipfile', '-e', tmp, publicDir] : null;
      const p = isZip ? spawn('python3', args) : spawn('tar', ['-xzf', tmp, '-C', publicDir]);
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => code === 0 ? resolve() : reject(new Error(err.trim() || 'unpack failed')));
    });
    moduleslog.log('piSystem', 'config', `Map data imported from ${name}`);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: 'Import failed: ' + e.message }); }
  finally { fs.rm(tmp, { force: true }, () => {}); }
});

// ---- folders: the launcher's "Open map data folder", "Open config folder"
// and each module's launcherFolders (manifest.json), browsed in the page.
function folders() {
  const list = [
    { key: 'public', label: 'Map data folder', dir: path.join(APP, 'public') },
    { key: 'config', label: 'Config folder', dir: path.join(APP, 'config') }
  ];
  try {
    fs.readdirSync(MODULES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).forEach((d) => {
      const m = readJson(path.join(MODULES_DIR, d.name, 'manifest.json'), null);
      ((m && m.launcherFolders) || []).forEach((f, i) => {
        if (f && f.label && f.path) list.push({ key: `${d.name}:${i}`, label: f.label.replace(/^Open /, ''), dir: path.join(MODULES_DIR, d.name, f.path) });
      });
    });
  } catch (_) {}
  return list;
}
// Resolves folder + sub-path, refusing anything outside that folder.
function resolveIn(req, withName) {
  const f = folders().find((x) => x.key === req.query.folder);
  if (!f) throw new Error('unknown folder');
  const base = path.resolve(f.dir);
  const target = path.resolve(base, String(req.query.sub || ''), withName ? path.basename(String(req.query.name || '')) : '');
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('outside the folder');
  return { f, base, target };
}
router.get('/folders', (req, res) => res.json(folders().map(({ key, label }) => ({ key, label }))));
router.get('/files', (req, res) => {
  try {
    const { target } = resolveIn(req, false);
    fs.mkdirSync(target, { recursive: true });
    const entries = fs.readdirSync(target, { withFileTypes: true }).map((d) => {
      let size = null, mtime = null;
      try { const st = fs.statSync(path.join(target, d.name)); size = st.size; mtime = st.mtimeMs; } catch (_) {}
      return { name: d.name, dir: d.isDirectory(), size: d.isDirectory() ? null : size, mtime };
    }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
    res.json({ entries });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/file', (req, res) => {
  try { const { target } = resolveIn(req, true); res.download(target); } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/file', async (req, res) => {
  try {
    const { target } = resolveIn(req, true);
    if (!req.query.name) throw new Error('no file name');
    await receive(req, target);
    moduleslog.log('piSystem', 'config', `Uploaded ${path.basename(target)}`);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.delete('/file', (req, res) => {
  try {
    const { target } = resolveIn(req, true);
    fs.rmSync(target, { recursive: true, force: true });
    moduleslog.log('piSystem', 'config', `Deleted ${path.basename(target)}`);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- updates from GitHub releases (same releases the Windows launcher checks)
function getJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Ke5ucys-Allmap-Pi', Accept: 'application/vnd.github+json' }, timeout: 15000 }, (r) => {
      let body = '';
      r.on('data', (d) => { body += d; });
      r.on('end', () => {
        if (r.statusCode === 404) return reject(new Error("GitHub doesn't show the releases (the repository is private)"));
        if (r.statusCode !== 200) return reject(new Error('GitHub answered ' + r.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('GitHub timed out')); });
  });
}
function download(url, dest, redirects) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'Ke5ucys-Allmap-Pi' }, timeout: 60000 }, (r) => {
      if ([301, 302, 307, 308].includes(r.statusCode) && r.headers.location && (redirects || 0) < 5) {
        r.resume(); return resolve(download(r.headers.location, dest, (redirects || 0) + 1));
      }
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('download answered ' + r.statusCode)); }
      const out = fs.createWriteStream(dest);
      r.pipe(out); out.on('finish', resolve); out.on('error', reject);
    }).on('error', reject);
  });
}
const vnum = (s) => String(s).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
function newer(a, b) { const x = vnum(a), y = vnum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }
async function latest() {
  const rel = await getJson(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
  const asset = (rel.assets || []).find((a) => LINUX_ASSET.test(a.name));
  return { tag: rel.tag_name, url: rel.html_url, asset: asset ? { name: asset.name, url: asset.browser_download_url } : null };
}
router.get('/update/check', async (req, res) => {
  try {
    const l = await latest();
    res.json({ installed: version(), latest: l.tag, newer: newer(l.tag, version()), hasLinuxDownload: !!l.asset, page: l.url });
  } catch (e) { res.status(502).json({ installed: version(), error: e.message }); }
});
router.post('/update/install', async (req, res) => {
  const tmp = path.join(os.tmpdir(), 'allmap-update.tar.gz');
  const unpackDir = path.join(os.tmpdir(), 'allmap-update');
  try {
    const l = await latest();
    if (!l.asset) throw new Error('the latest release has no Linux download');
    await download(l.asset.url, tmp);
    // Unpack the release and let its own install.sh update the program files
    // (same rules as a normal Update: modules and radio profiles as chosen,
    // data, settings and maps untouched). --files-only = no sudo needed; new
    // system packages or service changes still need ./install.sh --update by hand.
    fs.rmSync(unpackDir, { recursive: true, force: true });
    fs.mkdirSync(unpackDir, { recursive: true });
    await new Promise((resolve, reject) => {
      execFile('tar', ['-xzf', tmp, '-C', unpackDir, '--strip-components=1'], (err, so, se) => err ? reject(new Error((se || err.message).trim())) : resolve());
    });
    await new Promise((resolve, reject) => {
      execFile('bash', [path.join(unpackDir, 'install.sh'), '--update', '--files-only'], { timeout: 300000 },
        (err, so, se) => err ? reject(new Error(((se || '') + (so || '')).trim().split('\n').pop() || err.message)) : resolve());
    });
    res.json({ ok: true, version: l.tag });
    restartSoon(`updated to ${l.tag}`);
  } catch (e) { res.status(400).json({ error: e.message }); }
  finally { fs.rm(tmp, { force: true }, () => {}); fs.rm(unpackDir, { recursive: true, force: true }, () => {}); }
});

module.exports = router;
