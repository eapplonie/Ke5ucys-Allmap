// EMWIN text products: what they are, where they're from.
// A product is named by its AWIPS ID: 3 letters of product type + 3 of the
// issuing office (e.g. ZFPBOU = zone forecast from Boulder); EMWIN file names
// add the state (ZFPBOUCO). The text starts with the WMO heading
// (e.g. "FPUS55 KBOU 021530") and the AWIPS ID on its own line.
'use strict';

const TYPES = {
  AFD: 'Area forecast discussion', ZFP: 'Zone forecast', PFM: 'Point forecast matrix', SFT: 'State forecast (tabular)', SFP: 'State forecast',
  NOW: 'Short-term forecast', SPS: 'Special weather statement', HWO: 'Hazardous weather outlook', RWR: 'Regional weather roundup', RTP: 'Max / min temperatures and precipitation',
  TOR: 'Tornado warning', SVR: 'Severe thunderstorm warning', SVS: 'Severe weather statement', FFW: 'Flash flood warning', FFS: 'Flash flood statement', FFA: 'Flood watch',
  FLW: 'Flood warning', FLS: 'Flood statement', WSW: 'Winter weather message', NPW: 'Non-precipitation warning (wind, heat, fog...)', CFW: 'Coastal flood message',
  RFW: 'Red flag warning (fire weather)', FWF: 'Fire weather forecast', FWS: 'Spot fire weather forecast', MWS: 'Marine weather statement', SMW: 'Special marine warning',
  MWW: 'Marine weather message', CWF: 'Coastal waters forecast', OFF: 'Offshore waters forecast', NSH: 'Nearshore marine forecast', GLF: 'Great Lakes forecast', SRF: 'Surf zone forecast',
  HLS: 'Hurricane local statement', TCP: 'Tropical cyclone public advisory', TCD: 'Tropical cyclone discussion', TCM: 'Tropical cyclone forecast advisory', TWO: 'Tropical weather outlook',
  TCU: 'Tropical cyclone update', PNS: 'Public information statement', LSR: 'Local storm report', SWO: 'Storm Prediction Center outlook', SEL: 'Severe weather watch', WOU: 'Watch outline update',
  WCN: 'Watch county notification', SAW: 'Severe weather watch (aviation)', MTR: 'METAR observations', TAF: 'Terminal aerodrome forecast', CLI: 'Daily climate report', CLM: 'Monthly climate report',
  ESF: 'Hydrologic outlook', RVA: 'River summary', RVS: 'River statement', RVD: 'River discussion', LFP: 'Local forecast', ADM: 'Administrative message', AFM: 'Area forecast matrices',
  FTM: 'Radar outage notice', SCS: 'Selected cities summary', EWW: 'Extreme wind warning', SQW: 'Snow squall warning', DSW: 'Dust storm warning', AQA: 'Air quality alert',
  CAE: 'Child abduction emergency', CEM: 'Civil emergency message', EQR: 'Earthquake report', TSU: 'Tsunami message', AWW: 'Airport weather warning', SIG: 'SIGMET (convective)',
  WST: 'SIGMET (convective)', WSV: 'SIGMET (volcanic ash)', FA0: 'Area forecast', FD1: 'Winds aloft forecast', FD8: 'Winds aloft forecast', SYN: 'Synopsis', ZFR: 'Zone forecast (routine)',
  HMD: 'Hydrometeorological discussion', PMD: 'Prognostic discussion', QPF: 'Precipitation forecast', REC: 'Record report', STQ: 'Spotter request', TID: 'Tide report', MIS: 'Miscellaneous',
  ABV: 'Upper air data', HYD: 'Hydrologic summary', SAB: 'Snow avalanche bulletin', AVA: 'Avalanche watch', AVW: 'Avalanche warning', EFP: 'Extended forecast', SFD: 'State forecast discussion'
};
// warnings: kept as a list of their own, every one received (not only the latest)
const WARNING = new Set(['TOR', 'SVR', 'SVS', 'FFW', 'FFS', 'FLW', 'FFA', 'WSW', 'NPW', 'CFW', 'RFW', 'SMW', 'MWW', 'HLS', 'TCP', 'TCU', 'SEL', 'EWW', 'SQW', 'DSW', 'AQA', 'CEM', 'CAE', 'TSU', 'SPS', 'AVW', 'AVA']);

// one text product -> { awips, type, typeName, office, state, wmo, issued, title, states[], warning }
function describe(fileName, text) {
  const head = text.slice(0, 600).replace(/\r/g, '');
  const lines = head.split('\n').map((l) => l.trim()).filter(Boolean);
  let wmo = '', awips = '';
  for (let i = 0; i < lines.length; i++) {
    if (/^[A-Z]{4}\d{2} [A-Z]{4} \d{6}/.test(lines[i])) { wmo = lines[i].slice(0, 18); if (lines[i + 1] && /^[A-Z0-9]{4,6}$/.test(lines[i + 1])) awips = lines[i + 1]; break; }
  }
  const base = String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]+$/, '').toUpperCase();
  let state = '';
  const m8 = /([A-Z0-9]{6})([A-Z]{2})$/.exec(base.split(/[-_]/).pop() || '');
  if (m8) { if (!awips) awips = m8[1]; state = m8[2]; }
  if (!awips) {
    // not an EMWIN product (e.g. an HRIT administrative message): named after its file
    return { awips: base || 'TEXT', type: '', typeName: '', office: '', state: '', wmo: '', title: (base || 'Text').replace(/_/g, ' '), states: [], warning: false };
  }
  const type = awips.slice(0, 3), office = awips.slice(3);
  const states = new Set();
  const ugc = text.match(/\b([A-Z]{2})[CZ]\d{3}/g) || [];
  for (const u of ugc.slice(0, 200)) states.add(u.slice(0, 2));
  if (state) states.add(state);
  const typeName = TYPES[type] || '';
  return { awips, type, typeName, office, state, wmo, title: (typeName || type) + (office ? ' - ' + office : ''), states: Array.from(states).sort(), warning: WARNING.has(type) };
}

module.exports = { TYPES, WARNING, describe };
