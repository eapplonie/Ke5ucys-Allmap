// Geostationary geometry: where to point the dish, and a full-disk picture
// put onto the map (Web Mercator).
//
// Picture navigation is the CGMS normalized geostationary projection
// (LRIT/HRIT navigation header: CFAC, LFAC, COFF, LOFF, sub-satellite
// longitude from the projection name "GEOS(-75.2)").
'use strict';
const D = Math.PI / 180;
const RE = 6378.137, F = 1 / 298.257223563, E2 = F * (2 - F), GEO_R = 42164.16;

// dish pointing from (lat, lon, altKm) to a geostationary satellite at satLon
function pointing(lat, lon, altKm, satLon) {
  const sl = Math.sin(lat * D), cl = Math.cos(lat * D), so = Math.sin(lon * D), co = Math.cos(lon * D);
  const N = RE / Math.sqrt(1 - E2 * sl * sl), h = altKm || 0;
  const ox = (N + h) * cl * co, oy = (N + h) * cl * so, oz = (N * (1 - E2) + h) * sl;
  const sx = GEO_R * Math.cos(satLon * D), sy = GEO_R * Math.sin(satLon * D), sz = 0;
  const dx = sx - ox, dy = sy - oy, dz = sz - oz;
  const e = -so * dx + co * dy;
  const n = -sl * co * dx - sl * so * dy + cl * dz;
  const u = cl * co * dx + cl * so * dy + sl * dz;
  const range = Math.sqrt(dx * dx + dy * dy + dz * dz);
  let az = Math.atan2(e, n) / D; if (az < 0) az += 360;
  const el = Math.asin(u / range) / D;
  // LNB / feed skew for a linear feed: the satellite's equator as seen from here
  const skew = Math.atan2(Math.sin((satLon - lon) * D), Math.tan(lat * D)) / D;
  return { az, el, rangeKm: range, skew };
}

// CGMS: (lat, lon) -> fractional column / line, or null if off the disk
const R_EQ = 6378.169, R_POL = 6356.5838, H_SAT = 42164;
function toPixel(nav, lat, lon) {
  const cLat = Math.atan(R_POL * R_POL / (R_EQ * R_EQ) * Math.tan(lat * D));
  const cc = Math.cos(cLat);
  const rl = R_POL / Math.sqrt(1 - (R_EQ * R_EQ - R_POL * R_POL) / (R_EQ * R_EQ) * cc * cc);
  const dl = (lon - nav.subLon) * D;
  const r1 = H_SAT - rl * cc * Math.cos(dl), r2 = -rl * cc * Math.sin(dl), r3 = rl * Math.sin(cLat);
  if (r1 * H_SAT - (r1 * r1 + r2 * r2 + r3 * r3 * R_EQ * R_EQ / (R_POL * R_POL)) < 0) return null;   // far side
  const rn = Math.sqrt(r1 * r1 + r2 * r2 + r3 * r3);
  const x = Math.atan(-r2 / r1) / D, y = Math.asin(-r3 / rn) / D;
  return { c: nav.coff + x * nav.cfac / 65536 * nav.cs, l: nav.loff + y * nav.lfac / 65536 * nav.ls };
}
// navigation header -> usable nav (sub-satellite longitude, directions checked so
// north is up and east is right in the picture as stored), or null
function navFrom(h, width, height) {
  if (!h || !h.nav || !h.nav.cfac || !h.nav.lfac) return null;
  const m = /\(\s*([-+]?\d+(\.\d+)?)\s*\)/.exec(h.nav.projection || '');
  if (!m || !/GEOS/i.test(h.nav.projection)) return null;
  const nav = { subLon: +m[1], cfac: h.nav.cfac, lfac: h.nav.lfac, coff: h.nav.coff, loff: h.nav.loff, cs: 1, ls: 1 };
  const n = toPixel(nav, 30, nav.subLon), e = toPixel(nav, 0, nav.subLon + 30), c0 = toPixel(nav, 0, nav.subLon);
  if (!n || !e || !c0) return null;
  if (n.l > c0.l) nav.ls = -1;
  if (e.c < c0.c) nav.cs = -1;
  const c1 = toPixel(nav, 0, nav.subLon);
  if (Math.abs(c1.c - width / 2) > width / 4 || Math.abs(c1.l - height / 2) > height / 4) return null;   // doesn't fit this picture
  return nav;
}
// full-disk gray picture -> Web Mercator RGBA (transparent off the disk / where black)
function toMercator(gray, width, height, nav, outW) {
  const west = nav.subLon - 78, east = nav.subLon + 78, north = 72, south = -72;
  const my = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * D / 2));
  const yN = my(north), yS = my(south);
  const outH = Math.round(outW * (yN - yS) / ((east - west) * D));
  const out = new Uint8Array(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const lat = (2 * Math.atan(Math.exp(yN - (y + 0.5) / outH * (yN - yS))) - Math.PI / 2) / D;
    for (let x = 0; x < outW; x++) {
      const lon = west + (x + 0.5) / outW * (east - west);
      const p = toPixel(nav, lat, lon);
      if (!p) continue;
      const c = Math.round(p.c), l = Math.round(p.l);
      if (c < 0 || l < 0 || c >= width || l >= height) continue;
      const v = gray[l * width + c];
      if (!v) continue;
      const o = (y * outW + x) * 4;
      out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
    }
  }
  return { width: outW, height: outH, rgba: out, bounds: { west, east, north, south } };
}

module.exports = { pointing, toPixel, navFrom, toMercator };
