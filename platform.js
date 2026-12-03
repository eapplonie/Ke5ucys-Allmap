// Windows / Linux differences in one place. Most of Ke5ucy's Allmap is plain Node and
// runs the same on both; only the outside programs (rtl_tcp, dump1090/readsb,
// dump978, the sound-card helper) and process cleanup differ.
//
// Windows: programs are the bundled .exe files in each module's bin/ folder.
// Linux (Raspberry Pi): a program bundled in the module's bin/linux/ folder
// is used if it's there, otherwise the system's own copy on PATH (e.g. the
// rtl-sdr package's rtl_tcp).

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const IS_LINUX = process.platform === 'linux';
const IS_WINDOWS = process.platform === 'win32';

// winExe: full path of the bundled Windows .exe. linuxName: program name on Linux.
// moduleBinDir: the module's bin/ folder (checked for bin/linux/<name>).
function tool(winExe, linuxName, moduleBinDir) {
  if (!IS_LINUX) return winExe;
  if (moduleBinDir) {
    const bundled = path.join(moduleBinDir, 'linux', linuxName);
    if (fs.existsSync(bundled)) return bundled;
  }
  for (const dir of ['/usr/local/bin', '/usr/bin']) {
    const p = path.join(dir, linuxName);
    if (fs.existsSync(p)) return p;
  }
  return linuxName; // let PATH resolve it (or fail with a clear ENOENT)
}

// Kills leftover copies of a program from a previous run that was hard-killed.
// names: program names without .exe (e.g. ['rtl_tcp', 'rtl_test']).
function killStray(names) {
  names.forEach((n) => {
    try {
      if (IS_LINUX) execFileSync('pkill', ['-x', n], { stdio: 'ignore' });
      else execFileSync('taskkill', ['/F', '/IM', n + '.exe'], { stdio: 'ignore' });
    } catch (_) { /* none running */ }
  });
}

module.exports = { IS_LINUX, IS_WINDOWS, tool, killStray };
