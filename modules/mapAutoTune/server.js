// Map Auto Tune has no server-side work: everything runs in the map page
// (public/autotune.js), which talks to Radio Control's own HTTP API. The
// module loader requires an entry file, so this is an empty router.
const express = require('express');

module.exports = express.Router();
