# Changelog

## 0.4.3 (2026-12-19)

- The Pi Status panel is called Status on a Linux machine that isn't a Raspberry Pi (a NAS, a PC); the panel group in the module list is headed System instead of Pi.
- Winlink: gateway list refreshed (as of 2026-12-19).

## 0.4.2 (2026-12-05)

- Sound cards on Windows are handled inside Ke5ucy's Allmap itself (APRS, FT8, JS8, HF Weather, Weather Radio Alerts, Winlink) - the separate audio helper program is gone.
- APRS: the receive bar is live, 10 times a second - green is the loudness, blue behind it is the peak (red when clipping). A full grey bar with NO AUDIO means the sound card has sent nothing for 3 seconds; the bar never shows an old level.
- APRS: the sound card lists follow cards being plugged in and unplugged while the page is open, and a USB card Windows renumbers ("4- USB PnP" back as "3- USB PnP") is followed by itself.
- Manuals: turn off Windows 11 Voice Clarity (Audio enhancements) on the radio's input sound card - it is noise suppression for voices and strips the radio's audio and data tones (APRS, FT8, JS8, HF Weather, Weather Radio Alerts, Winlink).
- Winlink: one Radio setup - the radio and its sound cards - used by packet, ARDOP and VARA; ARDOP is always the built-in one. Old per-mode settings are carried over.
- Winlink: Find gateways near me lists the ones within a distance you set (VHF/UHF and HF apart); All gateways lists every one, with no limit on how many.
- Winlink: a gateway's hours show green when it is on the air now, red when not (finder and your list).
- Winlink: the finder can filter by frequency band; its band, mode, distance and filter choices are kept.
- Winlink: gateway list refreshed (as of 2026-12-05).

## 0.4.1 (2026-12-03)

- Winlink: ARDOP is built in for HF, on Windows and the Raspberry Pi. Pick the radio's sound cards for ARDOP in Radio setup and Ke5ucy's Allmap runs ARDOP itself for each connection (ardopcf 1.0.4.1.3, MIT licence, by Rick Muething, John Wiseman and Peter LaRue - github.com/pflarue/ardop), keying the radio through Radio Control, with a TX level setting. Leave the sound cards empty to use an ARDOP program you run yourself, as before.
- Winlink: Packet 9600 (G3RUH) and 4800 in the built-in modem, besides 1200.
- Winlink: Find gateways near me - Winlink's public gateway list ships with the module (as of 2026-12-03); nearest first from the GPS or a grid, by mode (packet, ARDOP, VARA HF, VARA FM), VHF/UHF and HF apart, one click to add. It needs a location (grid box, or the GPS module - its last fix is used while it's stopped) and says when the GPS module is off or has no position.
- Winlink: Connect tunes a radio with CAT to the gateway's frequency and the radio's data mode first (PKT / DATA-FM for packet and VARA FM, DIG / DATA-U for ARDOP and VARA HF). A radio without CAT is left as it is.
- Winlink: Stop trying works while still connecting; pop-up windows close on a click outside or Escape; the gateway list warns when it is out of date (so do the airport, FAA and repeater lists on the map panel).
- Radio Control: SWR meter on the virtual radio for the FT-817, FT-857, FT-891, FT-950, FT-991A; the S-meter shows the TX meter while transmitting (FT-857, FT-891, FT-950, FT-991A, FTDX10); the FT-857's power meter is scaled for 2 m and 70 cm.
- The full name Ke5ucy's Allmap everywhere (text, manuals, tooltips, ADIF log headers); Ke5ucys-Allmap is what's sent in the APRS-IS login, JS8 and HamDB lookups.
- FT8 / JS8: the grid box shows the GPS grid while Grid from GPS is on.

## 0.4.0 (2026-12-02)

- New weather modules, all decoded in Ke5ucy's Allmap itself (no outside decoder programs, no internet needed to receive):
  - HF Weather: radiofax charts (schedules for the U.S. Coast Guard stations, chart names and map areas, full-size live view, schedule window), SITOR-B high seas text, NAVTEX and RTTY. From an SDR or any HF radio's audio through a sound card, tuned by CAT through Radio Control.
  - FIS-B Weather: the FAA's 978 MHz broadcast - regional and whole-U.S. NEXRAD radar on the map, METARs as flight-category dots with their TAFs, PIREPs, winds aloft, AIRMETs / SIGMETs, NOTAMs, ground stations heard.
  - Meteor Satellites: Meteor-M LRPT pictures on 137 MHz, every pass above a set elevation recorded by itself; passes worked out from the satellites' orbits; location from the GPS module.
  - GOES Satellite: GOES-East / GOES-West HRIT and EMWIN on 1694.1 MHz - full-disk pictures (one can be laid on the map), and every NWS forecast, discussion and warning for the whole U.S., searchable by state, office and product. Dish pointing from your location, signal quality bar for aiming.
  - Weather Radio Alerts: NOAA Weather Radio's digital SAME alerts - an SDR hears all seven channels at once, or any radio's audio. Event, counties (named and on the map), times, sender; your county marked, with a sound.
  - Winlink: radio email with a Winlink client written here - packet with a built-in sound-card modem, a KISS TNC, ARDOP, VARA or telnet; any radio through Radio Control. Weather by request: Winlink's catalog and Saildocs.
- The old Weather module is gone; APRS weather stations stay in the APRS module. Each new module takes over its part of the old Weather module's data the first time it runs.
- Radio Control: Yaesu FTM-400XDR / FTM-400DR profile (DigiRig on the DATA jack: audio and PTT; the radio has no CAT).
- Hover help: no more (i) marks or question-mark cursor; every panel's descriptions show at once in a box by the mouse.
- Pi: sound card input levels read back right (a USB card's Mic control has a monitor level and an input level - the monitor's was shown), and setting an input level turns the card's Auto Gain Control off (it drove the input to full scale whatever the level).
- SDR modules: IQ samples stay paired when the network splits a read on an odd byte (I and Q could swap for the rest of the stream).
- Manual: a Weather by radio section comparing the weather modules; every new module has its own manual.

## 0.3.2 (2026-11-30)

- Map popups with no colors of their own (the aircraft popup) were white text on white since 0.3.0: the dark color scheme for input boxes was set for the whole page instead of just the panels. Now panels only.

## 0.3.1 (2026-11-30)

- ADS-B (Windows): works on a fresh install. The bundled dump1090 refused to start without its route files (routes.bin, airports.bin in %TEMP%\dump1090\standing-data\results), which only existed on machines that had them from before. They now ship with Ke5ucy's Allmap and are put in place when missing.
- Radio Control: each RTL-SDR radio only opens its own dongle (saved by USB name and serial), never another dongle that took its slot. Before, a radio whose dongle was unplugged or moved opened whatever dongle was now in slot 0.
- Radio Control: an unplugged RTL-SDR shows "not responding (unplugged?)" and reconnects by itself when plugged back in (tried every 10 s). Before, it stayed "connected" with a dead rtl_tcp.
- ADS-B: when the 1090 radio stops sending, its planes come off the map right away (before: up to "drop after" + 30 s, still moving), and ADS-B asks Radio Control to re-open the radio. The 1090 status line shows the real state (Starting / Running / Not receiving / No data from the radio); before, it said Running whenever the decoder process existed, and retried forever.

## 0.3.0 (2026-11-30)

- JS8 and FT8: the Receive status reads just "decoding" (no more "decoding - 2279 heard" / "N decodes" count). Manuals updated to match.
- JS8 and FT8: Band activity highlights. "Highlight my call" (on by default, red, color pickable) colors every line with your callsign; "Highlight other stations" adds any callsigns with their own colors (change color / remove from the list). FT8 applies them to Rx frequency too. Saved in each module's settings; manuals updated.
- ADS-B: Alerts. Any number of alerts, each with an on/off box, matching by callsign(s), frequency (1090/978), aircraft type (broadcast category) and/or altitude (above/below/between); none filled in = any plane. Each plays a built-in sound (Chime, Beep, Double beep, Ping, Siren) or an uploaded wav/mp3, and/or makes the map edge glow in a picked color while a match is being received. Fires once per plane; again after it has been gone/not matching for 60 s. Sound plays in the browser, with an output picker and volume saved per browser. Manual updated.
- Modules remember whether they were running: a module running when Ke5ucy's Allmap stopped (close, restart, reboot, update) starts running again at the next start, if still loaded. Before, every module started stopped every time.
- ADS-B: the saved 1090/978 radios reconnect by themselves after a restart (retries for 3 minutes until Radio Control is up and has them). Before, it tried once at boot, before the server or Radio Control were up, so the radios had to be picked again.
- ADS-B (Windows): the gain set in Radio Control is the gain the 1090 radio gets. Before, dump1090.cfg had `gain = 0` left over from DreadMap and dump1090 used it instead; now ADS-B writes the radio's Radio Control gain into dump1090.cfg right before dump1090 starts (0 = auto).
- ADS-B: follows its radios when Radio Control re-opens them on a new port (gain change, disconnect/reconnect) and restarts the decoder there within 5 s. Before, ADS-B kept reading the old port and got nothing ("SDR wedged" on the Pi) until the radio was picked again.
- ADS-B (Pi): readsb is force-stopped after 2 s when switching (it could take 30+ s to quit). On a Pi with 4+ cores readsb uses preamble threshold 42 by default instead of 58.
- ADS-B: turning online data on/off no longer makes planes your radio hears disappear for a moment; they stay and switch back to the radio's copy. A plane also no longer vanishes when an online response leaves it out while the radio still has it.
- ADS-B manual: new Gain section (how to find the best gain, with the test results from a Windows PC and a Pi 5; auto was by far the worst).
- Radio Control: saving a new gain (or disconnecting) an RTL-SDR no longer gets stuck. On the Pi rtl_tcp ignored the normal stop signal and the save waited forever; it's now force-killed if it hasn't quit in 1.5 s.
- Pi: restarting/stopping the service no longer takes ~90 s. Ke5ucy's Allmap now shuts its rtl_tcp processes down itself instead of leaving them for systemd to force-kill after its timeout.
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
