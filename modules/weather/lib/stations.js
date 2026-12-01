// HF text-broadcast stations (U.S. Coast Guard), from the NWS page
// https://www.weather.gov/marine/uscg_broadcasts ("USCG HF SITOR (NBDP)" and
// "NAVTEX Broadcast Schedule"). SITOR frequencies there are ASSIGNED
// frequencies: the USB dial is 1.7 kHz lower (the page's own note).
// NAVTEX is on 518 kHz (international, English) and 490 kHz (local language).
'use strict';

const SITOR = [
  { call: 'NMF', name: 'Boston', khz: [6314, 8416.5, 12579], times: ['0140'] },
  { call: 'NMF', name: 'Boston', khz: [8416.5, 12579, 16806.5], times: ['1630'] },
  { call: 'NMC', name: 'Pt. Reyes', khz: [8416.5, 16806.5], times: ['0015', '1730'] },
  { call: 'NMO', name: 'Honolulu', khz: [8416.5, 12579, 22376], times: ['0130', '2030'] },
  { call: 'NMO', name: 'Honolulu', khz: [8416.5, 12579], times: ['0730', '1330'] },
  { call: 'NRV', name: 'Guam', khz: [12579, 16806.5, 22376], times: ['0230', '0500', '0900', '1500', '1900', '2315'] }
];

// U.S. NAVTEX stations: identifier letter (B1 of each message) and weather times (UTC).
const NAVTEX = [
  { id: 'J', name: 'Kodiak', times: ['0130', '0530', '0930', '1330', '1730', '2130'] },
  { id: 'X', name: 'Kodiak', times: ['0350', '0750', '1150', '1550', '1950', '2350'] },
  { id: 'W', name: 'Astoria', times: ['0340', '0740', '1140', '1540', '1940', '2340'] },
  { id: 'C', name: 'San Francisco', times: ['0020', '0420', '0820', '1220', '1620', '2020'] },
  { id: 'Q', name: 'Cambria', times: ['0240', '0640', '1040', '1440', '1840', '2240'] },
  { id: 'V', name: 'Marianas', times: ['0330', '0730', '1130', '1530', '1930', '2330'] },
  { id: 'O', name: 'Honolulu', times: ['0220', '0620', '1020', '1420', '1820', '2220'] },
  { id: 'F', name: 'Boston', times: ['0050', '0450', '0850', '1250', '1650', '2050'] },
  { id: 'N', name: 'Portsmouth', times: ['0210', '0610', '1010', '1410', '1810', '2210'] },
  { id: 'E', name: 'Charleston', times: ['0040', '0440', '0840', '1240', '1640', '2040'] },
  { id: 'A', name: 'Miami', times: ['0000', '0400', '0800', '1200', '1600', '2000'] },
  { id: 'R', name: 'San Juan', times: ['0250', '0650', '1050', '1450', '1850', '2250'] },
  { id: 'G', name: 'New Orleans', times: ['0100', '0500', '0900', '1300', '1700', '2100'] }
];
const NAVTEX_KHZ = [518, 490];

// NAVTEX subject indicator (B2 of each message).
const NAVTEX_SUBJECT = {
  A: 'Navigational warning', B: 'Meteorological warning', C: 'Ice report', D: 'Search and rescue / piracy',
  E: 'Meteorological forecast', F: 'Pilot service', G: 'AIS', H: 'LORAN', J: 'Satellite navigation',
  K: 'Other navaids', L: 'Navigational warning (additional)', V: 'Special', W: 'Special', X: 'Special', Y: 'Special', Z: 'No messages'
};

module.exports = { SITOR, NAVTEX, NAVTEX_KHZ, NAVTEX_SUBJECT };
