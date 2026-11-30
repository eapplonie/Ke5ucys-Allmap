#!/usr/bin/env bash
# Ke5ucy's Allmap - Linux / Raspberry Pi (headless) installer.
#
# Run from the unpacked release folder as your normal user (it uses sudo):
#   ./install.sh                 menu: Install, or Update / Change / Uninstall if already installed
#   ./install.sh --update        update an existing install, keeping every choice and all data
#   ./install.sh --uninstall [--delete-data]
#   ./install.sh --yes           install with everything ticked, no questions
#   ./install.sh --update --files-only   program files only, no sudo (the System panel's Install update)
#
# Installs to /opt/ke5ucys-allmap, runs as a systemd service (ke5ucys-allmap)
# under the user who ran this, on port 80. Settings, logs, heard stations,
# module data and maps live inside that folder and are never touched by
# Update or Change.
set -euo pipefail

APP_NAME="Ke5ucy's Allmap"
DEST=/opt/ke5ucys-allmap
SERVICE=ke5ucys-allmap
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERSION="$(cat "$SRC/VERSION.txt" 2>/dev/null || echo '?')"
CHOICES="$DEST/.install-choices"
RUN_USER="${SUDO_USER:-$USER}"

MODE=""; YES=0; DELETE_DATA=0; FILES_ONLY=0
for a in "$@"; do
  case "$a" in
    --update) MODE=update ;;
    --uninstall) MODE=uninstall ;;
    --delete-data) DELETE_DATA=1 ;;
    --yes|-y) YES=1 ;;
    --files-only) FILES_ONLY=1; YES=1 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) echo "Unknown option: $a"; exit 1 ;;
  esac
done

if [ "$(id -u)" -eq 0 ] && [ -z "${SUDO_USER:-}" ]; then
  echo "Run this as your normal user (it uses sudo itself), not as root."; exit 1
fi
say() { printf '\n== %s\n' "$*"; }
have_whiptail() { command -v whiptail >/dev/null 2>&1 && [ -t 0 ] && [ "$YES" -eq 0 ]; }

# ---- what's in this release
mapfile -t ALL_MODULES < <(cd "$SRC/modules" && for d in */; do d=${d%/}; [ -f "$d/manifest.json" ] && echo "$d"; done)
mapfile -t ALL_PROFILES < <(cd "$SRC/profiles" 2>/dev/null && ls *.json 2>/dev/null | sed 's/\.json$//')
module_name() { sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$SRC/modules/$1/manifest.json" | head -1; }
profile_name() { sed -n 's/.*"name": *"\([^"]*\)".*/\1/p' "$SRC/profiles/$1.json" | head -1; }

INSTALLED=0; [ -f "$DEST/webserver.js" ] && [ -f "$CHOICES" ] && INSTALLED=1
PREV_MODULES=""; PREV_PROFILES=""
if [ "$INSTALLED" -eq 1 ]; then
  PREV_MODULES="$(sed -n 's/^modules=//p' "$CHOICES")"
  PREV_PROFILES="$(sed -n 's/^profiles=//p' "$CHOICES")"
fi

# ---- menu
if [ -z "$MODE" ]; then
  if [ "$INSTALLED" -eq 1 ]; then
    if have_whiptail; then
      MODE=$(whiptail --title "$APP_NAME $VERSION" --menu "$APP_NAME is already installed in $DEST." 15 72 3 \
        update "Update - this version, keep all settings, logs, heard stations and maps" \
        change "Change - pick which modules and radio profiles are installed" \
        uninstall "Uninstall" 3>&1 1>&2 2>&3) || exit 0
    else
      echo "$APP_NAME is already installed in $DEST."
      echo "  1) Update   2) Change   3) Uninstall"
      read -rp "Choose [1]: " c
      case "${c:-1}" in 2) MODE=change ;; 3) MODE=uninstall ;; *) MODE=update ;; esac
    fi
  else
    MODE=install
  fi
fi

# ---- uninstall
if [ "$MODE" = uninstall ]; then
  if [ "$DELETE_DATA" -eq 0 ] && [ "$YES" -eq 0 ] && [ -t 0 ]; then
    if have_whiptail; then
      whiptail --title "Uninstall $APP_NAME" --defaultno --yesno "Also delete my data (settings, logs, heard stations, map data and downloaded maps)?" 9 70 && DELETE_DATA=1 || true
    else
      read -rp "Also delete my data (settings, logs, heard stations, maps)? [y/N] " c
      [[ "${c:-n}" =~ ^[Yy] ]] && DELETE_DATA=1
    fi
  fi
  say "Stopping and removing the service"
  sudo systemctl disable --now "$SERVICE" 2>/dev/null || true
  sudo rm -f "/etc/systemd/system/$SERVICE.service" /etc/sudoers.d/ke5ucys-allmap /etc/modprobe.d/ke5ucys-allmap-rtlsdr.conf
  sudo systemctl daemon-reload
  if [ "$DELETE_DATA" -eq 1 ]; then
    sudo rm -rf "$DEST"
    echo "Removed $DEST completely."
  else
    # Keep only the data: config, module/system data, maps, reference data.
    if [ -d "$DEST" ]; then
      cd "$DEST"
      sudo find . -mindepth 1 -maxdepth 1 ! -name config ! -name data ! -name public ! -name modules ! -name system ! -name removed-module-data -exec rm -rf {} +
      for top in modules system; do
        [ -d "$top" ] || continue
        for m in "$top"/*/; do [ -d "$m" ] && sudo find "$m" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +; done
      done
      [ -d public ] && sudo find public -mindepth 1 -maxdepth 1 ! -name maps -exec rm -rf {} +
    fi
    echo "Program removed. Your data is still in $DEST (run install.sh again to reinstall)."
  fi
  exit 0
fi

# ---- choose modules / profiles (install and change)
pick_list() { # $1 title, $2 kind(module|profile), $3 previous (comma list or empty = all)
  local title="$1" kind="$2" prev="$3" items=() id name on
  local -a ids
  if [ "$kind" = module ]; then ids=("${ALL_MODULES[@]}"); else ids=("${ALL_PROFILES[@]}"); fi
  for id in "${ids[@]}"; do
    if [ "$kind" = module ]; then name="$(module_name "$id")"; else name="$(profile_name "$id")"; fi
    on=ON; if [ -n "$prev" ] && [[ ",$prev," != *",$id,"* ]]; then on=OFF; fi
    items+=("$id" "${name:-$id}" "$on")
  done
  if have_whiptail; then
    whiptail --title "$title" --separate-output --checklist "Space ticks / unticks, Enter accepts." 20 72 12 "${items[@]}" 3>&1 1>&2 2>&3 | paste -sd, -
  elif [ "$YES" -eq 1 ] || [ ! -t 0 ]; then
    local out=(); for ((i=0; i<${#items[@]}; i+=3)); do [ "${items[i+2]}" = ON ] && out+=("${items[i]}"); done
    (IFS=,; echo "${out[*]}")
  else
    local out=(); echo "$title" >&2
    for ((i=0; i<${#items[@]}; i+=3)); do
      local def=Y; [ "${items[i+2]}" = OFF ] && def=N
      read -rp "  ${items[i+1]}? [${def}] " c </dev/tty
      c="${c:-$def}"; [[ "$c" =~ ^[Yy] ]] && out+=("${items[i]}")
    done
    (IFS=,; echo "${out[*]}")
  fi
}

if [ "$MODE" = install ] || [ "$MODE" = change ]; then
  MODULES="$(pick_list "$APP_NAME - modules" module "$PREV_MODULES")" || exit 0
  if [[ ",$MODULES," == *",radioControl,"* ]]; then
    PROFILES="$(pick_list "$APP_NAME - radio profiles (Radio Control)" profile "$PREV_PROFILES")" || exit 0
  else
    PROFILES=""
  fi
else
  MODULES="${PREV_MODULES}"; PROFILES="${PREV_PROFILES}"
  # A module or profile that's new in this release is installed by default.
  for m in "${ALL_MODULES[@]}"; do grep -q "^known_modules=.*\b$m\b" "$CHOICES" 2>/dev/null || MODULES="$MODULES,$m"; done
  for p in "${ALL_PROFILES[@]}"; do grep -q "^known_profiles=.*\b$p\b" "$CHOICES" 2>/dev/null || PROFILES="$PROFILES,$p"; done
  MODULES="${MODULES#,}"; PROFILES="${PROFILES#,}"
fi

say "$APP_NAME $VERSION - $MODE"
echo "Modules: ${MODULES:-none}"
echo "Radio profiles: ${PROFILES:-none}"

if [ "$FILES_ONLY" -eq 0 ]; then
# ---- packages
say "Installing the packages it needs (apt)"
PKGS=(nodejs rtl-sdr alsa-utils i2c-tools python3 network-manager tar
      libzstd1 zlib1g libncurses6 libusb-1.0-0 libudev1 libcap2)
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q "${PKGS[@]}"
NODE_MAJOR="$(node -v | sed 's/^v\([0-9]*\).*/\1/')"
[ "$NODE_MAJOR" -ge 18 ] || { echo "Node.js 18 or newer is needed (found $(node -v))."; exit 1; }

# ---- RTL-SDR: keep the TV-tuner kernel driver off the dongles
if ! grep -rqs '^blacklist dvb_usb_rtl28xxu' /etc/modprobe.d/; then
  printf 'blacklist dvb_usb_rtl28xxu\nblacklist rtl2832\nblacklist rtl2830\nblacklist rtl2832_sdr\n' | sudo tee /etc/modprobe.d/ke5ucys-allmap-rtlsdr.conf >/dev/null
  sudo modprobe -r dvb_usb_rtl28xxu 2>/dev/null || true
fi

# ---- user groups: serial ports, sound, I2C (Argon fan), USB, vcgencmd
for g in dialout audio i2c plugdev video; do getent group "$g" >/dev/null && sudo usermod -aG "$g" "$RUN_USER"; done

# ---- stop the old copy while files change
sudo systemctl stop "$SERVICE" 2>/dev/null || true
sudo mkdir -p "$DEST"
sudo chown "$RUN_USER": "$DEST"
fi

say "Copying the program to $DEST"
# Program files (always replaced): everything at the top except data folders.
copy_tree() { # src dest - copies, replacing files, never deleting what's only in dest
  mkdir -p "$2"; (cd "$1" && tar -cf - .) | (cd "$2" && tar -xf -)
}
for item in "$SRC"/*; do
  base="$(basename "$item")"
  case "$base" in
    modules|profiles|data|install.sh) ;;
    public)
      mkdir -p "$DEST/public"
      for p in "$item"/*; do
        [ "$(basename "$p")" = maps ] && continue
        rm -rf "$DEST/public/$(basename "$p")"; cp -a "$p" "$DEST/public/"
      done ;;
    system)
      for s in "$item"/*/; do s="$(basename "$s")"; mkdir -p "$DEST/system/$s"
        (cd "$item/$s" && find . -mindepth 1 -maxdepth 1 ! -name data -exec cp -a {} "$DEST/system/$s/" \;); done ;;
    *) rm -rf "${DEST:?}/$base"; cp -a "$item" "$DEST/" ;;
  esac
done
cp -a "$SRC/install.sh" "$DEST/install.sh"
# Base map and reference data: only when missing.
mkdir -p "$DEST/public/maps" "$DEST/data"
for f in "$SRC"/public/maps/*; do [ -e "$DEST/public/maps/$(basename "$f")" ] || cp -a "$f" "$DEST/public/maps/"; done
(cd "$SRC/data" && find . -type f) | while read -r f; do [ -e "$DEST/data/$f" ] || { mkdir -p "$DEST/data/$(dirname "$f")"; cp -a "$SRC/data/$f" "$DEST/data/$f"; }; done

# Modules: selected ones replaced (their data/ kept); unticked ones removed
# with their data moved aside to removed-module-data/ (put back if re-ticked).
for m in "${ALL_MODULES[@]}"; do
  if [[ ",$MODULES," == *",$m,"* ]]; then
    mkdir -p "$DEST/modules/$m"
    (cd "$DEST/modules/$m" && find . -mindepth 1 -maxdepth 1 ! -name data ! -name catProfiles -exec rm -rf {} +)
    (cd "$SRC/modules/$m" && find . -mindepth 1 -maxdepth 1 ! -name data -exec cp -a {} "$DEST/modules/$m/" \;)
    if [ -d "$DEST/removed-module-data/$m" ] && [ ! -d "$DEST/modules/$m/data" ]; then mv "$DEST/removed-module-data/$m" "$DEST/modules/$m/data"; fi
  elif [ -d "$DEST/modules/$m" ]; then
    if [ -d "$DEST/modules/$m/data" ]; then mkdir -p "$DEST/removed-module-data"; rm -rf "$DEST/removed-module-data/$m"; mv "$DEST/modules/$m/data" "$DEST/removed-module-data/$m"; fi
    rm -rf "${DEST:?}/modules/$m"
  fi
done
# Radio profiles
if [ -d "$DEST/modules/radioControl" ]; then
  mkdir -p "$DEST/modules/radioControl/catProfiles"
  for p in "${ALL_PROFILES[@]}"; do
    if [[ ",$PROFILES," == *",$p,"* ]]; then cp -a "$SRC/profiles/$p.json" "$DEST/modules/radioControl/catProfiles/"
    else rm -f "$DEST/modules/radioControl/catProfiles/$p.json"; fi
  done
fi
# The bundled ADS-B programs are built for one CPU type.
ARCH="$(uname -m)"
if [ -d "$DEST/modules/adsb/bin/linux" ] && [ "$ARCH" != "$(cat "$SRC/ARCH.txt" 2>/dev/null || echo aarch64)" ]; then
  echo "Note: the bundled readsb / dump978 are for $(cat "$SRC/ARCH.txt" 2>/dev/null), this computer is $ARCH - install readsb and dump978 yourself for ADS-B."
  rm -rf "$DEST/modules/adsb/bin/linux"
fi
chmod +x "$DEST/install.sh" "$DEST"/modules/adsb/bin/linux/* "$DEST"/system/piTerminal/pty-helper.py 2>/dev/null || true
[ "$FILES_ONLY" -eq 1 ] || sudo chown -R "$RUN_USER": "$DEST"

{
  echo "version=$VERSION"; echo "user=$RUN_USER"
  echo "modules=$MODULES"; echo "profiles=$PROFILES"
  echo "known_modules=$(IFS=,; echo "${ALL_MODULES[*]}")"; echo "known_profiles=$(IFS=,; echo "${ALL_PROFILES[*]}")"
} > "$CHOICES"

if [ "$FILES_ONLY" -eq 1 ]; then
  say "Files updated to $VERSION (the System panel restarts the server)"; exit 0
fi

# ---- root permissions: only these exact commands, never a password prompt
say "Permissions (sudoers) and the service"
TMP_SUDO="$(mktemp)"
cat > "$TMP_SUDO" <<EOF
# Ke5ucy's Allmap - the few commands its panels need as root.
$RUN_USER ALL=(root) NOPASSWD: /usr/bin/nmcli
$RUN_USER ALL=(root) NOPASSWD: /usr/sbin/reboot, /usr/sbin/poweroff
$RUN_USER ALL=(root) NOPASSWD: /usr/bin/tee /sys/class/thermal/cooling_device0/cur_state
EOF
sudo visudo -cf "$TMP_SUDO" >/dev/null
sudo install -m 0440 -o root -g root "$TMP_SUDO" /etc/sudoers.d/ke5ucys-allmap
rm -f "$TMP_SUDO"

# ---- systemd service
sed -e "s|@USER@|$RUN_USER|g" -e "s|@DEST@|$DEST|g" "$SRC/installer-linux/ke5ucys-allmap.service" | sudo tee "/etc/systemd/system/$SERVICE.service" >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE" >/dev/null 2>&1
sudo systemctl restart "$SERVICE"

sleep 3
PORT="$(sed -n 's/.*"serverPort": *\([0-9]*\).*/\1/p' "$DEST/config/settings.json" 2>/dev/null | head -1)"; PORT="${PORT:-80}"
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
if systemctl is-active --quiet "$SERVICE"; then
  say "Done"
  echo "$APP_NAME $VERSION is running. Open http://${IP:-<pi-address>}$([ "$PORT" = 80 ] || echo ":$PORT") in a browser."
  [ "$MODE" = install ] && echo "(If serial ports or sound cards say permission denied, reboot once so the new group memberships apply.)"
else
  echo "The service didn't start. See: sudo journalctl -u $SERVICE -n 50"; exit 1
fi
