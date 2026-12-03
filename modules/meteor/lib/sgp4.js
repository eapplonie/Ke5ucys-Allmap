// SGP4 orbit propagation (near-Earth satellites, period < 225 minutes - the
// polar weather satellites) and pass prediction. Written from the published
// algorithm (Hoots & Roehrich, Spacetrack Report #3, as revised by Vallado et
// al. 2006), WGS-72 constants as SGP4 requires.
//
//   const sat = parseTle(name, line1, line2)
//   propagate(sat, date)            -> { r: [x,y,z] km TEME, v: [...] km/s } or null
//   lookAngles(sat, date, obs)      -> { az, el, rangeKm, lat, lon, altKm }
//   passes(sat, obs, from, hours, minEl) -> [{ aos, los, maxEl, maxAt, track: [[lon,lat],...] }]
// obs = { lat, lon, altKm } (degrees)
'use strict';

const PI = Math.PI, TWOPI = 2 * PI, DEG = PI / 180;
// WGS-72
const MU = 398600.8, RE = 6378.135, XKE = 60 / Math.sqrt(RE * RE * RE / MU);
const J2 = 0.001082616, J3 = -0.00000253881, J4 = -0.00000165597;
const J3OJ2 = J3 / J2, X2O3 = 2 / 3, TUMIN = 1 / XKE;

function parseTle(name, l1, l2) {
  const f = (s, a, b) => parseFloat(s.slice(a, b));
  const expo = (s) => { s = s.trim(); if (!s) return 0; const m = /^([+-]?)(\d+)([+-]\d)$/.exec(s.replace(/\s/g, '')); if (!m) return 0; return (m[1] === '-' ? -1 : 1) * parseFloat('0.' + m[2]) * Math.pow(10, +m[3]); };
  const yy = +l1.slice(18, 20), day = f(l1, 20, 32);
  const year = yy < 57 ? 2000 + yy : 1900 + yy;
  const epoch = Date.UTC(year, 0, 1) + (day - 1) * 86400000;
  const sat = {
    name: name.trim(), norad: +l1.slice(2, 7), epochMs: epoch,
    bstar: expo(l1.slice(53, 61)),
    inclo: f(l2, 8, 16) * DEG, nodeo: f(l2, 17, 25) * DEG, ecco: parseFloat('0.' + l2.slice(26, 33).trim()),
    argpo: f(l2, 34, 42) * DEG, mo: f(l2, 43, 51) * DEG, no: f(l2, 52, 63) * TWOPI / 1440   // rad/min
  };
  init(sat);
  return sat;
}

function init(s) {
  // recover original mean motion and semi-major axis
  const ss = 78 / RE + 1, qzms2t = Math.pow((120 - 78) / RE, 4);
  const cosio = Math.cos(s.inclo), sinio = Math.sin(s.inclo);
  const cosio2 = cosio * cosio, eccsq = s.ecco * s.ecco, omeosq = 1 - eccsq, rteosq = Math.sqrt(omeosq);
  const ak = Math.pow(XKE / s.no, X2O3);
  const d1 = 0.75 * J2 * (3 * cosio2 - 1) / (rteosq * omeosq);
  let del = d1 / (ak * ak);
  const adel = ak * (1 - del * del - del * (1 / 3 + 134 * del * del / 81));
  del = d1 / (adel * adel);
  s.no = s.no / (1 + del);
  const ao = Math.pow(XKE / s.no, X2O3);
  const po = ao * omeosq, con42 = 1 - 5 * cosio2, con41 = -con42 - cosio2 - cosio2;
  const posq = po * po, rp = ao * (1 - s.ecco);
  s.deep = (TWOPI / s.no) >= 225;
  s.isimp = rp < (220 / RE + 1);
  let sfour = ss, qzms24 = qzms2t;
  const perige = (rp - 1) * RE;
  if (perige < 156) {
    sfour = perige - 78;
    if (perige < 98) sfour = 20;
    qzms24 = Math.pow((120 - sfour) / RE, 4);
    sfour = sfour / RE + 1;
  }
  const pinvsq = 1 / posq, tsi = 1 / (ao - sfour);
  s.eta = ao * s.ecco * tsi;
  const etasq = s.eta * s.eta, eeta = s.ecco * s.eta, psisq = Math.abs(1 - etasq);
  const coef = qzms24 * Math.pow(tsi, 4), coef1 = coef / Math.pow(psisq, 3.5);
  const cc2 = coef1 * s.no * (ao * (1 + 1.5 * etasq + eeta * (4 + etasq)) + 0.375 * J2 * tsi / psisq * con41 * (8 + 3 * etasq * (8 + etasq)));
  s.cc1 = s.bstar * cc2;
  let cc3 = 0;
  if (s.ecco > 1e-4) cc3 = -2 * coef * tsi * J3OJ2 * s.no * sinio / s.ecco;
  s.x1mth2 = 1 - cosio2;
  s.cc4 = 2 * s.no * coef1 * ao * omeosq * (s.eta * (2 + 0.5 * etasq) + s.ecco * (0.5 + 2 * etasq) - J2 * tsi / (ao * psisq) *
    (-3 * con41 * (1 - 2 * eeta + etasq * (1.5 - 0.5 * eeta)) + 0.75 * s.x1mth2 * (2 * etasq - eeta * (1 + etasq)) * Math.cos(2 * s.argpo)));
  s.cc5 = 2 * coef1 * ao * omeosq * (1 + 2.75 * (etasq + eeta) + eeta * etasq);
  const cosio4 = cosio2 * cosio2;
  const temp1 = 1.5 * J2 * pinvsq * s.no, temp2 = 0.5 * temp1 * J2 * pinvsq, temp3 = -0.46875 * J4 * pinvsq * pinvsq * s.no;
  s.mdot = s.no + 0.5 * temp1 * rteosq * con41 + 0.0625 * temp2 * rteosq * (13 - 78 * cosio2 + 137 * cosio4);
  s.argpdot = -0.5 * temp1 * con42 + 0.0625 * temp2 * (7 - 114 * cosio2 + 395 * cosio4) + temp3 * (3 - 36 * cosio2 + 49 * cosio4);
  const xhdot1 = -temp1 * cosio;
  s.nodedot = xhdot1 + (0.5 * temp2 * (4 - 19 * cosio2) + 2 * temp3 * (3 - 7 * cosio2)) * cosio;
  s.omgcof = s.bstar * cc3 * Math.cos(s.argpo);
  s.xmcof = s.ecco > 1e-4 ? -X2O3 * coef * s.bstar / eeta : 0;
  s.nodecf = 3.5 * omeosq * xhdot1 * s.cc1;
  s.t2cof = 1.5 * s.cc1;
  s.xlcof = Math.abs(cosio + 1) > 1.5e-12 ? -0.25 * J3OJ2 * sinio * (3 + 5 * cosio) / (1 + cosio) : -0.25 * J3OJ2 * sinio * (3 + 5 * cosio) / 1.5e-12;
  s.aycof = -0.5 * J3OJ2 * sinio;
  s.delmo = Math.pow(1 + s.eta * Math.cos(s.mo), 3);
  s.sinmao = Math.sin(s.mo);
  s.x7thm1 = 7 * cosio2 - 1;
  s.con41 = con41;
  if (!s.isimp) {
    const cc1sq = s.cc1 * s.cc1;
    s.d2 = 4 * ao * tsi * cc1sq;
    const temp = s.d2 * tsi * s.cc1 / 3;
    s.d3 = (17 * ao + sfour) * temp;
    s.d4 = 0.5 * temp * ao * tsi * (221 * ao + 31 * sfour) * s.cc1;
    s.t3cof = s.d2 + 2 * cc1sq;
    s.t4cof = 0.25 * (3 * s.d3 + s.cc1 * (12 * s.d2 + 10 * cc1sq));
    s.t5cof = 0.2 * (3 * s.d4 + 12 * s.cc1 * s.d3 + 6 * s.d2 * s.d2 + 15 * cc1sq * (2 * s.d2 + cc1sq));
  }
}

// tsince: minutes from the TLE epoch
function sgp4(s, tsince) {
  if (s.deep) return null;   // geostationary / high orbits: not handled (not needed for the polar satellites)
  const xmdf = s.mo + s.mdot * tsince, argpdf = s.argpo + s.argpdot * tsince, nodedf = s.nodeo + s.nodedot * tsince;
  let argpm = argpdf, mm = xmdf;
  const t2 = tsince * tsince;
  let nodem = nodedf + s.nodecf * t2, tempa = 1 - s.cc1 * tsince, tempe = s.bstar * s.cc4 * tsince, templ = s.t2cof * t2;
  if (!s.isimp) {
    const delomg = s.omgcof * tsince;
    const delm = s.xmcof * (Math.pow(1 + s.eta * Math.cos(xmdf), 3) - s.delmo);
    const temp = delomg + delm;
    mm = xmdf + temp; argpm = argpdf - temp;
    const t3 = t2 * tsince, t4 = t3 * tsince;
    tempa = tempa - s.d2 * t2 - s.d3 * t3 - s.d4 * t4;
    tempe = tempe + s.bstar * s.cc5 * (Math.sin(mm) - s.sinmao);
    templ = templ + s.t3cof * t3 + t4 * (s.t4cof + tsince * s.t5cof);
  }
  const nm = s.no;
  let em = s.ecco;
  const inclm = s.inclo;
  if (nm <= 0) return null;
  const am = Math.pow(XKE / nm, X2O3) * tempa * tempa;
  const nmUpd = XKE / Math.pow(am, 1.5);
  em = em - tempe;
  if (em >= 1 || em < -0.001) return null;
  if (em < 1e-6) em = 1e-6;
  mm = mm + s.no * templ;
  let xlm = mm + argpm + nodem;
  nodem = nodem % TWOPI; argpm = argpm % TWOPI; xlm = xlm % TWOPI;
  mm = (xlm - argpm - nodem) % TWOPI;
  // long period periodics
  const sinip = Math.sin(inclm), cosip = Math.cos(inclm);
  const axnl = em * Math.cos(argpm);
  let temp = 1 / (am * (1 - em * em));
  const aynl = em * Math.sin(argpm) + temp * s.aycof;
  const xl = mm + argpm + nodem + temp * s.xlcof * axnl;
  // Kepler
  const u = (xl - nodem) % TWOPI;
  let eo1 = u, tem5 = 9999.9, ktr = 1, sineo1 = 0, coseo1 = 0;
  while (Math.abs(tem5) >= 1e-12 && ktr <= 10) {
    sineo1 = Math.sin(eo1); coseo1 = Math.cos(eo1);
    tem5 = 1 - coseo1 * axnl - sineo1 * aynl;
    tem5 = (u - aynl * coseo1 + axnl * sineo1 - eo1) / tem5;
    if (Math.abs(tem5) >= 0.95) tem5 = tem5 > 0 ? 0.95 : -0.95;
    eo1 += tem5; ktr++;
  }
  // short period preliminary quantities
  const ecose = axnl * coseo1 + aynl * sineo1, esine = axnl * sineo1 - aynl * coseo1;
  const el2 = axnl * axnl + aynl * aynl, pl = am * (1 - el2);
  if (pl < 0) return null;
  const rl = am * (1 - ecose), rdotl = Math.sqrt(am) * esine / rl, rvdotl = Math.sqrt(pl) / rl;
  const betal = Math.sqrt(1 - el2);
  temp = esine / (1 + betal);
  const sinu = am / rl * (sineo1 - aynl - axnl * temp), cosu = am / rl * (coseo1 - axnl + aynl * temp);
  let su = Math.atan2(sinu, cosu);
  const sin2u = (cosu + cosu) * sinu, cos2u = 1 - 2 * sinu * sinu;
  temp = 1 / pl;
  const temp1 = 0.5 * J2 * temp, temp2 = temp1 * temp;
  const cosisq = cosip * cosip;
  const con41 = s.con41, x1mth2 = s.x1mth2, x7thm1 = s.x7thm1;
  const mrt = rl * (1 - 1.5 * temp2 * betal * con41) + 0.5 * temp1 * x1mth2 * cos2u;
  su = su - 0.25 * temp2 * x7thm1 * sin2u;
  const xnode = nodem + 1.5 * temp2 * cosip * sin2u;
  const xinc = inclm + 1.5 * temp2 * cosip * sinip * cos2u;
  const mvt = rdotl - nmUpd * temp1 * x1mth2 * sin2u / XKE;
  const rvdot = rvdotl + nmUpd * temp1 * (x1mth2 * cos2u + 1.5 * con41) / XKE;
  // orientation vectors
  const sinsu = Math.sin(su), cossu = Math.cos(su), snod = Math.sin(xnode), cnod = Math.cos(xnode), sini = Math.sin(xinc), cosi = Math.cos(xinc);
  const xmx = -snod * cosi, xmy = cnod * cosi;
  const ux = xmx * sinsu + cnod * cossu, uy = xmy * sinsu + snod * cossu, uz = sini * sinsu;
  const vx = xmx * cossu - cnod * sinsu, vy = xmy * cossu - snod * sinsu, vz = sini * cossu;
  if (mrt < 1) return null;   // decayed
  const vkmpersec = RE * XKE / 60;
  return {
    r: [mrt * ux * RE, mrt * uy * RE, mrt * uz * RE],
    v: [(mvt * ux + rvdot * vx) * vkmpersec, (mvt * uy + rvdot * vy) * vkmpersec, (mvt * uz + rvdot * vz) * vkmpersec]
  };
}

function propagate(sat, date) { return sgp4(sat, (date.getTime() - sat.epochMs) / 60000); }

// Greenwich mean sidereal time (radians) for a Date (IAU 1982, as SGP4's gstime)
function gmst(date) {
  const jd = date.getTime() / 86400000 + 2440587.5;
  const tut1 = (jd - 2451545.0) / 36525;
  let t = -6.2e-6 * tut1 * tut1 * tut1 + 0.093104 * tut1 * tut1 + (876600 * 3600 + 8640184.812866) * tut1 + 67310.54841;
  t = ((t * DEG / 240) % TWOPI);
  if (t < 0) t += TWOPI;
  return t;
}

// TEME position -> geodetic (WGS-84 ellipsoid for the ground point)
function toGeodetic(r, date) {
  const th = gmst(date);
  const x = r[0] * Math.cos(th) + r[1] * Math.sin(th), y = -r[0] * Math.sin(th) + r[1] * Math.cos(th), z = r[2];
  const a = 6378.137, f = 1 / 298.257223563, e2 = f * (2 - f);
  const lon = Math.atan2(y, x), p = Math.sqrt(x * x + y * y);
  let lat = Math.atan2(z, p * (1 - e2)), h = 0;
  for (let i = 0; i < 5; i++) {
    const N = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
    h = p / Math.cos(lat) - N;
    lat = Math.atan2(z, p * (1 - e2 * N / (N + h)));
  }
  return { lat: lat / DEG, lon: lon / DEG, altKm: h, ecef: [x, y, z] };
}
function observerEcef(obs) {
  const a = 6378.137, f = 1 / 298.257223563, e2 = f * (2 - f);
  const lat = obs.lat * DEG, lon = obs.lon * DEG, h = obs.altKm || 0;
  const N = a / Math.sqrt(1 - e2 * Math.sin(lat) * Math.sin(lat));
  return [(N + h) * Math.cos(lat) * Math.cos(lon), (N + h) * Math.cos(lat) * Math.sin(lon), (N * (1 - e2) + h) * Math.sin(lat)];
}

function lookAngles(sat, date, obs) {
  const pv = propagate(sat, date);
  if (!pv) return null;
  const g = toGeodetic(pv.r, date);
  const o = observerEcef(obs);
  const dx = g.ecef[0] - o[0], dy = g.ecef[1] - o[1], dz = g.ecef[2] - o[2];
  const lat = obs.lat * DEG, lon = obs.lon * DEG;
  // to local south-east-up
  const sx = Math.sin(lat) * Math.cos(lon) * dx + Math.sin(lat) * Math.sin(lon) * dy - Math.cos(lat) * dz;
  const ey = -Math.sin(lon) * dx + Math.cos(lon) * dy;
  const up = Math.cos(lat) * Math.cos(lon) * dx + Math.cos(lat) * Math.sin(lon) * dy + Math.sin(lat) * dz;
  const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const el = Math.asin(up / range) / DEG;
  let az = Math.atan2(ey, -sx) / DEG;
  if (az < 0) az += 360;
  return { az, el, rangeKm: range, lat: g.lat, lon: g.lon, altKm: g.altKm };
}

// Passes above minEl in the next `hours`, searched in 30 s steps then refined.
function passes(sat, obs, from, hours, minEl) {
  const out = [];
  const step = 30000, end = from.getTime() + hours * 3600000;
  let t = from.getTime(), prev = lookAngles(sat, new Date(t), obs), cur = null;
  if (!prev) return out;
  if (prev.el > 0) cur = { aos: t, maxEl: prev.el, maxAt: t, track: [] };
  for (t += step; t <= end; t += step) {
    const la = lookAngles(sat, new Date(t), obs);
    if (!la) break;
    if (!cur && la.el > 0 && prev.el <= 0) cur = { aos: refine(sat, obs, t - step, t), maxEl: la.el, maxAt: t, track: [] };
    if (cur) {
      if (la.el > cur.maxEl) { cur.maxEl = la.el; cur.maxAt = t; }
      if (la.el <= 0 && prev.el > 0) {
        cur.los = refine(sat, obs, t - step, t);
        if (cur.maxEl >= minEl) out.push(cur);
        cur = null;
      }
    }
    prev = la;
  }
  // ground track during each pass (for the map)
  for (const p of out) for (let tt = p.aos; tt <= p.los; tt += 20000) { const la = lookAngles(sat, new Date(tt), obs); if (la) p.track.push([la.lon, la.lat]); }
  return out;
}
function refine(sat, obs, a, b) {
  for (let i = 0; i < 12; i++) {
    const m = (a + b) / 2, la = lookAngles(sat, new Date(m), obs);
    if (!la) break;
    const ea = lookAngles(sat, new Date(a), obs);
    if ((ea.el > 0) === (la.el > 0)) a = m; else b = m;
  }
  return Math.round((a + b) / 2);
}

module.exports = { parseTle, propagate, sgp4, lookAngles, passes, gmst, toGeodetic };
