# Changelog

## 0.3.2 (2026-11-30)

- Map popups with no colors of their own (the aircraft popup) were white text on white since 0.3.0: the dark color scheme for input boxes was set for the whole page instead of just the panels. Now panels only.

## 0.3.1 (2026-11-30)

- ADS-B (Windows): works on a fresh install. The bundled dump1090 refused to start without its route files (routes.bin, airports.bin in %TEMP%\dump1090\standing-data\results), which only existed on machines that had them from before. They now ship with Allmap and are put in place when missing.
- Radio Control: each RTL-SDR radio only opens its own dongle (saved by USB name and serial), never another dongle that took its slot. Before, a radio whose dongle was unplugged or moved opened whatever dongle was now in slot 0.
- Radio Control: an unplugged RTL-SDR shows "not responding (unplugged?)" and reconnects by itself when plugged back in (tried every 10 s). Before, it stayed "connected" with a dead rtl_tcp.
- ADS-B: when the 1090 radio stops sending, its planes come off the map right away (before: up to "drop after" + 30 s, still moving), and ADS-B asks Radio Control to re-open the radio. The 1090 status line shows the real state (Starting / Running / Not receiving / No data from the radio); before, it said Running whenever the decoder process existed, and retried forever.

## 0.3.0 (2026-11-30)

- JS8 and FT8: the Receive status reads just "decoding" (no more "decoding - 2279 heard" / "N decodes" count). Manuals updated to match.
- JS8 and FT8: Band activity highlights. "Highlight my call" (on by default, red, color pickable) colors every line with your callsign; "Highlight other stations" adds any callsigns with their own colors (change color / remove from the list). FT8 applies them to Rx frequency too. Saved in each module's settings; manuals updated.
- ADS-B: Alerts. Any number of alerts, each with an on/off box, matching by callsign(s), frequency (1090/978), aircraft type (broadcast category) and/or altitude (above/below/between); none filled in = any plane. Each plays a built-in sound (Chime, Beep, Double beep, Ping, Siren) or an uploaded wav/mp3, and/or makes the map edge glow in a picked color while a match is being received. Fires once per plane; again after it has been gone/not matching for 60 s. Sound plays in the browser, with an output picker and volume saved per browser. Manual updated.
- Modules remember whether they were running: a module running when Allmap stopped (close, restart, reboot, update) starts running again at the next start, if still loaded. Before, every module started stopped every time.
- ADS-B: the saved 1090/978 radios reconnect by themselves after a restart (retries for 3 minutes until Radio Control is up and has them). Before, it tried once at boot, before the server or Radio Control were up, so the radios had to be picked again.
- ADS-B (Windows): the gain set in Radio Control is the gain the 1090 radio gets. Before, dump1090.cfg had `gain = 0` left over from DreadMap and dump1090 used it instead; now ADS-B writes the radio's Radio Control gain into dump1090.cfg right before dump1090 starts (0 = auto).
- ADS-B: follows its radios when Radio Control re-opens them on a new port (gain change, disconnect/reconnect) and restarts the decoder there within 5 s. Before, ADS-B kept reading the old port and got nothing ("SDR wedged" on the Pi) until the radio was picked again.
- ADS-B (Pi): readsb is force-stopped after 2 s when switching (it could take 30+ s to quit). On a Pi with 4+ cores readsb uses preamble threshold 42 by default instead of 58.
- ADS-B: turning online data on/off no longer makes planes your radio hears disappear for a moment; they stay and switch back to the radio's copy. A plane also no longer vanishes when an online response leaves it out while the radio still has it.
- ADS-B manual: new Gain section (how to find the best gain, with the test results from a Windows PC and a Pi 5; auto was by far the worst).
- Radio Control: saving a new gain (or disconnecting) an RTL-SDR no longer gets stuck. On the Pi rtl_tcp ignored the normal stop signal and the save waited forever; it's now force-killed if it hasn't quit in 1.5 s.
- Pi: restarting/stopping the service no longer takes ~90 s. Allmap now shuts its rtl_tcp processes down itself instead of leaving them for systemd to force-kill after its timeout.
- Radio Control: RTL-SDR radios have PPM correction and Bias-T power (asks to confirm, with a warning, before turning it on), and an ADS-B decoder section: receiver location (none, typed in / picked on the map, or the GPS module's position when that module is loaded), phase enhance and DC filter (Windows), preamble threshold and digital AGC (Pi). ADS-B restarts its decoder with them within 5 s of saving.
- Input boxes in every panel use the theme colors (no more white boxes).
- Hover help on settings: settings in Radio Control (add and edit), ADS-B, GPS, APRS, JS8, FT8, Audio Routing and the Map panel show a small (i) after their name; hover it for what the setting does.
- ADS-B (Windows): phase enhance is on by default. Tested on a Nano 2 it roughly doubled planes and range (11 planes / 108 km vs 5-6 / 43-48 km).
- ADS-B manual: decoder settings test results (Windows and Pi 5).
- GPS manual: the "Making your own TTGO GPS" section (pushed in af322ae) removed again; the TTGO GPS write-up goes on GitHub as its own document instead, not in the software.

## 0.2.0 (2026-11-29)

- Raspberry Pi (headless) version: install.sh (install / update / change / uninstall), Pi panels System, Pi Status, Network, Terminal.
- Map keeps its position on reload and module start/stop (no more jumping to Denver).
- ADS-B: the 1090 radio box no longer flips to "None" while running.
- Pi: modules find their own server on port 80.

## 0.1.0

- First release.
