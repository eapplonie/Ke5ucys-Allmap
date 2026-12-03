# Ke5ucy's Allmap

One offline-first map for the radio shack. It runs on Windows: a small launcher starts a local web server, and the map opens in your browser at `http://localhost:3100`.

Everything shows on the same map: aircraft, APRS stations, JS8 and FT8 contacts, airports, repeaters and your own position. It works with no internet using the bundled base map and whatever map tiles it has cached; when online, it fetches and caches current map detail as you look around.

## Modules

Every module is optional and can be left out at install time.

| Module | What it does |
|---|---|
| **ADS-B** | Aircraft from an RTL-SDR on 1090 MHz and 978 MHz (dump1090 / dump978), optionally mixed with online data from adsb.lol. |
| **APRS** | A full APRS station: 1200 baud packets through a sound card (built-in modem, no TNC), messages, beacons and APRS-IS. |
| **JS8** | A JS8 modem written for this program (no JS8Call needed). Heard stations and directed traffic are drawn on the map. |
| **FT8** | An FT8 modem with WSJT-X style Tx1–Tx6 auto-sequencing and an ADIF log. QSOs are drawn on the map. |
| **Radio Control** | CAT control from per-radio JSON profiles, plus RTL-SDR dongles shared through rtl_tcp. |
| **Audio Routing** | Plays a radio's receive audio through the PC speakers. |
| **GPS** | Your position from a USB GPS or a TTGO GPS board on the network; remembers the last fix. |
| **Map Auto Tune** | Right-click a frequency on the map (an airport or a repeater) to tune the radio to it. |
| **Map Painter** | Draw on the map. |
| **HF Weather** | Radiofax weather charts, SITOR-B high seas text, NAVTEX and RTTY, decoded here from an SDR or any HF radio's audio (CAT tuning through Radio Control). |
| **FIS-B Weather** | The FAA's 978 MHz weather broadcast from an SDR: NEXRAD radar and METARs on the map, TAFs, PIREPs, winds aloft, AIRMETs / SIGMETs. |
| **Meteor Satellites** | Meteor-M weather satellite pictures (LRPT, 137 MHz), recorded by itself on every pass and decoded here. |
| **GOES Satellite** | GOES HRIT / EMWIN (1694.1 MHz, dish + SDR): full-disk satellite pictures and every NWS forecast and warning for the whole U.S. |
| **Weather Radio Alerts** | NOAA Weather Radio's digital SAME alerts (all seven channels at once from an SDR, or any radio's audio): warnings for your county on the map. |
| **Winlink** | Radio email (packet 1200 / 4800 / 9600 with a built-in modem, KISS TNC, ARDOP built in for HF on Windows and the Pi, VARA, telnet); finds the gateways near you and weather by request: the Winlink catalog and Saildocs. |

Radio profiles included: Yaesu FT-817/ND, FT-857, FT-891, FT-950, FT-991A, FTDX10, FTM-400XDR / FTM-400DR (DigiRig: audio and PTT), QRP Labs QDX and (tr)uSDX.

All the weather is received and decoded in Ke5ucy's Allmap itself, with no internet needed to receive it; the manual's *Weather by radio* section compares the weather modules.

## Install

Download a setup file from [Releases](../../releases):

- **Ke5ucy's Allmap Setup.exe**: small. It downloads Node.js and, if your PC doesn't already have it, the .NET 8 Desktop Runtime while it installs.
- **Ke5ucy's Allmap Setup Full.exe**: everything is inside, so it installs with no internet.

Both let you choose which modules, radio profiles and USB drivers to install. The drivers are RTL-SDR (Zadig), CP210x, FTDI, CH340/CH343 and Prolific.

Running setup again offers **Update**, **Change** or **Uninstall**. Update keeps all your settings, logs and map data. Uninstall keeps your data unless you tick the delete box.

The launcher checks this repository for new releases each time it opens.

## Raspberry Pi (headless)

The same program runs on a Raspberry Pi with no screen attached: open the map from any computer or phone on the network at `http://<pi address>`. Tested on a Pi 5 (1 GB) with Raspberry Pi OS / Debian 13, 64-bit.

1. Get `Ke5ucys-Allmap-<version>-linux-arm64.tar.gz` from [Releases](../../releases) onto the Pi.
2. Run `tar -xzf Ke5ucys-Allmap-*-linux-arm64.tar.gz`, then `cd ke5ucys-allmap-*`, then `./install.sh`.
3. Tick the modules and radio profiles you want. Reboot once after the first install.

It installs to `/opt/ke5ucys-allmap` and runs as a service on port 80. Running `./install.sh` again offers Update, Change or Uninstall, the same as the Windows setup.

On the Pi, four extra panels take the place of the Windows launcher:

- **System:** port, restart, modules, settings and map data, files, updates.
- **Pi Status:** temperature, CPU, fan, RAM, SD card, reboot and shut down.
- **Network:** saved Wi-Fi networks and a fallback hotspot.
- **Terminal:** a shell on the Pi.

## Languages

- **JavaScript**: almost all of it. That's the Node.js server, every module, and the map pages in the browser (with HTML and CSS).
- **C# (.NET 8)**: the launcher window, and the small audio helper that APRS, JS8 and FT8 use for the sound card.
- **Inno Setup script (Pascal-style)**: the setup files' screens and logic.
- **PowerShell / Python / Bash**: the build scripts and the Linux `install.sh`.
- **JSON**: radio profiles, module manifests and settings.

The bundled outside programs (dump1090, dump978, rtl_tcp) are written in C. They aren't part of this project's code.

## Build from source

You need Windows x64, the .NET 8 SDK, Node.js 20 and Inno Setup 6.

- **Run it without installing:** run `npm install`, then `node webserver.js 3100`. Alternatively, build `launcher/AllmapLauncher.csproj` and run the launcher.
- **Build the setup files:** run `installer\build.ps1`. The bundled programs and drivers are not in this repository; `installer\build.ps1` lists what `installer\cache` and the modules' `bin` folders need to contain.

The manual is in the program under **Manual**, and every module has its own manual page.

## Credits

- The JS8 modem is ported from [JS8Call](https://github.com/js8call/js8call).
- The FT8 encoder and decoder follow [ft8_lib](https://github.com/kgoba/ft8_lib) and the WSJT-X protocol documents.
- ADS-B uses dump1090 and dump978.
- The base map is drawn with [MapLibre GL](https://maplibre.org/) using [Protomaps](https://protomaps.com/) tiles from OpenStreetMap data.
- Airport data comes from [OurAirports](https://ourairports.com/).

## License

Private. All rights reserved; see [LICENSE](LICENSE). Third-party components keep their own licenses, listed there.
