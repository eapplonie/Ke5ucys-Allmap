// Live map tiles - base map feature (not a module), ported from DreadMap's
// modules/maptiles.js. Proxies the current Protomaps daily build through this
// server, caching each tile as an actual file under public/maps/live-cache/
// {z}/{x}/{y}.pbf - not browser storage, so it's portable and survives things
// like a browser cache reset, and works for anywhere outside the bundled
// world/us-overview/denver pmtiles extracts.
//
// Cached by tile LOCATION (z/x/y), not by which day's build it came from -
// byte offsets inside the remote pmtiles file aren't stable across different
// daily builds, but a tile's z/x/y is, so this is what actually lets "replace
// only when we have newer data for that exact spot" work correctly: online,
// every request tries the live build first and overwrites that one tile's
// cache file on success; offline (or the live fetch times out), it falls back
// to whatever's on disk for that spot, however old. Nothing is ever deleted
// just because time passed or a new day's build showed up - only a location
// actually re-fetched gets updated.
//
// Exposes: GET /current, GET /tile/:z/:x/:y

const express = require('express');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { PMTiles } = require('pmtiles');
const { isOffline } = require('./offlinecheck');
const router = express.Router();

const CACHE_DIR = path.join(__dirname, 'public', 'maps', 'live-cache');
const LAST_KNOWN_PATH = path.join(__dirname, 'config', 'maptiles-last-known.json');
const FETCH_TIMEOUT_MS = 2500; // how long to wait for a live tile before giving up (cached tiles never wait on this at all)

function loadLastKnown() {
  try { return JSON.parse(fs.readFileSync(LAST_KNOWN_PATH, 'utf8')).url; } catch (_) { return null; }
}
function saveLastKnown(url) {
  try {
    fs.mkdirSync(path.dirname(LAST_KNOWN_PATH), { recursive: true });
    fs.writeFileSync(LAST_KNOWN_PATH, JSON.stringify({ url }));
  } catch (_) {}
}

let cachedUrl = null;
let cachedAt = 0;
const RECHECK_MS = 6 * 60 * 60 * 1000; // re-verify every 6h; a build date found valid stays valid for a while

// Remembers the last build URL that actually verified as live, on disk - so if
// the server restarts while offline, it can still try that same build (though
// the z/x/y cache works regardless of which build originally populated it).
async function resolveBuildUrl() {
  if (cachedUrl && Date.now() - cachedAt < RECHECK_MS) return cachedUrl;
  // Offline mode: never even attempt the network, not even a HEAD check -
  // fall straight back to whatever build URL (if any) was last known good.
  if (isOffline()) return loadLastKnown();
  const today = new Date();
  for (let i = 0; i < 8; i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const dateStr = d.toISOString().slice(0, 10).replace(/-/g, '');
    const url = `https://build.protomaps.com/${dateStr}.pmtiles`;
    try {
      const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
      if (r.ok) { cachedUrl = url; cachedAt = Date.now(); saveLastKnown(url); return url; }
    } catch (_) { /* try the next date back, or fall through to last-known below */ }
  }
  return loadLastKnown();
}

router.get('/current', async (req, res) => {
  const url = await resolveBuildUrl();
  if (!url) return res.status(503).json({ error: 'no reachable Protomaps build, and no previously-known one to fall back to' });
  res.json({ url });
});

// A pmtiles Source backed by a plain HTTP range-request fetch against the remote build.
class RemoteSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  async getBytes(offset, length) {
    const resp = await fetch(this.url, { headers: { range: `bytes=${offset}-${offset + length - 1}` }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const ab = await resp.arrayBuffer();
    return { data: ab };
  }
}

let pmtilesInstance = null;
let pmtilesInstanceUrl = null;
function getPmtiles(url) {
  if (pmtilesInstanceUrl !== url) {
    pmtilesInstance = new PMTiles(new RemoteSource(url));
    pmtilesInstanceUrl = url;
  }
  return pmtilesInstance;
}

async function fetchAndCacheTile(z, x, y, cacheFile) {
  // Checked again here, not just in resolveBuildUrl() - resolveBuildUrl() can
  // still hand back a last-known build URL while offline, and a tile fetch
  // against it is a REAL network request (an HTTP range GET), not just the
  // build-resolution HEAD check. Nothing past this point may touch the
  // network at all while offline.
  if (isOffline()) throw new Error('offline - not attempting a live tile fetch');
  const buildUrl = await resolveBuildUrl();
  if (!buildUrl) throw new Error('no build available');
  const pm = getPmtiles(buildUrl);
  const result = await Promise.race([
    pm.getZxy(z, x, y),
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), FETCH_TIMEOUT_MS))
  ]);
  if (!result || !result.data) throw new Error('no tile at this location');

  let buf = Buffer.from(result.data);
  // Stored decompressed on disk and served plain - simpler and more robust
  // than relying on Content-Encoding surviving however this gets served later.
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);

  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, buf);
  return buf;
}

router.get('/tile/:z/:x/:y', async (req, res) => {
  const z = parseInt(req.params.z, 10);
  const x = parseInt(req.params.x, 10);
  const y = parseInt(req.params.y, 10);
  const cacheFile = path.join(CACHE_DIR, String(z), String(x), `${y}.pbf`);

  // Already-seen tile: serve the cached file immediately (no network wait at
  // all), and refresh it in the background for next time. Panning back over
  // an area you've already looked at should feel instant, not re-fetch-and-
  // wait every time.
  if (fs.existsSync(cacheFile)) {
    res.set('Content-Type', 'application/x-protobuf');
    res.end(fs.readFileSync(cacheFile));
    fetchAndCacheTile(z, x, y, cacheFile).catch(() => {}); // best-effort, response already sent
    return;
  }

  // Never-seen tile: nothing to show yet, have to wait on the live fetch.
  try {
    const buf = await fetchAndCacheTile(z, x, y, cacheFile);
    res.set('Content-Type', 'application/x-protobuf');
    res.end(buf);
  } catch (err) {
    res.status(204).end();
  }
});

module.exports = router;
