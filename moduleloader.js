// Module auto-discovery/loader - this is the standard module API/protocol:
// every module lives in its own folder under modules/, declares itself via a
// manifest.json, and gets mounted automatically. Adding a module means
// dropping its folder in modules/, never editing webserver.js.
//
// manifest.json shape:
//   {
//     "id": "mapPainter",        // used to build default routes/paths
//     "name": "Map Painter",     // display name
//     "entry": "server.js",      // file in this module's folder exporting an Express router
//     "publicDir": "public",     // optional - static assets folder, served at /modules/<id>/
//     "routePrefix": "/api/modules/mapPainter" // optional - defaults to /api/modules/<id>
//   }

const express = require('express');
const fs = require('fs');
const path = require('path');
const moduleslog = require('./moduleslog');

// wasEnabledAtBoot(id) -> bool decides, once, whether a module gets mounted
// into Express AT ALL. A module unchecked before the server starts is never
// require()'d or app.use()'d - the running server has no record of it, it
// doesn't appear in GET /api/modules, there is no way to start it without
// restarting the server with it checked. This is a one-time decision made
// here at load time, not a live toggle.
//
// isEnabled(id) -> bool is checked on every request to a module that WAS
// mounted at boot, so a live Stop/Start (for something you did launch with)
// takes effect immediately without needing to unmount anything from Express
// (which can't be done live) or restart the server.
function loadModules(app, modulesDir, wasEnabledAtBoot, isEnabled) {
  const loaded = [];
  if (!fs.existsSync(modulesDir)) return loaded;

  const entries = fs.readdirSync(modulesDir, { withFileTypes: true }).filter((d) => d.isDirectory());

  entries.forEach((dirent) => {
    const moduleDir = path.join(modulesDir, dirent.name);
    const manifestPath = path.join(moduleDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      const msg = `${dirent.name}: no manifest.json - not a working module, not loaded`;
      console.error(`[moduleloader] ${msg}`);
      moduleslog.log(dirent.name, 'error', msg);
      return;
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      const msg = `${dirent.name}: bad manifest.json - ${e.message}`;
      console.error(`[moduleloader] ${msg}`);
      moduleslog.log(dirent.name, 'error', msg);
      return;
    }

    if (!manifest.id || !manifest.entry) {
      const msg = `${dirent.name}: manifest.json missing required "id" or "entry"`;
      console.error(`[moduleloader] ${msg}`);
      moduleslog.log(dirent.name, 'error', msg);
      return;
    }

    const id = manifest.id;

    if (!wasEnabledAtBoot(id)) {
      console.log(`[moduleloader] skipping module "${manifest.name || id}" - deselected before start`);
      return;
    }

    const routePrefix = manifest.routePrefix || `/api/modules/${id}`;

    function gate(req, res, next) {
      if (!isEnabled(id)) return res.status(404).json({ error: `module "${id}" is stopped` });
      next();
    }

    try {
      const entryPath = path.join(moduleDir, manifest.entry);
      const router = require(entryPath);
      app.use(routePrefix, gate, router);

      if (manifest.publicDir) {
        app.use(`/modules/${id}`, gate, express.static(path.join(moduleDir, manifest.publicDir)));
      }

      loaded.push({
        id: id,
        name: manifest.name || id,
        routePrefix,
        folder: dirent.name,
        panelUrl: manifest.panelUrl || null,
        scriptUrl: manifest.scriptUrl || null,
        resizable: !!manifest.resizable,
        manualUrl: manifest.manualUrl || null
      });
      console.log(`[moduleloader] loaded module "${manifest.name || id}" at ${routePrefix}`);
    } catch (e) {
      const msg = `${dirent.name}: failed to load entry "${manifest.entry}" - ${e.message}`;
      console.error(`[moduleloader] ${msg}`);
      moduleslog.log(id, 'error', msg);
    }
  });

  return loaded;
}

module.exports = { loadModules };
