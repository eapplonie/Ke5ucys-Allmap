// Shared offline-mode check - reads config/settings.json's "offline" flag
// fresh on every call (a plain file read, not a cached value), so any file
// that wants to enforce "no network calls while offline" can check this
// directly instead of needing a live HTTP round-trip to GET /api/mode.
// webserver.js's own in-memory settings object is the source of truth
// (and what /api/mode itself reads), but it's local to that file - this just
// reads the same file it also persists to, on disk, from anywhere else.

const fs = require('fs');
const path = require('path');

const SETTINGS_PATH = path.join(__dirname, 'config', 'settings.json');

function isOffline() {
  try {
    return !!JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')).offline;
  } catch (_) {
    return false; // no settings file yet, or unreadable - default to online, same as DEFAULT_SETTINGS in webserver.js
  }
}

module.exports = { isOffline };
