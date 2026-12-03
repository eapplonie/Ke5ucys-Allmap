"""Builds the Linux / Raspberry Pi release:
    installer/output/Ke5ucys-Allmap-<version>-linux-arm64.tar.gz

Inside, one folder ke5ucys-allmap-<version>/ holding the program, install.sh
and the systemd unit. The program part is a clean copy: the files git tracks
(or would track - new files not yet added count too), minus Windows-only
parts, plus the production node_modules, the small base map, the reference
data (not your repeater export) and the Pi-built readsb / dump978 / uat2json
and ardopcf (ARDOP for Winlink HF)
from installer/cache/linux-arm64/. No settings, logs, module data or map
caches - those only ever live on the machine.

    python installer/build-linux.py
"""
import io, os, shutil, subprocess, sys, tarfile, tempfile, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION = open(os.path.join(ROOT, 'VERSION.txt'), encoding='utf-8').read().strip()
TOP = f'ke5ucys-allmap-{VERSION}'
OUT_DIR = os.path.join(ROOT, 'installer', 'output')
OUT = os.path.join(OUT_DIR, f'Ke5ucys-Allmap-{VERSION}-linux-arm64.tar.gz')
CACHE_BINS = os.path.join(ROOT, 'installer', 'cache', 'linux-arm64')
# ARDOP for Winlink HF: ardopcf (MIT, github.com/pflarue/ardop), pinned release, fetched into the cache once
ARDOP_URL = 'https://github.com/pflarue/ardop/releases/download/1.0.4.1.3/ardopcf_arm_Linux_64'

# Windows-only or build-only parts that never go in the Linux release.
SKIP_PREFIXES = ('launcher/', 'installer/', 'modules/aprs/helper/', 'publish/')
SKIP_FILES = {'.gitignore'}


def git_files():
    out = subprocess.run(['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
                         cwd=ROOT, capture_output=True, check=True).stdout.decode('utf-8')
    files = [f for f in out.split('\0') if f]
    keep = []
    for f in files:
        if f in SKIP_FILES or f.startswith(SKIP_PREFIXES):
            continue
        if not os.path.isfile(os.path.join(ROOT, f)):
            continue  # deleted but not yet committed
        keep.append(f)
    return keep


def add(tar, src, arc):
    info = tar.gettarinfo(src, f'{TOP}/{arc}')
    info.uid = info.gid = 0
    info.uname = info.gname = 'root'
    exe = arc == 'install.sh' or arc.endswith('.py') and 'piTerminal' in arc or arc.startswith(('modules/adsb/bin/linux/', 'modules/winlink/bin/linux/'))
    info.mode = 0o755 if exe else (0o755 if info.isdir() else 0o644)
    with open(src, 'rb') as fh:
        tar.addfile(info, fh)


def add_bytes(tar, data, arc, mode=0o644):
    info = tarfile.TarInfo(f'{TOP}/{arc}')
    info.size = len(data); info.mode = mode
    tar.addfile(info, io.BytesIO(data))


def main():
    for b in ('readsb', 'dump978', 'uat2json'):
        if not os.path.isfile(os.path.join(CACHE_BINS, b)):
            sys.exit(f'missing installer/cache/linux-arm64/{b} (copy it from the Pi\'s /usr/local/bin)')
    ardop = os.path.join(CACHE_BINS, 'ardopcf')
    if not os.path.isfile(ardop):
        print('== fetching ardopcf')
        urllib.request.urlretrieve(ARDOP_URL, ardop)
    os.makedirs(OUT_DIR, exist_ok=True)
    files = git_files()

    with tempfile.TemporaryDirectory() as tmp:
        # Production node_modules, installed fresh from the lock file.
        # (serialport's native part ships prebuilt for linux-arm64 inside its package.)
        for f in ('package.json', 'package-lock.json'):
            shutil.copy(os.path.join(ROOT, f), tmp)
        print('== npm ci (production)')
        subprocess.run('npm ci --omit=dev --no-audit --no-fund --loglevel=error', cwd=tmp, shell=True, check=True)

        print('== writing', OUT)
        with tarfile.open(OUT, 'w:gz', compresslevel=9) as tar:
            for f in files:
                arc = f
                if f.startswith('modules/radioControl/catProfiles/'):
                    arc = 'profiles/' + os.path.basename(f)  # install.sh puts the ticked ones back
                add(tar, os.path.join(ROOT, f), arc)
            for f in ('install.sh', 'ke5ucys-allmap.service'):
                src = os.path.join(ROOT, 'installer', 'linux', f)
                add(tar, src, f if f == 'install.sh' else 'installer-linux/' + f)
            for m in ('world.pmtiles', 'us-overview.pmtiles'):
                add(tar, os.path.join(ROOT, 'public', 'maps', m), 'public/maps/' + m)
            # data/ reference CSVs come from git above (the repeater export is git-ignored)
            for b in ('readsb', 'dump978', 'uat2json'):
                add(tar, os.path.join(CACHE_BINS, b), 'modules/adsb/bin/linux/' + b)
            add(tar, ardop, 'modules/winlink/bin/linux/ardopcf')
            add_bytes(tar, b'aarch64\n', 'ARCH.txt')
            nm = os.path.join(tmp, 'node_modules')
            for dirpath, _, names in os.walk(nm):
                for n in names:
                    p = os.path.join(dirpath, n)
                    add(tar, p, 'node_modules/' + os.path.relpath(p, nm).replace(os.sep, '/'))
    print(f'== done: {os.path.getsize(OUT) / 1048576:.1f} MB')


if __name__ == '__main__':
    main()
