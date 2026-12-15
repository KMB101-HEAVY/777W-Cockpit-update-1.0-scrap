// ==UserScript==
// @name         GeoFS Flight Deck Suite (FMC + 777 EICAS/ND + Overhead Panel)
// @namespace    geofs-flight-deck-suite
// @version      1.0.0
// @description  One script (modules can be switched in GFS_CONFIG; works with separate FMC / overhead scripts too): Boeing/Airbus-style FMC (with derate / assumed-temp thrust limit), Boeing 777 ND + EICAS + panel glow, and a realistic overhead panel. The EICAS shows the FMC-selected derate and announces overhead-panel actions.
// @author       Twinkie Aviation / Copilot (overhead panel) + FMC + 777 EICAS/ND authors
// @match        https://*.geo-fs.com/*
// @match        https://geo-fs.com/*
// @match        http://*/geofs.php*
// @match        https://*/geofs.php*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * MODULES (independent; each is wrapped so one failing cannot stop the others)
 *   1. 777 ND + EICAS + panel glow
 *   2. FMC
 *   3. Overhead panel
 *
 * SEPARATE SCRIPTS
 *   Each module can be switched with GFS_CONFIG below:  true = always load, false = never, 'auto' = skip it when a
 *   separately installed copy (e.g. your standalone FMC or overhead panel) is already on the page.
 *   The EICAS works with the built-in modules AND with separate, unmodified copies:
 *     - overhead: it watches for the panel's ECAM-style popups (.oh-popup) and stacks them on the EICAS
 *     - FMC:      it reads the derate / assumed temp / flex state from the FMC screen (THRUST LIM or the TAKEOFF page,
 *                 so open one of them once after a reload)
 *   A script that publishes to window.GFSBus directly always takes priority over this screen reading.
 *
 * INTEGRATION  (window.GFSBus)
 *   GFSBus.thrust()  published by the FMC   -> { derate, assumed, flexOn, limit, f1, f2, flexLimit }
 *   GFSBus.msgs      filled by the overhead -> [{ t, text }]
 */

const GFS_CONFIG = { eicas: true, fmc: 'auto', overhead: 'auto' };
const GFS_WAIT = 1500;   // ms the 'auto' modules wait so a separate script has time to load first
function gfsLaunch(name, mode, start, present) {
  if (mode === false) { console.log('[GeoFS Suite] ' + name + ' disabled in GFS_CONFIG'); return; }
  if (mode === true) { start(); return; }
  setTimeout(function () {
    if (present()) console.log('[GeoFS Suite] separate ' + name + ' found - built-in module skipped, integration stays active');
    else start();
  }, GFS_WAIT);
}

// ==================== MODULE: 777 ND + EICAS ====================
function gfsStartEicas() {
try {
/*
 * Screens: GeoFS draws each glass screen by calling instruments.ND.render(part) /
 * instruments.ECAM.render(part) and the part owns a canvas (part.canvasAPI). This
 * script wraps those renderers; on the 777 it paints Boeing pages instead.
 * Glow:    Cesium CustomShader on the cockpit model (bright legends self-illuminate).
 *
 * DATA SOURCES
 *  - Navaids: found at runtime by scanning geofs.nav / geofs.navaids for a big
 *    collection of {lat, lon, type, id} entries (console shows where it was found).
 *  - Runways: geofs.runways.nearRunways.   Airports: geofs.mainAirportList.
 *  - Route:   geofs.flightPlan.waypointArray.
 *  - Fuel:    read from the "GeoFS Fuel & Range" script (localStorage gfl_fuel2 / gfl_target).
 *             That script saves every ~5 s, so the quantity updates in 5 s steps.
 *  - SIMULATED (GeoFS has no model): EGT, N2, fuel flow, oil, vibration, duct pressure,
 *    cabin altitude / rate / delta-P, tank split (center tank first, mains stay full).
 */
(function () {
  'use strict';

  const COL = { green: '#00ff3c', white: '#ffffff', magenta: '#ff40ff', cyan: '#33e6ff',
                amber: '#ffb000', orange: '#ff8c1a', red: '#ff2a2a', bg: '#000608', grey: '#9aa3ad' };
  const D2R = Math.PI / 180;
  const num = (x, d = 0) => (typeof x === 'number' && isFinite(x) ? x : d);
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const log = (...a) => console.log('[B777]', ...a);

  const RANGES = [10, 20, 40, 80, 160, 320, 640];
  const S = { range: 40, auto: false, legends: true, sens: 0.03, glow: true, halo: true, cut: 0.55, zr: 0.3, zd: 0.9, zshow: false, zmsg: '', dim: 0.45, dimNight: true, dimNow: 0, glowColor: 'lime', glowI: 1.5, glowN: 0, haloOn: false, fontName: '', force: false, ndMode: 'hdg', showArpt: true, showSta: true, showWpt: true,
              hooksND: 0, hooksEI: 0, paintedND: 0, paintedEI: 0, navCount: 0, navPath: '' };
  const orig = { nd: null, ec: null };
  (function () {
    let sv = {}; try { sv = JSON.parse(localStorage.getItem('b777-look') || '{}') || {}; } catch (e) { sv = {}; }
    S.lineMul = isFinite(sv.lineMul) ? sv.lineMul : 1.5;   // multiplies every line width on ND/EICAS
    S.tw = isFinite(sv.tw) ? sv.tw : 0.9;                  // extra stroke on all text (px)
    S.fuelUnit = sv.fuelUnit === 'lb' ? 'lb' : 'kg';
    S.boosted = false;
    try { S.thick = parseFloat(localStorage.getItem('b777-thick')); } catch (e) { S.thick = NaN; }
    if (!isFinite(S.thick)) S.thick = 1.0;
  })();
  function saveLook() { try { localStorage.setItem('b777-look', JSON.stringify({ lineMul: S.lineMul, tw: S.tw, fuelUnit: S.fuelUnit })); } catch (e) { /* ignore */ } }
  // multiplies every ctx.lineWidth assignment, so all existing lines get thicker without touching each draw call
  function boostLines(ctx) {
    if (ctx.__b7boost) return;
    try {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx), 'lineWidth');
      Object.defineProperty(ctx, 'lineWidth', { get() { return d.get.call(this); }, set(v) { d.set.call(this, v * S.lineMul); }, configurable: true });
      ctx.__b7boost = true; S.boosted = true;
    } catch (e) { S.boosted = false; }
  }

  function is777() {
    if (S.force) return true;
    try { const r = geofs.aircraft.instance.aircraftRecord || {}; return /777/.test(JSON.stringify([r.name, r.id, r.fullPath, r.fullName])); }
    catch (e) { return false; }
  }
  const V = () => (window.geofs && geofs.animation && geofs.animation.values) || {};

  /* ---------------------------------------------------------------- font */
  // Target: Futura Condensed Medium (installed with macOS; a licensed font on Windows/Linux).
  // If one of the real condensed Futura fonts is installed it is used as is. Otherwise the script
  // falls back to Jost (free, Futura-style, loaded from Google Fonts) squeezed to look condensed.
  const REAL_FONTS = ['Futura Condensed Medium', 'Futura-CondensedMedium', 'Futura Medium Condensed', 'Futura PT Cond Medium', 'Futura PT Condensed', 'Futura Condensed'];
  const JOST = '"Jost","Century Gothic","Avenir Next","Trebuchet MS",sans-serif';
  let FONT = JOST, CONDENSE = 0.82, REALFONT = false;
  let customFont = ''; try { customFont = localStorage.getItem('b777-font') || ''; } catch (e) { /* ignore */ }
  function fontInstalled(name) {
    try {
      const c = document.createElement('canvas').getContext('2d'), t = 'mmmmmmmmmmlli1WQ@0123';
      const w = f => { c.font = f; return c.measureText(t).width; };
      return w('40px monospace') !== w('40px "' + name + '", monospace') || w('40px serif') !== w('40px "' + name + '", serif');
    } catch (e) { return false; }
  }
  function pickFont() {
    const hit = (customFont ? [customFont] : []).concat(REAL_FONTS).find(fontInstalled);
    if (hit) { FONT = '"' + hit + '",sans-serif'; CONDENSE = 1; REALFONT = true; S.fontName = hit; }
    else { FONT = JOST; CONDENSE = 0.82; REALFONT = false; S.fontName = 'Jost (fallback - Futura Condensed Medium not installed)'; }
  }
  function loadFont() {
    try {
      if (document.getElementById('b777-font') || !document.head) return;
      const l = document.createElement('link');
      l.id = 'b777-font'; l.rel = 'stylesheet';
      l.href = 'https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap';
      document.head.appendChild(l);
      if (document.fonts && document.fonts.load) { document.fonts.load('500 20px Jost'); document.fonts.load('600 20px Jost'); }
    } catch (e) { /* ignore */ }
  }
  function T(g, s, x, y, size, color, align, weight) {
    g.save();
    g.font = (REALFONT ? 400 : (weight || 500)) + ' ' + size + 'px ' + FONT;       // Futura Condensed *Medium* has one weight
    g.fillStyle = color || COL.white; g.textAlign = align || 'left'; g.textBaseline = 'alphabetic';
    g.translate(x, y); g.scale(CONDENSE, 1);
    g.fillText(String(s), 0, 0);
    if (S.tw > 0) {                                   // faux-bold: stroke the text in its own colour
      g.strokeStyle = g.fillStyle; g.lineJoin = 'round';
      g.lineWidth = S.tw / (S.boosted ? S.lineMul : 1);
      g.strokeText(String(s), 0, 0);
    }
    g.restore();
  }

  /* ----------------------------------------------------------- geo maths */
  function distNm(a1, o1, a2, o2) {
    const dLat = (a2 - a1) * D2R, dLon = (o2 - o1) * D2R;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a1 * D2R) * Math.cos(a2 * D2R) * Math.sin(dLon / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.sqrt(h));
  }
  function brg(a1, o1, a2, o2) {
    const dLon = (o2 - o1) * D2R, y = Math.sin(dLon) * Math.cos(a2 * D2R);
    const x = Math.cos(a1 * D2R) * Math.sin(a2 * D2R) - Math.sin(a1 * D2R) * Math.cos(a2 * D2R) * Math.cos(dLon);
    return (Math.atan2(y, x) / D2R + 360) % 360;
  }
  const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

  /* ---------------------------------------------------- navaid discovery */
  function ll(e) {
    if (!e || typeof e !== 'object') return null;
    let la = e.lat !== undefined ? e.lat : e.latitude, lo = e.lon !== undefined ? e.lon : (e.lng !== undefined ? e.lng : e.longitude);
    if (la === undefined) {
      const a = e.location || e.position || e.coordinates || e.coords || e.latlon;
      if (Array.isArray(a)) { la = a[0]; lo = a[1]; } else if (a && typeof a === 'object') { la = a.lat !== undefined ? a.lat : a.latitude; lo = a.lon !== undefined ? a.lon : (a.lng !== undefined ? a.lng : a.longitude); }
    }
    la = +la; lo = +lo;
    return isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && (la !== 0 || lo !== 0) ? [la, lo] : null;
  }
  function navNorm(e, key, p) {
    p = p || ll(e); if (!p) return null;
    const type = String(e.type || e.kind || e.navaidType || e.t || '').toUpperCase().replace(/[\s_]+/g, '-');
    const id = String(e.ident || e.icao || e.id || e.code || e.name || key || '').slice(0, 5).toUpperCase();
    return { lat: p[0], lon: p[1], type, id, name: String(e.name || ''), freq: e.freq || e.frequency };
  }
  const navSrcs = []; let navScanAt = 0;
  function isNavCollection(o, keys) {
    let ok = 0, tested = 0;
    for (let i = 0; i < keys.length && tested < 8; i++) {
      tested++; let e; try { e = o[keys[i]]; } catch (x) { continue; }
      const n = e && typeof e === 'object' && !Array.isArray(e) ? navNorm(e, keys[i]) : null;
      if (n && (n.type || n.id)) ok++;
    }
    return ok >= 5;
  }
  function scanNav() {
    const g = window.geofs; if (!g) return;
    navSrcs.length = 0; S.navPath = ''; S.navCount = 0;
    const direct = g.nav && g.nav.navaids;                     // same list the FMC script reads
    if (direct && typeof direct === 'object') {
      const n = Object.keys(direct).length;
      if (n) { navSrcs.push(direct); S.navCount = n; S.navPath = 'geofs.nav.navaids'; log('navaid source: geofs.nav.navaids (' + n + ' entries)'); return; }
    }
    const seen = new Set(), q = [], KEYRE = /nav|vor|ndb|dme|beacon|radio|ils|fix|station/i;
    const push = (o, p, d) => { try { if (o && typeof o === 'object' && !seen.has(o) && !(typeof Node !== 'undefined' && o instanceof Node)) { seen.add(o); q.push([o, p, d]); } } catch (e) { /* ignore */ } };
    push(g.nav, 'geofs.nav', 0); push(g.navaids, 'geofs.navaids', 0);
    Object.keys(g).forEach(k => { if (KEYRE.test(k)) push(g[k], 'geofs.' + k, 0); });
    while (q.length && navSrcs.length < 40) {
      const [o, p, d] = q.shift(); let keys;
      try { keys = Object.keys(o); } catch (e) { continue; }
      if (keys.length >= 15 && isNavCollection(o, keys)) { navSrcs.push(o); S.navCount += keys.length; S.navPath += (S.navPath ? ' + ' : '') + p; continue; }
      if (d < 3) for (const k of keys.slice(0, 300)) { let v; try { v = o[k]; } catch (e) { continue; } if (v && typeof v === 'object') push(v, p + '.' + k, d + 1); }
    }
    if (navSrcs.length) log('navaid source:', S.navPath, '(' + S.navCount + ' entries)');
  }

  /* ----------------------------------------------------- shared nav state */
  const NS = { lat: 0, lon: 0, hdg: 0, trk: 0, turn: 0, gs: 0, tas: 0, t: 0, prev: null, near: [], nearAt: 0, nearKey: '', rw: [], rwAt: 0,
               aps: [], apsAt: 0, leg: 0, planSig: '', wps: [], tuned: [null, null], cab: { alt: 0, t: 0, rate: 0, ldg: 0 } };
  NS.apHdg = () => { const ap = (window.geofs && geofs.autopilot && geofs.autopilot.values) || {}; return num(ap.heading, NS.hdg); };

  function refreshNear() {
    const now = performance.now();
    const key = Math.round(NS.lat * 20) + ',' + Math.round(NS.lon * 20) + ',' + S.range;
    if (now - NS.nearAt < 3000 && key === NS.nearKey) return;
    NS.nearAt = now; NS.nearKey = key;
    if (!navSrcs.length) { if (now - navScanAt > 5000) { navScanAt = now; scanNav(); } NS.near = []; return; }
    const rng = Math.max(S.range * 1.25, 60), dLat = rng / 60, dLon = dLat / Math.max(0.2, Math.cos(NS.lat * D2R)), out = [];
    navSrcs.forEach(c => { for (const k in c) {
      let e; try { e = c[k]; } catch (x) { continue; }
      const p = ll(e); if (!p || Math.abs(p[0] - NS.lat) > dLat || Math.abs(p[1] - NS.lon) > dLon) continue;
      const n = navNorm(e, k, p); n.d = distNm(NS.lat, NS.lon, n.lat, n.lon); out.push(n);
    } });
    out.sort((a, b) => a.d - b.d); NS.near = out.slice(0, 160);
  }
  function refreshRunways() {
    const now = performance.now(); if (now - NS.rwAt < 1000) return; NS.rwAt = now; NS.rw = [];
    const nr = geofs.runways && geofs.runways.nearRunways; if (!nr) return;
    Object.values(nr).forEach(rw => {
      const loc = rw && rw.location; if (!loc || !isFinite(loc[0]) || !isFinite(loc[1])) return;
      let end;
      if (rw.lengthInLla && isFinite(rw.lengthInLla[0])) end = [loc[0] + rw.lengthInLla[0], loc[1] + rw.lengthInLla[1]];
      else { const L = num(rw.length, 3000) / 1852 / 60, hd = num(rw.heading) * D2R; end = [loc[0] + L * Math.cos(hd), loc[1] + L * Math.sin(hd) / Math.cos(loc[0] * D2R)]; }
      NS.rw.push({ a: [loc[0], loc[1]], b: end, id: String(rw.name || rw.id || rw.ident || '') });
    });
  }
  function refreshAirports() {
    const now = performance.now(); if (now - NS.apsAt < 2500) return; NS.apsAt = now; NS.aps = [];
    const list = geofs.mainAirportList; if (!list) return;
    const rng = Math.min(S.range * 1.2, 200), dLat = rng / 60, dLon = dLat / Math.max(0.2, Math.cos(NS.lat * D2R)), out = [];
    for (const k in list) { const e = list[k]; if (!e || !isFinite(e[0]) || Math.abs(e[0] - NS.lat) > dLat || Math.abs(e[1] - NS.lon) > dLon) continue; out.push({ id: k.toUpperCase(), lat: e[0], lon: e[1], d: distNm(NS.lat, NS.lon, e[0], e[1]) }); }
    out.sort((a, b) => a.d - b.d); NS.aps = out.slice(0, 30);
  }
  function tunedNavaid(i) {
    try {
      const N = geofs.nav, U = N && (N.units || N.radios); const u = U && ((U.length >= 3 || !U[0]) ? U[i] : U[i - 1]);
      const nv = u && (u.navaid || u.station || u.selectedNavaid || u.currentNavaid || u.target || u);
      const n = nv && navNorm(nv, '', ll(nv)); if (n) return n;
    } catch (e) { /* ignore */ }
    return null;
  }

  function updateNS() {
    const now = performance.now(); if (now - NS.t < 40) return;
    NS.t = now;
    const inst = geofs.aircraft.instance, lla = inst.llaLocation || [0, 0, 0], v = V();
    NS.lat = lla[0]; NS.lon = lla[1]; NS.hdg = num(v.heading360, num(v.heading));
    if (NS.prev && now - NS.prev.t > 200) {
      const d = distNm(NS.prev.lat, NS.prev.lon, NS.lat, NS.lon), s = (now - NS.prev.t) / 1000, gsI = d / s * 3600;
      if (gsI < 2500) {
        NS.gs = NS.gs ? NS.gs * 0.7 + gsI * 0.3 : gsI;
        if (gsI > 15) {
          const nt = brg(NS.prev.lat, NS.prev.lon, NS.lat, NS.lon), nTrk = (NS.trk + angDiff(nt, NS.trk) * 0.4 + 360) % 360;
          NS.turn = NS.turn * 0.8 + (angDiff(nTrk, NS.trk) / s) * 0.2; NS.trk = nTrk;
        }
      }
      NS.prev = { lat: NS.lat, lon: NS.lon, t: now };
    } else if (!NS.prev) { NS.prev = { lat: NS.lat, lon: NS.lon, t: now }; NS.trk = NS.hdg; }
    if (NS.gs < 15) { NS.trk = NS.hdg; NS.turn = 0; }
    NS.tas = num(v.ktas, num(v.kias) * 1.12);

    // cabin (simulated)
    const alt = num(v.altitude), cab = Math.min(8000, Math.max(0, alt * 0.19));
    if (NS.cab.t) { const s = (now - NS.cab.t) / 1000; if (s > 0.5) { NS.cab.rate = NS.cab.rate * 0.8 + ((cab - NS.cab.alt) / s * 60) * 0.2; NS.cab.alt = cab; NS.cab.t = now; } }
    else { NS.cab.alt = cab; NS.cab.t = now; }
    if (inst.groundContact) NS.cab.ldg = Math.round(alt / 10) * 10;

    refreshNear(); refreshRunways(); if (S.showArpt) refreshAirports();

    // flight plan
    const wps = ((geofs.flightPlan && geofs.flightPlan.waypointArray) || []).filter(w => w && isFinite(w.lat) && isFinite(w.lon));
    NS.wps = wps;
    const sig = wps.length + ':' + (wps[0] ? wps[0].lat : '');
    if (sig !== NS.planSig) { NS.planSig = sig; NS.leg = 0; let best = 1e9; wps.forEach((w, i) => { const d = distNm(NS.lat, NS.lon, w.lat, w.lon); if (d < best) { best = d; NS.leg = i; } }); }
    while (NS.leg < wps.length - 1 && distNm(NS.lat, NS.lon, wps[NS.leg].lat, wps[NS.leg].lon) < 1.5) NS.leg++;

    if (S.auto) {                                   // AUTO range: fit the remaining route
      let m = 0; for (let i = NS.leg; i < wps.length; i++) m = Math.max(m, distNm(NS.lat, NS.lon, wps[i].lat, wps[i].lon));
      const r = wps.length ? (RANGES.find(x => x >= Math.max(10, m * 1.1)) || 640) : 40;
      if (r !== S.range) { S.range = r; NS.nearAt = 0; }
    }
    // tuned VOR L/R (falls back to the two nearest VORs)
    const vors = NS.near.filter(n => /VOR|TACAN/.test(n.type));
    NS.tuned = [tunedNavaid(1) || vors[0] || null, tunedNavaid(2) || vors[1] || null];
  }

  /* -------------------------------------------------------- ND symbols */
  function hexagon(g, x, y, s) { g.beginPath(); for (let i = 0; i < 6; i++) { const a = i * Math.PI / 3; g[i ? 'lineTo' : 'moveTo'](x + Math.cos(a) * s, y + Math.sin(a) * s); } g.closePath(); g.stroke(); }
  function navSymbol(g, n, x, y) {
    g.strokeStyle = COL.cyan; g.fillStyle = COL.cyan; g.lineWidth = 2;
    const t = n.type;
    if (/NDB/.test(t)) { g.setLineDash([2, 3]); g.beginPath(); g.arc(x, y, 6, 0, 7); g.stroke(); g.setLineDash([]); g.beginPath(); g.arc(x, y, 1.6, 0, 7); g.fill(); }
    else if (/VORTAC|TACAN/.test(t)) { hexagon(g, x, y, 7); g.beginPath(); for (let i = 0; i < 3; i++) { const a = i * 2 * Math.PI / 3 - Math.PI / 2; g.moveTo(x + Math.cos(a) * 7, y + Math.sin(a) * 7); g.lineTo(x + Math.cos(a) * 12, y + Math.sin(a) * 12); } g.stroke(); }
    else if (/VOR-DME|VORDME|DME-VOR/.test(t)) { hexagon(g, x, y, 6); g.strokeRect(x - 8, y - 8, 16, 16); }
    else if (/VOR/.test(t)) { hexagon(g, x, y, 7); g.beginPath(); g.arc(x, y, 1.6, 0, 7); g.fill(); }
    else if (/DME/.test(t)) { g.strokeRect(x - 5, y - 5, 10, 10); }
    else { g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x + 5, y); g.lineTo(x, y + 6); g.lineTo(x - 5, y); g.closePath(); g.stroke(); }
  }
  // Boeing-style selected-heading bug: two prongs joined by a bar, magenta
  function headingBug(g, r) {
    g.save(); g.strokeStyle = COL.magenta; g.lineWidth = 3; g.lineJoin = 'miter';
    g.beginPath(); g.moveTo(-15, -r - 2); g.lineTo(-15, -r - 17); g.lineTo(-6, -r - 17); g.lineTo(-6, -r - 9); g.lineTo(6, -r - 9); g.lineTo(6, -r - 17); g.lineTo(15, -r - 17); g.lineTo(15, -r - 2); g.stroke();
    g.restore();
  }
  function vorPointer(g, cx, cy, rel, len, dbl) {
    g.save(); g.translate(cx, cy); g.rotate(rel * D2R); g.strokeStyle = COL.green; g.lineWidth = 3;
    (dbl ? [-3, 3] : [0]).forEach(o => {
      g.beginPath(); g.moveTo(o, -len * 0.3); g.lineTo(o, -len); g.stroke();
      g.beginPath(); g.moveTo(o, len * 0.32); g.lineTo(o, len * 0.6); g.stroke();
    });
    g.beginPath(); g.moveTo(0, -len - 14); g.lineTo(-8, -len + 2); g.lineTo(8, -len + 2); g.closePath(); g.stroke();
    g.restore();
  }

  /* ------------------------------------------------------------------ ND */
  function drawND(g) {
    const W = 512; updateNS();
    const cx = 256, cy = 452, r = 352, range = S.range, ppn = r / range;
    const ref = S.ndMode === 'trk' ? NS.trk : NS.hdg, h = ref * D2R;
    const P = (lat, lon) => {
      const dN = (lat - NS.lat) * 60, dE = (lon - NS.lon) * 60 * Math.cos(NS.lat * D2R);
      return [cx + (dE * Math.cos(h) - dN * Math.sin(h)) * ppn, cy - (dE * Math.sin(h) + dN * Math.cos(h)) * ppn];
    };

    // range ring
    g.strokeStyle = COL.grey; g.lineWidth = 2; g.setLineDash([7, 9]);
    g.beginPath(); g.arc(cx, cy, r * 0.5, Math.PI * 1.08, Math.PI * 1.92); g.stroke(); g.setLineDash([]);
    T(g, String(range / 2), cx - 6, cy - r * 0.5 - 6, 20, COL.white, 'right');

    // map layer (clipped to the arc)
    g.save(); g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.clip();
    g.strokeStyle = COL.white; g.lineWidth = 3;
    NS.rw.forEach(rw => {
      let a = P(rw.a[0], rw.a[1]), b = P(rw.b[0], rw.b[1]);
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (L < 8) { const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, ux = L ? (b[0] - a[0]) / L : 0, uy = L ? (b[1] - a[1]) / L : -1; a = [mx - ux * 4, my - uy * 4]; b = [mx + ux * 4, my + uy * 4]; }
      g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
      if (range <= 40 && rw.id) T(g, rw.id, a[0] + 6, a[1] - 4, 13, COL.white);
    });
    if (S.showArpt) {
      g.lineWidth = 2;
      NS.aps.forEach((a, i) => {
        if (a.d > range * 1.05) return; const p = P(a.lat, a.lon);
        g.strokeStyle = COL.cyan; g.beginPath(); g.arc(p[0], p[1], 7, 0, 7); g.stroke();
        if (i < 14) T(g, a.id, p[0] + 10, p[1] + 5, 14, COL.cyan);
      });
    }
    if (S.showSta) {
      NS.near.forEach((n, i) => {
        if (n.d > range * 1.05 || /AIRPORT|RNW|FIX|WPT/.test(n.type)) return;
        const p = P(n.lat, n.lon); navSymbol(g, n, p[0], p[1]);
        if (i < 40 && n.id) T(g, n.id, p[0] + 10, p[1] + 5, 14, COL.cyan);
      });
    }
    const wps = NS.wps;
    if (wps.length) {
      g.strokeStyle = COL.magenta; g.lineWidth = 3; g.beginPath(); g.moveTo(cx, cy);
      for (let i = NS.leg; i < wps.length; i++) { const p = P(wps[i].lat, wps[i].lon); g.lineTo(p[0], p[1]); }
      g.stroke();
      if (S.showWpt) for (let i = NS.leg; i < wps.length; i++) {
        const w = wps[i], p = P(w.lat, w.lon);
        g.strokeStyle = i === NS.leg ? COL.magenta : COL.white; g.fillStyle = g.strokeStyle; g.lineWidth = 2;
        g.beginPath(); g.moveTo(p[0], p[1] - 9); g.lineTo(p[0] + 5, p[1]); g.lineTo(p[0], p[1] + 9); g.lineTo(p[0] - 5, p[1]); g.closePath(); if (i === NS.leg) g.fill(); else g.stroke();
        const nm = String(w.ident || w.id || w.name || ''); if (nm && nm !== 'FIX') T(g, nm, p[0] + 10, p[1] - 6, 15, i === NS.leg ? COL.magenta : COL.white, 'left', 600);
      }
    }
    g.restore();

    // track line + trend vector (the aircraft path)
    const trkRel = angDiff(NS.trk, ref);
    g.save(); g.translate(cx, cy); g.rotate(trkRel * D2R);
    g.strokeStyle = COL.white; g.lineWidth = 2; g.beginPath(); g.moveTo(0, -24); g.lineTo(0, -r); g.stroke();
    for (let k = 1; k <= 3; k++) { const y = -r * k / 4; g.beginPath(); g.moveTo(-6, y); g.lineTo(6, y); g.stroke(); }
    g.restore();
    if (Math.abs(NS.turn) > 0.15 && NS.gs > 60) {
      g.save(); g.strokeStyle = COL.green; g.lineWidth = 3; g.setLineDash([9, 7]); g.beginPath(); g.moveTo(cx, cy);
      let x = 0, y = 0; const sp = NS.gs / 3600;
      for (let t = 2; t <= 90; t += 2) { const th = (trkRel + NS.turn * t) * D2R; x += Math.sin(th) * sp * 2; y += Math.cos(th) * sp * 2; g.lineTo(cx + x * ppn, cy - y * ppn); if (Math.hypot(x, y) * ppn > r) break; }
      g.stroke(); g.restore();
    }

    // VOR / DME needles
    [0, 1].forEach(i => {
      const n = NS.tuned[i]; if (!n) return;
      if (distNm(NS.lat, NS.lon, n.lat, n.lon) > 130) return;
      vorPointer(g, cx, cy, angDiff(brg(NS.lat, NS.lon, n.lat, n.lon), ref), r * 0.42, i === 1);
    });

    // compass arc
    g.save(); g.translate(cx, cy); g.strokeStyle = COL.white; g.lineWidth = 2;
    g.beginPath(); g.arc(0, 0, r, -Math.PI * 0.5 - 1.45, -Math.PI * 0.5 + 1.45); g.stroke();
    for (let a = 0; a < 360; a += 5) {
      const rel = angDiff(a, ref); if (Math.abs(rel) > 83) continue;
      const rad = (rel - 90) * D2R, len = a % 10 === 0 ? 16 : 8;
      g.beginPath(); g.moveTo(Math.cos(rad) * r, Math.sin(rad) * r); g.lineTo(Math.cos(rad) * (r - len), Math.sin(rad) * (r - len)); g.stroke();
      if (a % 30 === 0) { g.save(); g.translate(Math.cos(rad) * (r - 36), Math.sin(rad) * (r - 36)); g.rotate(rel * D2R); T(g, String(a / 10), 0, 9, 25, COL.white, 'center'); g.restore(); }
    }
    const brel = angDiff(NS.apHdg(), ref);
    if (Math.abs(brel) < 83) { g.save(); g.rotate(brel * D2R); headingBug(g, r); g.restore(); }
    if (S.ndMode === 'hdg' && Math.abs(trkRel) < 83 && NS.gs > 30) {
      g.save(); g.rotate(trkRel * D2R); g.strokeStyle = COL.green; g.lineWidth = 3;
      g.beginPath(); g.moveTo(0, -r); g.lineTo(-7, -r - 11); g.lineTo(7, -r - 11); g.closePath(); g.stroke(); g.restore();
    }
    g.restore();

    // own aircraft
    g.strokeStyle = COL.white; g.lineWidth = 3; g.beginPath();
    g.moveTo(cx, cy - 26); g.lineTo(cx - 17, cy + 14); g.lineTo(cx + 17, cy + 14); g.closePath(); g.stroke();
    g.beginPath(); g.moveTo(cx, cy + 14); g.lineTo(cx, cy + 30); g.stroke();

    // header: HDG/TRK box, GS/TAS
    g.fillStyle = COL.bg; g.strokeStyle = COL.white; g.lineWidth = 2; g.fillRect(cx - 38, 8, 76, 40); g.strokeRect(cx - 38, 8, 76, 40);
    T(g, String(Math.round(ref) % 360).padStart(3, '0'), cx, 41, 34, COL.white, 'center', 600);
    T(g, S.ndMode === 'trk' ? 'TRK' : 'HDG', cx - 46, 40, 28, COL.green, 'right', 600); T(g, 'MAG', cx + 46, 40, 28, COL.green, 'left', 600);
    g.fillStyle = COL.white; g.beginPath(); g.moveTo(cx - 9, 52); g.lineTo(cx + 9, 52); g.lineTo(cx, 64); g.closePath(); g.fill();
    T(g, 'GS', 8, 28, 20, COL.white); T(g, String(Math.round(NS.gs)), 44, 28, 28, COL.white, 'left', 600);
    T(g, 'TAS', 8, 56, 17, COL.white); T(g, String(Math.round(NS.tas)), 44, 56, 24, COL.white, 'left', 600);
    if (wps[NS.leg]) {
      const w = wps[NS.leg], d = distNm(NS.lat, NS.lon, w.lat, w.lon), eta = new Date(Date.now() + (NS.gs > 30 ? d / NS.gs * 3600e3 : 0));
      const hhmm = String(eta.getUTCHours()).padStart(2, '0') + String(eta.getUTCMinutes()).padStart(2, '0');
      T(g, String(w.ident || w.id || w.name || 'WPT'), W - 8, 26, 24, COL.magenta, 'right', 600);
      T(g, hhmm + '.' + Math.floor(eta.getUTCSeconds() / 6) + 'z', W - 8, 52, 24, COL.white, 'right');
      T(g, d.toFixed(1) + 'NM', W - 8, 78, 24, COL.white, 'right');
    }
    let ly = 330; [['ARPT', S.showArpt], ['WPT', S.showWpt], ['STA', S.showSta]].forEach(([s, on]) => { if (on) { T(g, s, 8, ly, 17, COL.cyan); ly += 20; } });
    [[0, 8, 'left', 'VOR L'], [1, W - 8, 'right', 'VOR R']].forEach(([i, x, al, lab]) => {
      const n = NS.tuned[i], d = n ? distNm(NS.lat, NS.lon, n.lat, n.lon) : 999, hasDme = n && /DME|VORTAC|TACAN/.test(n.type);
      T(g, lab, x, 466, 22, COL.green, al, 600);
      T(g, n && d <= 130 ? n.id : '---', x, 488, 22, COL.green, al, 600);
      T(g, 'DME ' + (n && hasDme && d <= 130 ? d.toFixed(1) : '---'), x, 510, 22, COL.green, al, 600);
    });
  }

  /* --------------------------------------------------------------- fuel */
  let fuelAt = 0, fuelCache = null;
  function fuelData() {
    const now = performance.now(); if (now - fuelAt < 1000) return fuelCache; fuelAt = now;
    try {
      const f = JSON.parse(localStorage.getItem('gfl_fuel2') || 'null'), tg = JSON.parse(localStorage.getItem('gfl_target') || 'null');
      fuelCache = f && isFinite(f.left) && f.cap > 0 ? { left: f.left, cap: f.cap, cruise: num(f.cruise, 16000), speed: num(f.speed, 490), target: tg } : null;
    } catch (e) { fuelCache = null; }
    return fuelCache;
  }
  const kg1000 = lb => (S.fuelUnit === 'lb' ? lb / 1000 : lb * 0.45359237 / 1000).toFixed(1);   // the Fuel & Range mod stores pounds

  /* ------------------------------------------------------------- shared bus (FMC + overhead panel) */
  // window.GFSBus.thrust()   -> set by the FMC script: { derate, assumed, flexOn, limit, f1, f2, flexLimit }   (else the FMC screen is read)
  // window.GFSBus.msgs       -> filled by the overhead panel script: [{ t, text }]   (else its .oh-popup popups are watched)
  // --- separate (unmodified) FMC: read what its screen shows. THRUST LIM page: green row = selected derate, THR LIMIT %, FLEX state,
  //     assumed temp. TAKEOFF page: the THRUST row. The last values seen are kept when the page changes.
  const FS = { derate: 0, assumed: null, limitPct: null, flexOn: false, seen: false };
  function scrapeFmc() {
    try {
      if (window.GFSBus && typeof window.GFSBus.thrust === 'function') return;      // a script publishing to the bus wins
      const txt = (r, i) => { const c = r && r.children[i]; return c ? c.textContent.trim() : ''; };
      document.querySelectorAll('#geofs-fmc-container .fmcs, .fmc-ov .fmcs').forEach(scr => {
        const ttl = scr.querySelector('.ttl'), dts = scr.querySelectorAll('.dt');
        if (ttl && ttl.textContent.trim().indexOf('THRUST LIM') === 0 && dts.length >= 5) {
          for (let i = 0; i < 3; i++) { const c = dts[1 + i].children[0]; if (c && c.classList.contains('g')) FS.derate = i; }
          const a = parseInt(txt(dts[0], 2), 10); FS.assumed = isNaN(a) ? null : a;
          const pct = parseFloat(txt(dts[4], 0)); if (isFinite(pct)) FS.limitPct = pct;
          FS.flexOn = /FLEX ACTIVE/.test(txt(dts[4], 2)); FS.seen = true;
        } else {
          scr.querySelectorAll('.lb').forEach((lb, i) => {
            if (txt(lb, 0) !== 'THRUST') return;
            const k = ['TO', 'TO-1', 'TO-2'].indexOf(txt(dts[i], 0));
            if (k >= 0) { FS.derate = k; FS.seen = true; }
          });
        }
      });
    } catch (e) {}
  }
  setInterval(scrapeFmc, 500);

  function thrustSel(ground) {
    try {
      const b = window.GFSBus;
      let t = b && typeof b.thrust === 'function' ? b.thrust() : null;
      if (!t && FS.seen) {
        const f1 = Math.sqrt(24 / 26), f2 = Math.sqrt(22 / 26), flexOn = FS.flexOn && !!ground;   // flex ends itself in the climb
        t = { derate: FS.derate, assumed: FS.assumed, flexOn, f1, f2,
              limit: flexOn && FS.limitPct ? FS.limitPct / 100 : [1, f1, f2][FS.derate] || 1,
              flexLimit: FS.assumed !== null && FS.limitPct ? FS.limitPct / 100 : null };
      }
      if (!t) return null;
      return { derate: t.derate | 0, assumed: isFinite(t.assumed) && t.assumed !== null ? t.assumed : null, flexOn: !!t.flexOn, limit: clamp(num(t.limit, 1), 0.5, 1),
               f1: clamp(num(t.f1, Math.sqrt(24 / 26)), 0.5, 1), f2: clamp(num(t.f2, Math.sqrt(22 / 26)), 0.5, 1),
               flexLimit: t.flexLimit == null ? null : clamp(num(t.flexLimit, 1), 0.5, 1) };
    } catch (e) { return null; }
  }

  // --- separate (unmodified) overhead panel: pick up its ECAM-style popups and stack them on the EICAS
  function busAnnounce(text) {
    const bus = (window.GFSBus = window.GFSBus || {}), m = (bus.msgs = bus.msgs || []);
    const t = String(text).replace(/\s*→\s*/g, ' ').replace('…', '...').trim(), last = m[m.length - 1];
    if (!t || (last && last.text === t && Date.now() - last.t < 1500)) return;     // the built-in panel already announced it
    m.push({ t: Date.now(), text: t }); if (m.length > 20) m.shift();
  }
  try {
    new MutationObserver(muts => muts.forEach(mu => mu.addedNodes.forEach(n => {
      if (n.nodeType === 1 && n.classList && n.classList.contains('oh-popup')) busAnnounce(n.textContent);
    }))).observe(document.body, { childList: true });
  } catch (e) {}

  function recentAnnounces() {           // overhead actions from the last 8 s, oldest first, repeats collapsed to the newest
    try {
      const m = (window.GFSBus && window.GFSBus.msgs) || [], now = Date.now(), seen = {}, out = [];
      for (let i = m.length - 1; i >= 0; i--) {
        const a = m[i], txt = String(a.text).slice(0, 26);
        if (now - a.t < 8000 && !seen[txt]) { seen[txt] = 1; out.unshift(txt); }
      }
      return out;
    } catch (e) { return []; }
  }

  /* ------------------------------------------------------------- engines */
  function engines() {
    const inst = geofs.aircraft.instance, v = V();
    const thrL = num(v.smoothThrottleLeft, num(v.smoothThrottle, num(v.throttle)));
    const thrR = num(v.smoothThrottleRight, num(v.smoothThrottle, num(v.throttle)));
    const on = !!v.enginesOn;
    return [0, 1].map(i => {
      const e = (inst.engines || [])[i]; let n1 = NaN;
      if (e && typeof e.rpm === 'number') { const max = num(e.maxRPM, num(e.definition && e.definition.maxRPM, 0)); n1 = max > 0 ? 100 * e.rpm / max : e.rpm; }
      if (!isFinite(n1) || n1 > 130) n1 = on ? 22 + 78 * (i ? thrR : thrL) : 0;
      n1 = clamp(n1, 0, 110); const run = n1 > 2;
      return { n1, n2: run ? 55 + 0.45 * n1 : 0, egt: run ? 380 + n1 / 100 * 520 : 25, ff: run ? (0.35 + n1 / 100 * 2.6) : 0, run,
               oilP: run ? 70 + n1 * 0.2 : 0, oilT: run ? 55 + n1 * 0.55 : 20, vib: run ? 0.1 + n1 * 0.003 : 0 };
    });
  }
  function gearFlaps() {
    const v = V(), inst = geofs.aircraft.instance, ctl = window.controls || {};
    const gear = clamp(num(ctl.gear && ctl.gear.position, num(v.gearPosition, 0)), 0, 1);   // 0 = down, 1 = up
    const fl = ctl.flaps || {}, max = num(fl.maxPosition, num(inst.definition && inst.definition.flapsSteps, 0)) || 1;
    return { gear, flap: clamp(num(v.flapsPosition, num(fl.position, 0)) / max, 0, 1), flapTgt: clamp(num(v.flapsTarget, num(fl.target, num(fl.position, 0))) / max, 0, 1) };
  }

  /* --------------------------------------------------------------- EICAS */
  function gaugeArc(g, cx, cy, r, val, max, red, fmt, marks) {
    const a0 = 135 * D2R, sw = 270 * D2R;
    const fillTo = a0 + sw * clamp(val / max, 0, 1);                      // whole scale below the needle is filled gray
    if (fillTo > a0 + 0.01) { g.fillStyle = '#5b5f64'; g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, r - 1, a0, fillTo); g.closePath(); g.fill(); }
    g.lineWidth = 3; g.strokeStyle = COL.white; g.beginPath(); g.arc(cx, cy, r, a0, a0 + sw); g.stroke();
    g.strokeStyle = COL.red; g.lineWidth = 6; g.beginPath(); g.arc(cx, cy, r, a0 + sw * red / max, a0 + sw); g.stroke();
    if (marks) {                                                          // thrust-setting marks (N1 only)
      let lane = 0;
      marks.slice().sort((p, q) => q.v - p.v).forEach(m => {
        const a = a0 + sw * clamp(m.v / max, 0, 1), c = Math.cos(a), sn = Math.sin(a), col = m.on ? COL.green : (m.col || COL.white);
        g.strokeStyle = col; g.lineWidth = m.on ? 3 : 2; g.beginPath();
        if (m.inner) { g.moveTo(cx + c * (r - 11), cy + sn * (r - 11)); g.lineTo(cx + c * (r - 3), cy + sn * (r - 3)); g.stroke();
                       T(g, m.l, cx + c * (r - 3) - 16, cy + sn * (r - 3) + 12, 10, col, 'center', 700); }
        else { g.moveTo(cx + c * (r + 3), cy + sn * (r + 3)); g.lineTo(cx + c * (r + 10), cy + sn * (r + 10)); g.stroke();
               const lr = r + 16 + (lane++ % 2) * 9;                      // alternate two label lanes so neighbours don't collide
               T(g, m.l, cx + c * lr, cy + sn * lr + 4, 10, col, 'center', 700); }
      });
    }
    const na = a0 + sw * clamp(val / max, 0, 1);
    g.strokeStyle = val > red ? COL.red : COL.white; g.lineWidth = 4;
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(na) * (r - 2), cy + Math.sin(na) * (r - 2)); g.stroke();
    g.fillStyle = '#000'; g.strokeStyle = COL.white; g.lineWidth = 2;
    g.fillRect(cx - 6, cy - r * 0.56, r * 1.12, 28); g.strokeRect(cx - 6, cy - r * 0.56, r * 1.12, 28);
    T(g, fmt(val), cx - 6 + r * 1.12 - 5, cy - r * 0.56 + 22, 23, val > red ? COL.red : COL.white, 'right', 600);
  }

  function drawEICAS(g) {
    const e = engines(), s = gearFlaps(), v = V(), ctl = window.controls || {}, inst = geofs.aircraft.instance, fu = fuelData();
    updateNS();
    const alt = num(v.altitude), vs = num(v.verticalSpeed !== undefined ? v.verticalSpeed : v.climbrate), ground = !!inst.groundContact;

    // TAT + thrust mode
    const sat = alt < 36089 ? 15 - 1.98 * alt / 1000 : -56.5, mach = clamp(NS.tas / (38.97 * Math.sqrt(sat + 273.15)), 0, 2);
    const tat = (sat + 273.15) * (1 + 0.19 * mach * mach) - 273.15;
    T(g, 'TAT', 8, 24, 19, COL.cyan); T(g, (tat >= 0 ? '+' : '') + Math.round(tat) + 'c', 52, 24, 21, COL.green, 'left', 600);
    let mode = ground ? ['TO', 104.5] : (vs > 500 ? ['CLB', 96.0] : ['CRZ', 92.0]);
    const th = thrustSel(ground);
    if (th && mode[0] !== 'CRZ') {                                    // derate selected on the FMC THRUST LIM page
      const dto = ground && th.flexOn && th.assumed !== null;         // assumed-temp (flex) applied
      mode = [(dto ? 'D-' : '') + mode[0] + (th.derate > 0 ? '-' + th.derate : ''), mode[1] * th.limit];
      if (dto) T(g, th.assumed + 'c', 198, 24, 21, COL.green, 'left', 600);
    }
    T(g, mode[0], 156, 24, 22, COL.green, 'center', 600);

    // N1 + EGT gauges
    // N1 marks: TOGA, D-TO (assumed temp), D-TO1, D-TO2 and CLB; the active setting is lit green
    const f1 = th ? th.f1 : Math.sqrt(24 / 26), f2 = th ? th.f2 : Math.sqrt(22 / 26);
    const dFac = th ? [1, f1, f2][clamp(th.derate, 0, 2)] : 1;
    const act = ground ? (th && th.flexOn && th.assumed !== null ? 'D' : ['TO', '1', '2'][th ? th.derate : 0] || 'TO') : (vs > 500 ? 'CL' : '');
    const marks = [
      { v: 104.5, l: 'TO', k: 'TO' }, { v: 104.5 * f1, l: 'D1', k: '1' }, { v: 104.5 * f2, l: 'D2', k: '2' },
      { v: 96.0 * dFac, l: 'CLB', k: 'CL', inner: true, col: COL.cyan }];
    if (th && th.assumed !== null && th.flexLimit) marks.push({ v: 104.5 * th.flexLimit, l: 'D', k: 'D', col: COL.amber });
    marks.forEach(m => { m.on = m.k === act; });
    [92, 222].forEach((x, i) => {
      T(g, mode[1].toFixed(1), x + 10, 40, 21, COL.green, 'center', 600);
      gaugeArc(g, x, 100, 46, e[i].n1, 110, 104, n => n.toFixed(1), marks);
      gaugeArc(g, x, 202, 46, e[i].egt, 1000, 930, n => String(Math.round(n)));
    });
    T(g, 'N1', 157, 156, 20, COL.cyan, 'center'); T(g, 'EGT', 157, 258, 20, COL.cyan, 'center');

    // N2 / FF / oil / vibration rows
    const rows = [['N2', i => e[i].n2.toFixed(1), 282], ['FF', i => e[i].ff.toFixed(2), 304], ['OIL PRESS', i => String(Math.round(e[i].oilP)), 326],
                  ['OIL TEMP', i => String(Math.round(e[i].oilT)), 346], ['OIL QTY', i => (e[i].run ? '18' : '0'), 366], ['VIB', i => e[i].vib.toFixed(1), 388]];
    rows.forEach(([lab, f, y]) => {
      T(g, lab, 157, y, 17, COL.cyan, 'center');
      T(g, f(0), 106, y, 21, e[0].run || lab === 'VIB' ? COL.white : COL.amber, 'right', 600);
      T(g, f(1), 208, y, 21, e[1].run || lab === 'VIB' ? COL.white : COL.amber, 'left', 600);
    });

    // messages (red warnings, amber cautions)
    const msgs = [];
    if (fu && fu.left <= 0) { msgs.push(['FUEL PRESS ENG L+R', 'a']); msgs.push(['ENG SHUTDOWN', 'r']); }
    else if (fu && fu.left < fu.cap * 0.1) msgs.push(['FUEL QTY LOW', 'a']);
    if (s.gear > 0.01 && s.gear < 0.99 && !ground) msgs.push(['GEAR DISAGREE', 'a']);
    if (ctl.parkingBrake || v.parkingBrake) msgs.push(['PARKING BRAKE', 'a']);
    if (ctl.airbrakes && ctl.airbrakes.position > 0.05) msgs.push(['SPEEDBRAKES EXTENDED', 'a']);
    if (!e[0].run && !e[1].run && v.enginesOn === false && !(fu && fu.left <= 0)) msgs.push(['ENG SHUTDOWN', 'a']);
    if (!fu) msgs.push(['FUEL DATA NO MOD', 'a']);
    // overhead-panel actions stack under the alerts (white memos); newest kept if space runs out
    const room = Math.max(0, 8 - msgs.length);
    if (room) recentAnnounces().slice(-room).forEach(t => msgs.push([t, 'm']));
    msgs.slice(0, 8).forEach((m, i) => T(g, m[0], 300, 44 + i * 25, 21, m[1] === 'r' ? COL.red : m[1] === 'm' ? COL.white : COL.amber, 'left'));
    T(g, 'PG 1', 504, 214, 15, COL.white, 'right');

    // GEAR indicator: green DOWN box (red in transit); two orange parallelograms flank the flap bars
    const down = s.gear <= 0.01, transit = s.gear > 0.01 && s.gear < 0.99;
    if (down) { g.strokeStyle = COL.green; g.lineWidth = 2; g.strokeRect(330, 226, 64, 28); T(g, 'DOWN', 362, 248, 22, COL.green, 'center', 600); }
    else if (transit) { g.strokeStyle = COL.red; g.lineWidth = 2; g.strokeRect(330, 226, 64, 28); T(g, 'TRANSIT', 362, 247, 18, COL.red, 'center', 600); }
    T(g, 'GEAR', 362, 276, 18, COL.white, 'center');
    const para = (x, y) => { g.beginPath(); g.moveTo(x + 5, y); g.lineTo(x + 19, y); g.lineTo(x + 14, y + 16); g.lineTo(x, y + 16); g.closePath(); g.fill(); };
    if (down || transit) { g.fillStyle = down ? COL.orange : COL.red; para(304, 288); para(396, 288); }

    // FLAPS
    const deg = [0, 1, 5, 15, 20, 25, 30], near = f => deg.reduce((a, b) => (Math.abs(b - f * 30) < Math.abs(a - f * 30) ? b : a));
    const bx = [332, 382], top = 288, hgt = 76;
    g.strokeStyle = COL.white; g.lineWidth = 2; bx.forEach(x => g.strokeRect(x, top, 14, hgt));
    g.fillStyle = COL.green; g.globalAlpha = 0.55; bx.forEach(x => g.fillRect(x + 2, top + 2, 10, (hgt - 4) * s.flap)); g.globalAlpha = 1;
    g.fillStyle = COL.magenta; bx.forEach((x, k) => { const y = top + (hgt - 4) * s.flapTgt; g.beginPath(); g.moveTo(k ? x + 14 : x, y); g.lineTo(k ? x + 24 : x - 10, y - 5); g.lineTo(k ? x + 24 : x - 10, y + 5); g.closePath(); g.fill(); });
    g.save(); g.translate(364, top + hgt / 2); g.rotate(-Math.PI / 2); T(g, 'FLAPS', 0, 5, 17, COL.cyan, 'center'); g.restore();
    T(g, String(near(s.flapTgt)), 416, top + hgt - 6, 28, Math.abs(s.flap - s.flapTgt) > 0.01 ? COL.magenta : COL.green, 'left', 600);

    // cabin pressure block (simulated)
    const cab = NS.cab, pr = h => Math.pow(1 - 6.8756e-6 * h, 5.2559), dp = Math.max(0, (pr(cab.alt) - pr(alt)) * 14.696);
    const duct = e.map(x => (x.run ? 30 : 0));
    T(g, String(duct[0]), 78, 430, 20, duct[0] ? COL.white : COL.amber, 'right', 600); T(g, 'DUCT PRESS', 150, 430, 17, COL.cyan, 'center'); T(g, String(duct[1]), 222, 430, 20, duct[1] ? COL.white : COL.amber, 'left', 600);
    T(g, 'CAB ALT', 8, 458, 15, COL.cyan); T(g, String(Math.round(cab.alt / 10) * 10), 112, 458, 20, COL.white, 'right', 600);
    T(g, 'RATE', 124, 458, 15, COL.cyan); T(g, String(Math.round(cab.rate / 10) * 10), 204, 458, 20, COL.white, 'right', 600);
    T(g, 'LDG ALT', 8, 486, 15, COL.cyan); T(g, String(cab.ldg), 112, 486, 20, COL.white, 'right', 600);
    T(g, 'ΔP', 124, 486, 15, COL.cyan); T(g, dp.toFixed(1), 204, 486, 20, COL.white, 'right', 600);
    T(g, 'AUTO', 8, 506, 12, COL.green);
    [['FWD', 228], ['AFT', 272]].forEach(([lab, x]) => {
      T(g, lab, x, 446, 13, COL.cyan, 'center');
      g.strokeStyle = COL.white; g.lineWidth = 2; g.beginPath(); g.arc(x, 476, 13, Math.PI, 0); g.stroke();
      const ang = Math.PI * (1 - clamp(0.2 + dp / 12, 0, 1)); g.beginPath(); g.moveTo(x, 476); g.lineTo(x + Math.cos(ang) * 11, 476 - Math.sin(ang) * 11); g.stroke();
      T(g, 'OP', x - 13, 494, 10, COL.white, 'center'); T(g, 'CL', x + 13, 494, 10, COL.white, 'center');
    });

    // fuel (from the Fuel & Range mod)
    g.strokeStyle = COL.cyan; g.lineWidth = 2; g.strokeRect(300, 396, 206, 40);
    g.fillStyle = COL.bg; g.fillRect(360, 390, 86, 12); T(g, 'FUEL QTY', 403, 404, 16, COL.cyan, 'center');
    let L = '--.-', C = '--.-', R = '--.-', tot = '--.-', rem = '--.-';
    if (fu) {
      const main = 0.28 * fu.cap, c = Math.max(0, fu.left - 2 * main), m = Math.min(main, (fu.left - c) / 2);
      L = kg1000(m); C = kg1000(c); R = kg1000(m); tot = kg1000(fu.left);
      if (fu.target && isFinite(fu.target[0])) {
        const d = distNm(NS.lat, NS.lon, fu.target[0], fu.target[1]), gsx = NS.gs > 100 ? NS.gs : fu.speed;
        rem = kg1000(Math.max(0, fu.left - d / gsx * fu.cruise));
      }
    }
    const low = fu && fu.left < fu.cap * 0.1;
    [[L, 330], [C, 403], [R, 476]].forEach(([t2, x]) => T(g, t2, x, 428, 24, low ? COL.amber : COL.white, 'center', 600));
    T(g, 'TOTAL FUEL', 300, 462, 15, COL.white); T(g, tot, 440, 464, 27, low ? COL.amber : COL.green, 'right', 600);
    T(g, S.fuelUnit === 'lb' ? 'LBS X' : 'KGS X', 448, 454, 12, COL.cyan); T(g, '1000', 448, 468, 12, COL.cyan);
    T(g, 'TO REMAIN', 300, 494, 15, COL.cyan); T(g, rem, 440, 496, 25, COL.magenta, 'right', 600);
  }

  // Draw one page into a GeoFS part's canvas (same API the A320 EFB uses).
  function paint(part, kind) {
    const api = part && part.canvasAPI, ctx = api && api.context;
    if (!ctx) return false;
    boostLines(ctx);
    const w = api.width || (api.canvas && api.canvas.width) || 512, h = api.height || (api.canvas && api.canvas.height) || 512;
    try {
      api.clear(COL.bg);
      ctx.save(); ctx.fillStyle = COL.bg; ctx.fillRect(0, 0, w, h); ctx.scale(w / 512, h / 512);
      if (kind === 'nd') drawND(ctx); else drawEICAS(ctx);
      ctx.restore();
      if (kind === 'nd') S.paintedND++; else S.paintedEI++;
      return true;
    } catch (e) { try { ctx.restore(); } catch (x) { /* ignore */ } if (!S.err) { S.err = 1; console.error('[B777] paint failed', e); } return false; }
  }

  /* -------------------------------------------------- renderer hooking */
  function wrap(fn, kind, self) {
    if (fn && fn.__b777) return fn;
    const w = function (part) { if (is777() && paint(part, kind)) return; return fn && fn.apply(self || this, arguments); };
    w.__b777 = kind; w.__orig = fn; return w;
  }
  function patch() {
    const I = window.instruments; if (!I || !I.renderers) return false;
    if (I.ND && I.ND.render && !I.ND.render.__b777) { orig.nd = I.ND.render; I.ND.render = wrap(orig.nd, 'nd', I.ND); }
    if (I.ECAM && I.ECAM.render && !I.ECAM.render.__b777) { orig.ec = I.ECAM.render; I.ECAM.render = wrap(orig.ec, 'eicas', I.ECAM); }
    let nd = 0, ei = 0;
    Object.keys(I.renderers).forEach(k => {
      const f = I.renderers[k]; if (typeof f !== 'function' || f.__b777) { if (f && f.__b777) { if (f.__b777 === 'nd') nd++; else ei++; } return; }
      if (f === orig.nd) { I.renderers[k] = I.ND.render; nd++; } else if (f === orig.ec) { I.renderers[k] = I.ECAM.render; ei++; }
      else if (/^(nd|navd)/i.test(k)) { I.renderers[k] = wrap(f, 'nd'); nd++; } else if (/^(ecam|eicas)/i.test(k)) { I.renderers[k] = wrap(f, 'eicas'); ei++; }
    });
    try {
      const inst = geofs.aircraft.instance;
      Object.keys(inst.parts || {}).forEach(n => {
        const ri = inst.parts[n] && inst.parts[n].rendererInstance; if (!ri) return;
        Object.keys(ri).forEach(k => { if (typeof ri[k] !== 'function') return; if (ri[k] === orig.nd) ri[k] = I.ND.render; else if (ri[k] === orig.ec) ri[k] = I.ECAM.render; });
      });
    } catch (e) { /* ignore */ }
    S.hooksND = nd + (orig.nd ? 1 : 0); S.hooksEI = ei + (orig.ec ? 1 : 0);
    return true;
  }
  function hook(name, kind) {
    const I = window.instruments; if (!I || !I.renderers || !I.renderers[name]) return log('no renderer named', name);
    I.renderers[name] = wrap(I.renderers[name].__orig || I.renderers[name], kind === 'nd' ? 'nd' : 'eicas'); log('hooked', name, 'as', kind);
  }
  function diag() {
    const inst = geofs.aircraft.instance, rows = [];
    Object.keys(inst.parts || {}).forEach(n => {
      const p = inst.parts[n]; if (!p) return;
      const rend = (p.animations || []).filter(a => a && a.type === 'render').map(a => (a.renderer && a.renderer.name) || a.value || '?').join(',');
      if (rend || p.rendererInstance || p.canvasAPI) rows.push({ part: n, renderer: rend, hasCanvas: !!p.canvasAPI });
    });
    console.table(rows);
    log('instruments.renderers:', window.instruments && Object.keys(instruments.renderers || {}));
    log('stats', JSON.stringify(S), 'geofs.version', geofs.version, 'is777', is777());
    log('geofs.nav keys:', geofs.nav && Object.keys(geofs.nav), '| nav sources:', S.navPath || 'none found');
    log('near navaids:', NS.near.slice(0, 8), 'runways:', NS.rw.length, 'tuned:', NS.tuned);
    return rows;
  }

  /* ------------------------------------------------------------ glow */
  // Look: 777 electroluminescent panels = lime-green legends / outlines with a hotter core, dark panel in between.
  // 'edge' : only texels with fine local contrast (printed legends, outlines) light up fully; big smooth bright surfaces
  //          (throttle, knobs) keep only a faint floor (u_f), so outlines stay continuous at any distance.
  // 'all'  : every bright texel lights up.
  // Both use a soft, continuous response (no hard on/off) so thin lines don't sparkle, and saturated texels
  // (annunciator lenses, coloured markings) keep their own colour instead of turning lime.
  const GLSL_COMMON =
    'vec3 b7Tint(vec3 d, float lum) {\n' +
    '  float mx = max(d.r, max(d.g, d.b)), sat = mx - min(d.r, min(d.g, d.b));\n' +
    '  vec3 core = mix(u_c, vec3(1.0, 1.0, 0.82), 0.5);\n' +
    '  vec3 col = mix(u_c, core, smoothstep(0.65, 1.0, lum));\n' +
    '  return mix(col, d / max(mx, 0.001), smoothstep(0.3, 0.6, sat) * 0.7);\n' +
    '}\n';
    const GLSL_ALL = GLSL_COMMON +
    'void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {\n' +
    '  float lum = dot(material.diffuse, vec3(0.3, 0.59, 0.11));\n' +
    '  float m = smoothstep(u_t, u_t + 0.20, lum);\n' +
    '  material.emissive += b7Tint(material.diffuse, lum) * (0.35 + 0.45 * lum) * m * u_i;\n' +
    '  material.diffuse *= (1.0 - u_d);\n' +
    '  material.specular *= (1.0 - u_d);\n' +
    '}';
  const GLSL_EDGE = GLSL_COMMON +
    'void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {\n' +
    '  float lum0 = dot(material.diffuse, vec3(0.3, 0.59, 0.11));\n' +
    '  float fw = fwidth(lum0);\n' +
    '  float lum = clamp(lum0 + u_w * fw * 3.0, 0.0, 1.0);\n' +
    '  float detail = smoothstep(u_e, u_e * 4.0, fw);\n' +
    '  float m = smoothstep(u_t, u_t + 0.20, lum) * mix(u_f, 1.0, max(detail, smoothstep(0.86, 0.97, lum)));\n' +
    '  material.emissive += b7Tint(material.diffuse, lum) * (0.35 + 0.45 * lum) * m * u_i;\n' +
    '  material.diffuse *= (1.0 - u_d);\n' +
    '  material.specular *= (1.0 - u_d);\n' +
    '}';
  const GLOW = { lime: [0.70, 1.0, 0.12], amber: [1.0, 0.5, 0.1], green: [0.4, 1.0, 0.5], white: [1.0, 0.95, 0.85] };
  /* exclusion zones: soft spheres (cockpit-model coordinates, saved in localStorage) that are exempt from glow AND dim,
     used for seats, headsets and anything else that is not a control / indication */
  const ZMAX = 16;
  let ZN = [];
  try { ZN = (JSON.parse(localStorage.getItem('b777-zones') || '[]') || []).filter(z => Array.isArray(z) && z.length === 4 && z.every(isFinite)).slice(0, ZMAX); } catch (e) { ZN = []; }
  const saveZones = () => { try { localStorage.setItem('b777-zones', JSON.stringify(ZN)); } catch (e) { /* ignore */ } };
  const GLSL_ZONES =
    'float b7Zone(vec3 p, vec4 z) {\n  if (z.w <= 0.0) return 0.0;\n  return 1.0 - smoothstep(z.w * 0.85, z.w, distance(p, z.xyz));\n}\n' +
    'float b7Excl(vec3 pEC) {\n  vec3 p = (u_e2l * vec4(pEC, 1.0)).xyz;\n  float k = 0.0;\n' +
    Array.from({ length: ZMAX }, (_, i) => '  k = max(k, b7Zone(p, u_z' + i + '));\n').join('') + '  return k;\n}\n';
  // the zone variant of a shader (only built when at least one zone exists, so the normal path stays untouched)
  const zonify = g => g.replace(GLSL_COMMON, GLSL_COMMON + GLSL_ZONES)
    .replace('  material.emissive += ', '  float ex = b7Excl(fsInput.attributes.positionEC), keep = 1.0 - ex;\n  material.emissive += ')
    .replace('* m * u_i;', '* m * u_i * keep;')
    .replace('(1.0 - u_d);\n  material.specular *= (1.0 - u_d);', '(1.0 - u_d * keep);\n  material.specular *= (1.0 - u_d * keep);')
    .replace(/\}\s*$/, '  material.emissive += vec3(1.0, 0.0, 0.8) * ex * 0.4 * u_zs;\n}');
  let glowList = [];
  let glowNames = null;
  function derivSupported() {
    try { const c = geofs.api.viewer.scene.context; return !!(c.webgl2 || c.standardDerivatives); } catch (e) { return false; }
  }
  function cockpitModels() {
    const inst = geofs.aircraft.instance, out = [];
    Object.keys(inst.parts || {}).forEach(k => {
      const p = inst.parts[k], m = p && p['3dmodel'] && p['3dmodel']._model;
      if (!m || !('customShader' in m)) return;
      const hit = glowNames ? glowNames.indexOf(k) !== -1 : (/cockpit|interior|ovhd|overhead|pedestal|panel|mcp|glare|ovh|roof|dash|instrument|console|flight.?deck|fcu|autopilot|cdu|quadrant/i.test(k) && !/glass|screen|pfd|nd|ecam/i.test(k));
      if (hit) out.push({ name: k, m });
    });
    return out;
  }
  // cockpit dim: darkens every glow-targeted cockpit part (instrument screens are excluded from those parts), so the lit
  // legends stand out. 'night only' fades it in as the sun goes down and out again in daylight.
  function cockpitDim() {
    let d = S.dim;
    if (S.dimNight) { const el = sunUp(); if (el !== null) d *= clamp((0.1 - el) / 0.25, 0, 1); }
    S.dimNow = d;
    return d;
  }
  function applyGlow() {
    if (!window.Cesium || !Cesium.CustomShader) return 0;
    const edge = S.legends && derivSupported(), zon = ZN.length > 0, dimNow = cockpitDim();
    const key = (edge ? 'edge' : 'all') + (zon ? 'Z' : '') + '6';
    let n = 0;
    glowList = [];
    cockpitModels().forEach(({ m }) => {
      glowList.push(m);
      try {
        if ((S.glow || dimNow > 0.001) && is777()) {
          if (!m.__b777shader || m.__b777key !== key) {
            const U = Cesium.UniformType;
            const uni = { u_i: { type: U.FLOAT, value: S.glowI }, u_t: { type: U.FLOAT, value: S.cut }, u_e: { type: U.FLOAT, value: S.sens },
                          u_f: { type: U.FLOAT, value: 0.0 }, u_w: { type: U.FLOAT, value: S.thick }, u_d: { type: U.FLOAT, value: dimNow }, u_c: { type: U.VEC3, value: new Cesium.Cartesian3(...GLOW[S.glowColor]) } };
            if (zon) {
              uni.u_zs = { type: U.FLOAT, value: 0 };
              uni.u_e2l = { type: U.MAT4, value: Cesium.Matrix4.clone(Cesium.Matrix4.IDENTITY) };
              for (let i = 0; i < ZMAX; i++) uni['u_z' + i] = { type: U.VEC4, value: new Cesium.Cartesian4(1e6, 1e6, 1e6, 0) };
            }
            const txt = edge ? GLSL_EDGE : GLSL_ALL;
            m.__b777shader = new Cesium.CustomShader({ uniforms: uni, fragmentShaderText: zon ? zonify(txt) : txt });
            m.__b777key = key;
          }
          const sh = m.__b777shader;
          sh.setUniform('u_i', S.glow ? S.glowI : 0); sh.setUniform('u_d', dimNow); sh.setUniform('u_e', S.sens); sh.setUniform('u_t', S.cut); sh.setUniform('u_w', S.thick);
          sh.setUniform('u_c', new Cesium.Cartesian3(...(GLOW[S.glowColor] || GLOW.lime)));
          if (zon) {
            sh.setUniform('u_zs', S.zshow ? 1 : 0);
            for (let i = 0; i < ZMAX; i++) { const z = ZN[i] || [1e6, 1e6, 1e6, 0]; sh.setUniform('u_z' + i, new Cesium.Cartesian4(z[0], z[1], z[2], z[3])); }
          }
          if (m.customShader !== sh) m.customShader = sh;
          n++;
        } else if (m.__b777shader && m.customShader === m.__b777shader) m.customShader = undefined;
      } catch (e) { if (!S.gerr) { S.gerr = 1; console.error('[B777] glow failed', e); } }
    });
    S.glowN = n;
    return n;
  }

  // eye space -> cockpit-model space, refreshed every frame (only while zones exist)
  let zonesHooked = false;
  function hookZones() {
    if (zonesHooked) return;
    try {
      const v = geofs.api.viewer, inv = new Cesium.Matrix4(), e2l = new Cesium.Matrix4();
      v.scene.preRender.addEventListener(() => {
        if (!ZN.length) return;
        glowList.forEach(m => {
          const sh = m.__b777shader;
          if (!sh || !m.__b777key || m.__b777key.indexOf('Z') < 0) return;
          Cesium.Matrix4.inverse(m.modelMatrix, inv); Cesium.Matrix4.multiply(inv, v.camera.inverseViewMatrix, e2l); sh.setUniform('u_e2l', e2l);
        });
      });
      zonesHooked = true;
    } catch (e) { /* retried on the next tick */ }
  }
  function crosshairLocal(m) {           // the point under the screen centre, in cockpit-model coordinates
    const v = geofs.api.viewer, sc = v.scene, cam = v.camera;
    let w = null, hit = false;
    try { if (sc.pickPositionSupported) { const cv = sc.canvas; w = sc.pickPosition(new Cesium.Cartesian2(cv.clientWidth / 2, cv.clientHeight / 2)); hit = !!w; } } catch (e) { w = null; }
    if (hit && Cesium.Cartesian3.distance(w, cam.positionWC) > 4) return { far: true };
    if (!w) w = Cesium.Cartesian3.add(cam.positionWC, Cesium.Cartesian3.multiplyByScalar(cam.directionWC, S.zd, new Cesium.Cartesian3()), new Cesium.Cartesian3());
    return { p: Cesium.Matrix4.multiplyByPoint(Cesium.Matrix4.inverse(m.modelMatrix, new Cesium.Matrix4()), w, new Cesium.Cartesian3()), hit };
  }
  function zoneUi() { try { if (panel) panel.querySelector('#b7zs').checked = !!S.zshow; } catch (e) { /* ignore */ } }
  function addZone() {
    const m = glowList[0];
    if (!m) { S.zmsg = 'no cockpit model'; return null; }
    if (ZN.length >= ZMAX) { S.zmsg = 'max ' + ZMAX + ' zones'; return null; }
    const c = crosshairLocal(m);
    if (c.far) { S.zmsg = 'aim at the seat / headset (centre of screen)'; return null; }
    const sc = Cesium.Matrix4.getScale(m.modelMatrix, new Cesium.Cartesian3()).x || 1;
    ZN.push([c.p.x, c.p.y, c.p.z, S.zr / sc]);
    saveZones(); S.zshow = true; zoneUi(); S.zmsg = 'added #' + ZN.length + (c.hit ? '' : ' (no depth pick: placed ' + S.zd + ' m ahead - tune Pick distance)');
    applyGlow(); status();
    return ZN[ZN.length - 1];
  }
  function scaleLast(f) {
    const z = ZN[ZN.length - 1];
    if (!z) { S.zmsg = 'no zone yet'; status(); return; }
    z[3] *= f; saveZones(); S.zshow = true; zoneUi(); S.zmsg = 'zone #' + ZN.length + ' radius ' + z[3].toFixed(2); applyGlow(); status();
  }
  function undoZone() { ZN.pop(); saveZones(); S.zmsg = 'removed, ' + ZN.length + ' left'; applyGlow(); status(); }
  function clearZones() { ZN.length = 0; saveZones(); S.zshow = false; zoneUi(); S.zmsg = 'cleared'; applyGlow(); status(); }

  /* halo: Cesium bloom, only in the cockpit view and only when the sun is down, so daylight scenes are untouched */
  let haloPrev = null;
  function sunUp() {                       // sin(sun elevation) at the camera, or null when it can't be computed
    try {
      const v = geofs.api.viewer, jd = v.clock.currentTime;
      const mtx = Cesium.Transforms.computeIcrfToFixedMatrix(jd) || Cesium.Transforms.computeTemeToPseudoFixedMatrix(jd);
      const sun = Cesium.Matrix3.multiplyByVector(mtx, Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(jd), new Cesium.Cartesian3());
      return Cesium.Cartesian3.dot(Cesium.Cartesian3.normalize(sun, sun), Cesium.Cartesian3.normalize(v.camera.positionWC, new Cesium.Cartesian3()));
    } catch (e) { return null; }
  }
    function haloTune() {
    try {
      const b = geofs.api.viewer.scene.postProcessStages.bloom;
      if (b && S.haloOn) Object.assign(b.uniforms, { sigma: 3.0 + S.thick * 1.5, delta: 1.0 + S.thick * 0.4 });
    } catch (e) {}
  }
    function updateHalo() {
    try {
      const b = geofs.api.viewer.scene.postProcessStages.bloom;
      if (!b) return;
      const mode = geofs.camera && geofs.camera.currentModeName, cockpit = !mode || /cockpit/i.test(mode), el = sunUp();
      const want = S.halo && S.glow && is777() && cockpit && el !== null && el < 0.05;
      if (want && !S.haloOn) {
        haloPrev = { en: b.enabled, u: Object.assign({}, b.uniforms) };
        Object.assign(b.uniforms, { contrast: 128, brightness: -0.28, delta: 1.0 + S.thick * 0.4, sigma: 3.0 + S.thick * 1.5, stepSize: 1.2, glowOnly: false });
        b.enabled = true; S.haloOn = true;
      } else if (!want && S.haloOn) {
        if (haloPrev) { Object.assign(b.uniforms, haloPrev.u); b.enabled = haloPrev.en; }
        S.haloOn = false;
      }
    } catch (e) {}
  }

  /* ------------------------------------------------------------- panel */
  let panel;
  function stepRange(d) {
    const i = RANGES.indexOf(S.range), j = clamp((i < 0 ? 2 : i) + d, 0, RANGES.length - 1);
    S.auto = false; S.range = RANGES[j]; NS.nearAt = 0; syncPanel();
  }
  // One entry point for other scripts (the FMC calls this from its MAP page: -RNG / RNG+ / WPT / ARPT).
  function setOpts(o) {
    o = o || {};
    if (o.range !== undefined) { if (o.range === 'auto' || !o.range) S.auto = true; else { S.auto = false; S.range = +o.range; } NS.nearAt = 0; }
    if (o.arpt !== undefined) S.showArpt = !!o.arpt;
    if (o.sta !== undefined) S.showSta = !!o.sta;
    if (o.wpt !== undefined) S.showWpt = !!o.wpt;
    if (o.mode) S.ndMode = o.mode === 'trk' ? 'trk' : 'hdg';
    syncPanel();
  }
  function syncPanel() {
    if (!panel) return;
    const q = s => panel.querySelector(s);
    q('#b7arpt').checked = S.showArpt; q('#b7sta').checked = S.showSta; q('#b7wpt').checked = S.showWpt;
  }
  function buildPanel() {
    if (panel || !document.body) return;
    panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99999;background:rgba(0,0,0,.75);color:#fff;font:12px monospace;padding:8px;border-radius:6px;width:240px;';
    panel.innerHTML = '<b>777 ND/EICAS</b> <a id="b7x" style="float:right;cursor:pointer">–</a><div id="b7body">' +
      '<div id="b7st" style="color:#9f9;margin:4px 0;line-height:1.3"></div>' +
      '<label><input type="checkbox" id="b7glow" checked> Panel glow</label> <input type="range" id="b7gi" min="0" max="3" step="0.1" value="1.5" style="width:70px"><br>' +
      '<label><input type="checkbox" id="b7halo" checked> Halo (night, cockpit view)</label><br>' +
      'Cockpit dim <input type="range" id="b7dim" min="0" max="0.9" step="0.05" value="0.45" style="width:70px"> <label><input type="checkbox" id="b7dimn" checked> night only</label><br>' +
      'Glow colour <select id="b7gc"><option value="lime">lime (777)</option><option value="amber">amber</option><option value="green">green</option><option value="white">white</option></select><br>' +
      'Legend thickness <input type="range" id="b7th" min="0" max="3" step="0.1" style="width:90px"><br>' +
      'Screen lines <input type="range" id="b7lw" min="1" max="3" step="0.1" style="width:60px"> text <input type="range" id="b7tw" min="0" max="2" step="0.1" style="width:50px"> <button id="b7fu"></button><br>' +
      'Exclude seats / headsets: aim the screen centre at one, then <button id="b7za">Add</button> <button id="b7zu">Undo</button> <button id="b7zc">Clear</button><br>' +
      'Zone size <input type="range" id="b7zr" min="0.1" max="2" step="0.05" value="0.3" style="width:70px"> m <label><input type="checkbox" id="b7zs"> show</label><br>' +
      'Pick distance <input type="range" id="b7zd" min="0.3" max="3" step="0.05" value="0.9" style="width:70px" title="only used when this GeoFS cannot read depth under the crosshair"> m <button id="b7zb">Bigger</button> <button id="b7zm">Smaller</button><br>' +
      'Surface cutoff <input type="range" id="b7cut" min="0.3" max="0.9" step="0.025" value="0.55" style="width:70px" title="raise it if knobs / levers still glow, lower it if thin legends are missing"><br>' +
      '<label><input type="checkbox" id="b7leg" checked> Legends only</label> <input type="range" id="b7se" min="0.005" max="0.12" step="0.005" value="0.03" style="width:70px" title="legend sensitivity"><br>' +
      '<label><input type="checkbox" id="b7force"> Force on any aircraft</label><br>' +
      '<label><input type="checkbox" id="b7arpt" checked> ARPT</label> <label><input type="checkbox" id="b7sta" checked> STA</label> <label><input type="checkbox" id="b7wpt" checked> WPT</label><br>' +
      '<button id="b7rm">RNG-</button> <button id="b7rp">RNG+</button> <button id="b7ra">AUTO</button> <button id="b7mode">HDG/TRK</button> <button id="b7diag">Diag</button></div>';
    document.body.appendChild(panel);
    const q = s => panel.querySelector(s);
    q('#b7x').onclick = () => { const b = q('#b7body'); b.style.display = b.style.display === 'none' ? '' : 'none'; };
    q('#b7th').value = S.thick;
    q('#b7th').oninput = e => { S.thick = parseFloat(e.target.value); try { localStorage.setItem('b777-thick', S.thick); } catch (x) { /* ignore */ } applyGlow(); haloTune(); };
    q('#b7lw').value = S.lineMul; q('#b7tw').value = S.tw;
    q('#b7fu').textContent = 'Fuel: ' + S.fuelUnit.toUpperCase();
    q('#b7lw').oninput = e => { S.lineMul = parseFloat(e.target.value); saveLook(); };
    q('#b7tw').oninput = e => { S.tw = parseFloat(e.target.value); saveLook(); };
    q('#b7fu').onclick = e => { S.fuelUnit = S.fuelUnit === 'kg' ? 'lb' : 'kg'; e.target.textContent = 'Fuel: ' + S.fuelUnit.toUpperCase(); saveLook(); };
    q('#b7glow').onchange = e => { S.glow = e.target.checked; applyGlow(); };
    q('#b7gi').oninput = e => { S.glowI = parseFloat(e.target.value); applyGlow(); };
    q('#b7dim').oninput = e => { S.dim = parseFloat(e.target.value); applyGlow(); };
    q('#b7dimn').onchange = e => { S.dimNight = e.target.checked; applyGlow(); };
    q('#b7halo').onchange = e => { S.halo = e.target.checked; updateHalo(); };
    q('#b7gc').onchange = e => { S.glowColor = e.target.value; applyGlow(); };
    q('#b7za').onclick = addZone; q('#b7zu').onclick = undoZone; q('#b7zc').onclick = clearZones;
    q('#b7zr').oninput = e => { S.zr = parseFloat(e.target.value); };
    q('#b7zd').oninput = e => { S.zd = parseFloat(e.target.value); };
    q('#b7zb').onclick = () => scaleLast(1.25); q('#b7zm').onclick = () => scaleLast(0.8);
    q('#b7zs').onchange = e => { S.zshow = e.target.checked; applyGlow(); };
    q('#b7cut').oninput = e => { S.cut = parseFloat(e.target.value); applyGlow(); };
    q('#b7leg').onchange = e => { S.legends = e.target.checked; applyGlow(); };
    q('#b7se').oninput = e => { S.sens = parseFloat(e.target.value); applyGlow(); };
    q('#b7force').onchange = e => { S.force = e.target.checked; applyGlow(); };
    q('#b7arpt').onchange = e => { S.showArpt = e.target.checked; };
    q('#b7sta').onchange = e => { S.showSta = e.target.checked; };
    q('#b7wpt').onchange = e => { S.showWpt = e.target.checked; };
    q('#b7rm').onclick = () => stepRange(-1);
    q('#b7rp').onclick = () => stepRange(1);
    q('#b7ra').onclick = () => { S.auto = !S.auto; NS.nearAt = 0; };
    q('#b7mode').onclick = () => { S.ndMode = S.ndMode === 'hdg' ? 'trk' : 'hdg'; };
    q('#b7diag').onclick = diag;
  }
  function status() {
    if (!panel) return;
    panel.querySelector('#b7st').textContent = (is777() ? '777 detected' : 'not a 777 (use Force)') + ' | ND ' + S.hooksND + ' EICAS ' + S.hooksEI +
      ' | painted ' + S.paintedND + '/' + S.paintedEI + ' | range ' + (S.auto ? 'AUTO ' : '') + S.range + ' | navaids: ' + (S.navCount ? S.navCount + ' (' + S.navPath + ')' : 'not found') +
      ' | fuel mod: ' + (fuelData() ? 'ok' : 'not found') + ' | glow: ' + S.glowColor + ' on ' + S.glowN + ' part(s)' + (S.legends && derivSupported() ? ' legends only' : ' all bright') + (S.haloOn ? ' + halo' : '') + ' | dim ' + Math.round(S.dimNow * 100) + '%' + ' | zones ' + ZN.length + (S.zmsg ? ' (' + S.zmsg + ')' : '') + ' | font: ' + S.fontName;
  }

  window.addEventListener('keydown', e => {
    if (/INPUT|TEXTAREA/.test((e.target || {}).tagName || '')) return;
    if (e.shiftKey && e.key.toLowerCase() === 'l') { S.glow = !S.glow; applyGlow(); }
    else if (e.shiftKey && e.key.toLowerCase() === 'x') { addZone(); }      // Shift+X = add an exclusion zone at the screen centre
    else if (e.shiftKey && e.key.toLowerCase() === 'z') { undoZone(); }     // Shift+Z = undo the last one
    else if (e.altKey && (e.key === '[' || e.key === ']')) { stepRange(e.key === ']' ? 1 : -1); e.preventDefault(); }   // Alt+[ / Alt+] = ND zoom
  });
  window.B777 = { setFont: (n, c) => { customFont = n || ''; try { localStorage.setItem('b777-font', customFont); } catch (e) { /* ignore */ } pickFont(); if (c) CONDENSE = c; return S.fontName; }, diag, hook, S, NS, set: setOpts, stepRange, getRange: () => (S.auto ? 'auto' : S.range), setRange: r => setOpts({ range: r }),
                  rescanNav: () => { navScanAt = 0; scanNav(); return S.navPath; }, glowParts: a => { glowNames = a; applyGlow(); }, zoneAdd: addZone, zoneScale: scaleLast, zoneUndo: undoZone, zoneClear: clearZones, zones: () => ZN.map(z => z.slice()),
                  parts: () => { const inst = geofs.aircraft.instance, r = Object.keys(inst.parts || {}).filter(k => { const p = inst.parts[k]; return p && p['3dmodel'] && p['3dmodel']._model; }); const g = cockpitModels().map(x => x.name); console.table(r.map(k => ({ part: k, glowing: g.indexOf(k) !== -1 }))); return r; }, _draw: { nd: drawND, eicas: drawEICAS } };

  /* -------------------------------------------------------------- start */
  let tries = 0, started = false;
  const t = setInterval(() => {
    tries++;
    if (window.geofs && geofs.aircraft && geofs.aircraft.instance && window.instruments && instruments.renderers && document.body) {
      loadFont(); if (tries % 10 === 1) pickFont(); buildPanel(); patch(); applyGlow(); hookZones(); updateHalo(); status();
      if (!started) { started = true; log('loaded v0.7.0, geofs.version', geofs.version); }
    }
    if (tries > 7200) clearInterval(t);
  }, 500);
})();
} catch (e) { console.error('[GeoFS Suite] 777 ND + EICAS module failed', e); }
}
gfsLaunch('EICAS', GFS_CONFIG.eicas, gfsStartEicas, function () { return !!window.B777; });

// ==================== MODULE: FMC ====================
function gfsStartFmc() {
try {
(function () {
'use strict';

['geofs-fmc-container', 'geofs-fmc-tab', 'geofs-fmc-style', 'fmc-ov', 'geofs-fmc-help'].forEach(function (id) {
    const e = document.getElementById(id);
    if (e) e.remove();
});
Array.prototype.slice.call(document.querySelectorAll('.fmc-ovh,.fmc-ov')).forEach(function (e) { e.remove(); });

const $ = function (id) { return document.getElementById(id); };

// ------------------------------------------------------------------ CSS
const style = document.createElement('style');
style.id = 'geofs-fmc-style';
style.textContent = `
#geofs-fmc-container{position:fixed;left:20px;top:60px;z-index:999999;display:none;width:290px;height:510px;
    transform-origin:0 0;user-select:none;cursor:move;border-radius:12px;box-shadow:0 14px 40px rgba(0,0,0,.85);
    background:linear-gradient(180deg,rgba(255,255,255,.08),rgba(0,0,0,.17)),var(--bg,#575b5f);border:4px solid var(--bd,#26282a);box-sizing:border-box;
    font-family:var(--fmc-ui-font,Arial,Helvetica,sans-serif)}
#fmc-screen{position:absolute;left:36px;top:14px;width:218px;height:232px;box-sizing:border-box;background:#000;
    border:4px solid var(--sbd,#14161a);border-radius:6px;box-shadow:inset 0 0 12px #000,0 0 0 2px var(--sbd2,#3a3f44);overflow:hidden;
    padding:2px 3px;cursor:default}
.fmcs{font-family:var(--fmc-mono-font,Consolas,'Lucida Console',monospace);font-weight:600;color:var(--scr,#fff);font-variant-numeric:tabular-nums;letter-spacing:.15px}
.fmcs .ttl{height:22px;line-height:22px;text-align:center;font-size:14px;position:relative;white-space:pre}
.fmcs .ttl i{position:absolute;right:0;top:0;font-style:normal;font-size:12px}
.fmcs .lb,.fmcs .dt{display:flex;justify-content:space-between;white-space:pre}
.fmcs .lb{height:11px;line-height:11px;font-size:9px;color:#d8d8d8;padding:0 2px}
.fmcs .dt{height:17px;line-height:17px;font-size:14px}
.fmcs .dt span:nth-child(2),.fmcs .lb span:nth-child(2){flex:1;text-align:center}
.fmcs .scr{position:absolute;left:3px;right:3px;bottom:2px;height:22px;line-height:22px;font-size:14px;white-space:pre;overflow:hidden}
.fmcs .g{color:#ffffff}.fmcs .m{color:#ff5cf0}.fmcs .c{color:#4fe3ff}.fmcs .a{color:#ffb340}.fmcs .r{color:#ff6a5a}.fmcs .p{color:#d36bff}
.fmc-lsk{position:absolute;width:20px;height:12px;border-radius:3px;cursor:pointer;
    background:linear-gradient(var(--k1,#3a3d41),var(--k3,#16171a));border:1px solid #050505;box-shadow:inset 0 1px 1px rgba(255,255,255,.25),0 2px 3px rgba(0,0,0,.6)}
.fmc-lsk:active{transform:translateY(1px)}
.fmc-k{position:absolute;box-sizing:border-box;border-radius:4px;cursor:pointer;color:var(--kt,#f2f2f2);font-family:var(--fmc-ui-font,Arial,Helvetica,sans-serif);font-weight:700;text-align:center;
    display:flex;align-items:center;justify-content:center;line-height:1.05;
    background:linear-gradient(var(--k1,#3b3e42),var(--k2,#17181a) 70%,var(--k3,#0e0e0f));border:1px solid #050505;
    box-shadow:inset 0 1px 1px rgba(255,255,255,.28),0 2px 3px rgba(0,0,0,.65)}
.fmc-k:active{transform:translateY(1px);filter:brightness(.8)}
.fmc-k.fn{font-size:9px;width:40px;height:24px;letter-spacing:.25px}
.fmc-k.pd{font-size:12px;width:30px;height:20px;background:linear-gradient(var(--p1,#e6e6e2),var(--p2,#aaaaa5) 70%,var(--p3,#8c8c88));color:var(--pt,#111);
    box-shadow:inset 0 1px 1px #fff,0 2px 3px rgba(0,0,0,.65)}
.fmc-k.pd.dk{background:linear-gradient(var(--k1,#3b3e42),var(--k2,#17181a) 70%,var(--k3,#0e0e0f));color:var(--kt,#f2f2f2)}
.fmc-k .lamp{position:absolute;left:6px;top:3px;width:14px;height:4px;border-radius:1px;background:#3a2a10}
.fmc-k.on .lamp{background:#ffbf3a;box-shadow:0 0 8px 2px rgba(255,180,40,.8)}
#fmc-label{position:absolute;left:0;right:0;bottom:3px;text-align:center;font-size:8px;color:var(--lt,#c8ccd0);letter-spacing:1px;pointer-events:none}
.fmc-toggle-tab{background:var(--tbg,#26282a);color:var(--ttx,#f3f3f3);border:1px solid var(--tbd,#575b5f);padding:0 14px;margin:0 3px;
    border-radius:4px;cursor:pointer;font-family:var(--fmc-ui-font,Arial,Helvetica,sans-serif);font-weight:700;font-size:12px;letter-spacing:.35px;
    height:30px;line-height:28px;min-width:0;text-transform:none;vertical-align:middle;transition:background .4s,border-color .4s}
.fmc-toggle-tab.floating{position:fixed;bottom:0;left:calc(50% + 84px);z-index:999998;
    height:auto;line-height:normal;padding:6px 18px;border-radius:6px 6px 0 0;border-bottom:none;margin:0;
    box-shadow:0 -4px 10px rgba(0,0,0,.5)}
#fmc-ov-unused{display:none}
.fmc-ov{position:fixed;left:0;top:0;width:218px;height:232px;transform-origin:0 0;z-index:999990;display:none;background:#000;overflow:hidden;border-radius:4px;user-select:none}
.fmc-ov-in{position:absolute;left:0;top:0;right:0;bottom:0;box-sizing:border-box;padding:2px 3px;overflow:hidden}
.fmc-ov-hit{position:absolute;left:0;top:0;right:0;bottom:0;cursor:pointer;z-index:5}
.fmc-ovh{position:fixed;width:22px;height:22px;box-sizing:border-box;border-radius:50%;background:#4dff6a;color:#000;border:2px solid #000;
    font:bold 12px Arial;display:none;align-items:center;justify-content:center;cursor:move;z-index:999995;user-select:none}
#geofs-fmc-help{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:410px;max-width:92vw;max-height:82vh;overflow:auto;
    z-index:1000001;display:none;background:rgba(10,12,15,.97);color:#fff;border:1px solid rgba(255,255,255,.25);border-radius:12px;
    padding:16px 18px;font-family:var(--fmc-ui-font,Arial,sans-serif);font-size:13px;line-height:1.5;box-shadow:0 10px 40px rgba(0,0,0,.7)}
#geofs-fmc-help h3{margin:0;font-size:16px}
#geofs-fmc-help .fmc-hb{background:#20252b;color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:7px;padding:7px 14px;font:600 13px Arial;cursor:pointer;margin:4px 4px 0 0}
#geofs-fmc-help .fmc-hb:hover{background:#2f3740}
#geofs-fmc-help .fmc-hb.g{background:#1f9d55;border-color:#7de2a8}
#geofs-fmc-help input{width:100%;box-sizing:border-box;margin:3px 0 8px;padding:7px;border-radius:6px;border:1px solid #556;background:#0b0d10;color:#fff;font:14px 'Courier New',monospace;text-transform:uppercase}
#geofs-fmc-help .note{background:#1a2a1d;border-left:3px solid #4dff6a;padding:6px 9px;margin:8px 0;border-radius:4px}
#geofs-fmc-help code{background:#222a33;padding:1px 5px;border-radius:4px}

/* Flight-deck hardware finish: aircraft-specific, while keeping the FMC layout intact. */
#geofs-fmc-container{isolation:isolate;overflow:hidden;}
#geofs-fmc-container:before{content:"";position:absolute;inset:0 0 auto;height:5px;z-index:0;pointer-events:none;background:linear-gradient(90deg,rgba(255,255,255,.18),rgba(255,255,255,0) 35%,rgba(0,0,0,.22));}
#geofs-fmc-container:after{content:"";position:absolute;left:4px;right:4px;top:4px;bottom:4px;border:1px solid rgba(255,255,255,.08);border-radius:8px;pointer-events:none;z-index:0;}
#geofs-fmc-container #fmc-screen{z-index:1;}
#geofs-fmc-container .fmc-k,#geofs-fmc-container .fmc-lsk,#geofs-fmc-container #fmc-label{z-index:1;}
#geofs-fmc-container[data-fmc-profile="BOEING"]{background:linear-gradient(145deg,#45494d 0%,#292d31 48%,#171a1d 100%);border:4px solid #101316;box-shadow:inset 0 1px 0 rgba(255,255,255,.22),inset 0 -3px 8px rgba(0,0,0,.55),0 14px 40px rgba(0,0,0,.85);}
#geofs-fmc-container[data-fmc-profile="BOEING"] #fmc-screen{background:#050906;border:5px solid #111719;border-radius:2px;box-shadow:inset 0 0 18px rgba(0,0,0,.95),0 0 0 1px #666b6c,0 2px 5px #000;}
#geofs-fmc-container[data-fmc-profile="BOEING"] .fmc-k.fn{border-radius:2px;background:linear-gradient(#51565a,#25292c 58%,#111416);border-color:#090b0c;box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 2px 2px rgba(0,0,0,.75);letter-spacing:.15px;}
#geofs-fmc-container[data-fmc-profile="BOEING"] .fmc-k.pd{border-radius:2px;background:linear-gradient(#d6d7d3,#929894 70%,#626967);border-color:#252a2b;box-shadow:inset 0 1px 0 #fff,0 2px 2px #000;}
#geofs-fmc-container[data-fmc-profile="BOEING"] .fmc-k.pd.dk{background:linear-gradient(#555b5f,#262b2e 65%,#111416);}
#geofs-fmc-container[data-fmc-profile="BOEING"] .fmc-lsk{border-radius:1px;background:linear-gradient(#555b5e,#171b1d);border:1px solid #090c0d;}
#geofs-fmc-container[data-fmc-profile="BOEING"] #fmc-label{color:#b8c0bf;letter-spacing:1.25px;text-shadow:0 1px 2px #000;}
#geofs-fmc-container[data-fmc-profile="AIRBUS"]{background:linear-gradient(145deg,#59636b 0%,#343d45 50%,#20272d 100%);border:4px solid #1a2228;border-radius:14px;box-shadow:inset 0 1px 0 rgba(255,255,255,.24),inset 0 -3px 8px rgba(0,0,0,.48),0 14px 40px rgba(0,0,0,.85);}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] #fmc-screen{background:#020706;border:4px solid #18252a;border-radius:5px;box-shadow:inset 0 0 16px #000,0 0 0 1px #718087,0 2px 5px #000;}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] .fmc-k.fn{border-radius:5px;background:linear-gradient(#65717a,#35414a 60%,#202a31);border:1px solid #111a20;box-shadow:inset 0 1px 0 rgba(255,255,255,.24),0 2px 3px rgba(0,0,0,.65);font-weight:650;}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] .fmc-k.pd{border-radius:5px;background:linear-gradient(#e1e5e4,#aab5b6 68%,#7b898d);border:1px solid #28343a;box-shadow:inset 0 1px 0 #fff,0 2px 3px rgba(0,0,0,.6);}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] .fmc-k.pd.dk{background:linear-gradient(#697780,#3b4851 65%,#222d34);}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] .fmc-lsk{border-radius:3px;background:linear-gradient(#718087,#26333a);border:1px solid #111a20;}
#geofs-fmc-container[data-fmc-profile="AIRBUS"] #fmc-label{color:#d1dce0;letter-spacing:.8px;text-shadow:0 1px 2px #000;}
.fmc-ov[data-fmc-profile="BOEING"]{border:3px solid #111719;border-radius:2px;box-shadow:0 0 0 1px #697174,0 2px 8px rgba(0,0,0,.75);}
.fmc-ov[data-fmc-profile="AIRBUS"]{border:3px solid #18252a;border-radius:5px;box-shadow:0 0 0 1px #718087,0 2px 8px rgba(0,0,0,.75);}
`;
document.head.appendChild(style);

// ------------------------------------------------------------------ DOM
const container = document.createElement('div');
container.id = 'geofs-fmc-container';
document.body.appendChild(container);

// toggle button: docked into the GeoFS bottom bar (falls back to a floating tab)
const tab = document.createElement('button');
tab.id = 'geofs-fmc-tab';
tab.className = 'mdl-button mdl-js-button geofs-f-standard-ui fmc-toggle-tab';
tab.textContent = '🖥️ FMC';
tab.addEventListener('click', function () { tab.blur(); });
function dockTab() {
    const bar = document.querySelector('.geofs-ui-bottom');
    if (bar) {
        if (tab.parentNode !== bar) {
            const m = $('geofs-mcp-tab');
            if (m && m.parentNode === bar) m.after(tab); else bar.appendChild(tab);
        }
        tab.classList.remove('floating');
    } else {
        if (!tab.parentNode) document.body.appendChild(tab);
        tab.classList.add('floating');
    }
}
dockTab();
setInterval(dockTab, 2000);   // re-dock if GeoFS rebuilds its bar

let scale = 1, placed = false;
function applyScale() { container.style.transform = 'scale(' + scale + ')'; }
applyScale();

tab.addEventListener('click', function () {
    const show = container.style.display !== 'block';
    container.style.display = show ? 'block' : 'none';
    if (show && !placed) {
        placed = true;
        container.style.left = Math.max(10, window.innerWidth - 330) + 'px';
        container.style.top = Math.max(10, window.innerHeight - 560) + 'px';
    }
    if (show) render();
    if (show && !helpSeen()) { st.msg = 'NEW? MENU > HELP / TUTORIAL'; render(); }
});

function helpSeen() { try { return localStorage.getItem('geofs-fmc-help-seen') === '1'; } catch (e) { return true; } }
// ---- screen, LSKs, keys
let html = '<div id="fmc-screen" class="fmcs"></div>';
for (let i = 0; i < 6; i++) {
    const y = 18 + 2 + 22 + i * 28 + 11 + 8 - 6;      // aligned with the data line of row i
    html += '<div class="fmc-lsk" data-s="L" data-i="' + i + '" style="left:10px;top:' + y + 'px"></div>';
    html += '<div class="fmc-lsk" data-s="R" data-i="' + i + '" style="left:260px;top:' + y + 'px"></div>';
}
const FN = [
    [['INIT<br>REF', 'INITREF'], ['RTE', 'RTE'], ['DEP<br>ARR', 'DEPARR'], ['ATC', 'ATC'], ['VNAV', 'VNAV']],
    [['FIX', 'FIX'], ['LEGS', 'LEGS'], ['HOLD', 'HOLD'], ['FMC<br>COMM', 'COMM'], ['PROG', 'PROG'], ['EXEC', 'EXEC']],
    [['MENU', 'MENU'], ['N1<br>LIMIT', 'N1'], ['PREV<br>PAGE', 'PREV'], ['NEXT<br>PAGE', 'NEXT'], ['MAP', 'MAP']]
];
FN.forEach(function (r, ri) {
    r.forEach(function (k, ci) {
        html += '<div class="fmc-k fn" data-k="' + k[1] + '" style="left:' + (14 + ci * 45) + 'px;top:' + (264 + ri * 29) + 'px">' +
            k[0] + (k[1] === 'EXEC' ? '<i class="lamp" id="fmc-exec-lamp"></i>' : '') + '</div>';
    });
});
const PAD = [
    ['1', '2', '3', 'A', 'B', 'C', 'D', 'E'],
    ['4', '5', '6', 'F', 'G', 'H', 'I', 'J'],
    ['7', '8', '9', 'K', 'L', 'M', 'N', 'O'],
    ['.', '0', '+/-', 'P', 'Q', 'R', 'S', 'T'],
    ['', '', '', 'U', 'V', 'W', 'X', 'Y'],
    ['', '', '', 'Z', 'SP', 'DEL', '/', 'CLR']
];
PAD.forEach(function (r, ri) {
    r.forEach(function (k, ci) {
        if (!k) return;
        const dk = (ci < 3 || k === 'SP' || k === 'DEL' || k === 'CLR' || k === '/') ? ' dk' : '';
        html += '<div class="fmc-k pd' + dk + '" data-k="' + k + '" style="left:' + (14 + ci * 33.5) + 'px;top:' + (362 + ri * 23) + 'px">' + k + '</div>';
    });
});
html += '<div id="fmc-label">FMC · hover + type · Alt+wheel = resize</div>';
container.innerHTML = html;
const screen = $('fmc-screen');

// ------------------------------------------------------------------ per-aircraft colours
function shade(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const tt = f < 0 ? 0 : 255, pp = Math.abs(f);
    r = Math.round(r + (tt - r) * pp); g = Math.round(g + (tt - g) * pp); b = Math.round(b + (tt - b) * pp);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}
// same colours as the MCP PANEL: bg = housing, bd = housing edge, k1/k2 = knob colours (used for the letter/number keys)
const FTH = {
    AIRBUS:         { bg: '#4f5c67', bd: '#23292e', k1: '#cfd3d8', k2: '#7a8189' },
    AIRBUS350:      { bg: '#4a5a72', bd: '#1b2230', k1: '#f6f1dd', k2: '#bcb59d' },
    BOEING_NG:      { bg: '#575b5f', bd: '#26282a', k1: '#a7a9ab', k2: '#5a5d60' },
    BOEING_WIDE:    { bg: '#8c877b', bd: '#2f2c27', k1: '#f2ecd8', k2: '#a8a08a' },
    BOEING_BROWN:   { bg: '#6d5a4a', bd: '#2a2018', k1: '#f1ebd8', k2: '#a69e88' },
    BOEING_TAN:     { bg: '#a48d79', bd: '#3b3025', k1: '#f4eedb', k2: '#aba38c' },
    BOEING_CLASSIC: { bg: '#6a7463', bd: '#2a2f26', k1: '#a3ab9b', k2: '#575f50' },
    MD_DC:          { bg: '#6a665c', bd: '#2b2926', k1: '#a8a49a', k2: '#59564e' },
    MD11:           { bg: '#555c62', bd: '#202427', k1: '#e3e6ea', k2: '#80878f' },
    CONCORDE:       { bg: '#30363b', bd: '#08080a', k1: '#6e6e70', k2: '#2c2c2e' },
    ANTONOV:        { bg: '#161b1e', bd: '#050607', k1: '#6a7075', k2: '#1a1d20' },
    TU144:          { bg: '#1f9fae', bd: '#0b4650', k1: '#5a5d60', k2: '#141516' },
    SOVIET_TEAL:    { bg: '#8fb2a6', bd: '#3a554d', k1: '#aab8b3', k2: '#55635e' },
    SOVIET_FIGHTER: { bg: '#5b8e93', bd: '#243d41', k1: '#9bb7ba', k2: '#4a6568' },
    MIL_DARK:       { bg: '#33383e', bd: '#141619', k1: '#7d838a', k2: '#3c4147' },
    MIL_BLACK:      { bg: '#1f2124', bd: '#09090a', k1: '#686e73', k2: '#2a2d30' },
    HELI:           { bg: '#3b4045', bd: '#1a1d20', k1: '#80868c', k2: '#40454a' },
    GA_TAN:         { bg: '#8d7e69', bd: '#3a3226', k1: '#b3a794', k2: '#6a5e4d' },
    GA_GLASS:       { bg: '#2a2d32', bd: '#0e1013', k1: '#767b82', k2: '#363a3f' },
    REGIONAL_GREY:  { bg: '#5b646c', bd: '#292e33', k1: '#9ca3a9', k2: '#4f565c' },
    EMBRAER:        { bg: '#3d474f', bd: '#191f24', k1: '#8b949a', k2: '#444c52' }
};
FTH.DEFAULT = FTH.BOEING_NG;

const FTH_RULES = [
    [/\btu[- ]?144|concordski/, 'TU144'],
    [/\ban[- ]?(124|225)\b|ruslan|mriya/, 'ANTONOV'],
    [/concorde/, 'CONCORDE'],
    [/\ban[- ]?(12[0-9]|22[0-9]|7[0-9]|2|3|26|32|148)\b|antonov|ilyushin|\bil[- ]?\d|tupolev|\btu[- ]?\d|\byak[- ]?\d/, 'SOVIET_TEAL'],
    [/\bsu[- ]?\d|sukhoi|\bmig[- ]?\d/, 'SOVIET_FIGHTER'],
    [/a350|a35k|a359|a351/, 'AIRBUS350'],
    [/a220|a318|a319|a320|a321|a330|a340|a350|a380|a400|airbus|\bbd-500/, 'AIRBUS'],
    [/747-?8|777|787|dreamliner/, 'BOEING_WIDE'],
    [/737-?(100|200)|727|720|707|\bdc-?[89]\b|\bmd-?8\d/, 'BOEING_CLASSIC'],
    [/757|767/, 'BOEING_TAN'],
    [/747/, 'BOEING_BROWN'],
    [/737|boeing|\b7[0-9]7\b/, 'BOEING_NG'],
    [/\bmd-?11/, 'MD11'],
    [/\bdc-?10|\bmd-?1[0-9]|\bmd-?9/, 'MD_DC'],
    [/\bf-?14\b|\bf-?22\b|\bf-?35\b|\bsr-?71\b|\bb-?2\b|rafale|\bf-?117\b|\bf-?4\b|harrier|tornado|gripen|typhoon|eurofighter/, 'MIL_BLACK'],
    [/\bf-?15\b|\bf-?16\b|f\/a-?18|\bf-?18\b|\ba-?10\b|thunderbolt|mirage|\bhawk\b|\bt-?38\b|\bt-?45\b|\bc-?130\b|\bc-?17\b|\bkc-?\d+|\bb-?52\b|\bb-?1\b/, 'MIL_DARK'],
    [/helicopter|\baw\d|agusta|\bbell\b|\buh-?\d|\bch-?\d|apache|black ?hawk|robinson|\br22\b|\br44\b|eurocopter|\bec-?\d|osprey|\bv-?22\b|\bmi-?\d/, 'HELI'],
    [/embraer|\berj|\be1[79]\d|\be-?jet|\bemb-?1[0-9]{2}|phenom|legacy|praetor/, 'EMBRAER'],
    [/\batr|\bcrj|dash ?8|q400|dhc|saab|fokker|bae ?146|avro|jetstream/, 'REGIONAL_GREY'],
    [/cirrus|diamond|\bda-?\d|beech|bonanza|king ?air|\btbm|pilatus|\bpc-?12|citation|learjet|gulfstream|challenger/, 'GA_GLASS'],
    [/cessna|piper|\bc-?1[0-9]{2}\b|\bpa-?\d|cherokee|warrior|archer|seneca|mooney|aeronca|stearman|champ|taylorcraft|\brobin/, 'GA_TAN']
];

function lum(hex) {
    const n = parseInt(hex.slice(1), 16);
    return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
}
function applyFmcTheme(th, fontProfile) {
    // Local system-font stacks keep the script self-contained (no remote font downloads).
    // These are Boeing/Airbus-inspired UI profiles, not proprietary manufacturer font files.
    const fonts = fontProfile === 'AIRBUS'
        ? {
            ui: '"Segoe UI", "Helvetica Neue", Arial, sans-serif',
            mono: 'Consolas, "Roboto Mono", "Lucida Console", monospace'
        }
        : fontProfile === 'BOEING'
        ? {
            ui: 'Arial, "Helvetica Neue", sans-serif',
            mono: '"Lucida Console", Consolas, monospace'
        }
        : {
            ui: 'system-ui, "Segoe UI", Arial, sans-serif',
            mono: 'Consolas, "Lucida Console", monospace'
        };
    const v = {
        '--fmc-ui-font': fonts.ui, '--fmc-mono-font': fonts.mono,
        '--bg': th.bg, '--bd': th.bd,
        // function keys + LSKs: dark buttons, exactly like the MCP buttons
        '--k1': '#34363a', '--k2': '#151618', '--k3': '#0d0d0e', '--kt': '#f4f4f4',
        // letter/number keys: the MCP knob colours
        '--p1': th.k1, '--p2': shade(th.k1, -0.28), '--p3': th.k2, '--pt': lum(th.k1) > 140 ? '#111111' : '#f4f4f4',
        '--scr': '#ffffff', '--sbd': '#1c1c1c', '--sbd2': th.bd, '--lt': '#f3f3f3',
        '--tbg': th.bd, '--tbd': th.bg, '--ttx': '#f3f3f3'
    };
    Object.keys(v).forEach(function (k) {
        container.style.setProperty(k, v[k]);
        tab.style.setProperty(k, v[k]);
    });
    const deckProfile = fontProfile === 'AIRBUS' ? 'AIRBUS' : fontProfile === 'BOEING' ? 'BOEING' : 'GENERIC';
    container.dataset.fmcProfile = deckProfile;
}
applyFmcTheme(FTH.DEFAULT, 'BOEING');

let curAcId = null;
function updateAircraftTheme() {
    try {
        if (typeof geofs === 'undefined' || !geofs.aircraft || !geofs.aircraft.instance) return;
        const inst = geofs.aircraft.instance;
        const id = inst.id;
        if (id === curAcId) return;
        curAcId = id;
        const name = String((inst.aircraftRecord && inst.aircraftRecord.name) || inst.name || '').toLowerCase();
        let th = FTH.DEFAULT;
        let fontProfile = 'BOEING';
        for (let i = 0; i < FTH_RULES.length; i++) {
            if (FTH_RULES[i][0].test(name)) {
                const themeKey = FTH_RULES[i][1];
                th = FTH[themeKey];
                fontProfile = /^AIRBUS/.test(themeKey) ? 'AIRBUS'
                    : /^BOEING/.test(themeKey) ? 'BOEING' : 'GENERIC';
                break;
            }
        }
        applyFmcTheme(th, fontProfile);
        ovLoad();                       // cockpit overlay corners are saved per aircraft
    } catch (e) {}
}

// ------------------------------------------------------------------ GeoFS helpers
function me() {
    try {
        const l = geofs.aircraft.instance.llaLocation;
        if (l && isFinite(l[0]) && isFinite(l[1])) return { lat: l[0], lon: l[1], alt: l[2] * 3.28084 };
    } catch (e) {}
    return null;
}
function vals() { try { return geofs.animation.values || {}; } catch (e) { return {}; } }
function gsKt() { const v = vals(); return Number(v.groundSpeedKnt) || Number(v.kias) || 0; }
function hdgNow() { const v = vals(); return typeof v.heading360 === 'number' ? v.heading360 : null; }
function acModel() {
    try {
        const a = geofs.aircraft.instance;
        return String((a.aircraftRecord && a.aircraftRecord.name) || a.name || 'UNKNOWN').toUpperCase().slice(0, 14);
    } catch (e) { return 'UNKNOWN'; }
}
const rad = function (d) { return d * Math.PI / 180; };
function distNm(a, b) {
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * 3440.065 * Math.asin(Math.min(1, Math.sqrt(h)));
}
function brgDeg(a, b) {
    const dLon = rad(b.lon - a.lon);
    const y = Math.sin(dLon) * Math.cos(rad(b.lat));
    const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(dLon);
    return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function fmtPos(p) {
    if (!p) return '-----';
    function part(v, pos, neg, w) {
        const a = Math.abs(v), d = Math.floor(a), m = (a - d) * 60;
        return (v >= 0 ? pos : neg) + String(d).padStart(w, '0') + '°' + m.toFixed(1).padStart(4, '0');
    }
    return part(p.lat, 'N', 'S', 2) + ' ' + part(p.lon, 'E', 'W', 3);
}
const pad2 = function (n) { return String(n).padStart(2, '0'); };
function utc(offMin) {
    const d = new Date(Date.now() + (offMin || 0) * 60000);
    return pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + 'Z';
}
function fmtEte(hours) {
    if (!isFinite(hours) || hours < 0) return '-----';
    const m = Math.round(hours * 60);
    return Math.floor(m / 60) + '+' + pad2(m % 60);
}

// ------------------------------------------------------------------ VIEWS + COCKPIT SCREEN OVERLAYS
// Every display (the panel's own screen and each cockpit overlay) is a "view" with its own page / scratchpad / message.
// The view that has the keypad focus keeps those values in st; the other views keep them in their own object.
// Overlays warp the FMC picture onto an aircraft CDU (CSS matrix3d from 4 calibrated corners) and, once calibrated,
// are locked to the cockpit in 3D. They sit on top of the 3D view, so nothing in front of a CDU can hide them.
const VKEYS = ['page', 'sub', 'scratch', 'msg'];
const mainView = { page: 'MENU', sub: 0, scratch: '', msg: '', def: null };
let focus = mainView, hoverView = null, hover = false;
function setFocus(v) {
    if (v === focus) return;
    VKEYS.forEach(function (k) { focus[k] = st[k]; st[k] = v[k]; });
    focus = v; curDef = v.def || null;
}
function inView(v, fn) {
    if (v === focus) return fn();
    VKEYS.forEach(function (k) { const t = st[k]; st[k] = v[k]; v[k] = t; });
    try { return fn(); }
    finally { VKEYS.forEach(function (k) { const t = st[k]; st[k] = v[k]; v[k] = t; }); }
}
function viewPage(v) { return v === focus ? st.page : v.page; }

const OV_W = 218, OV_H = 232, OV_MAX = 4;
const OV_SRC = [[0, 0], [OV_W, 0], [OV_W, OV_H], [0, OV_H]];
const OV_DEF = [[0.45, 0.55], [0.55, 0.55], [0.55, 0.70], [0.45, 0.70]];
const OV_COL = ['#4dff6a', '#4fe3ff', '#ff5cf0', '#ffb340', '#d36bff', '#ff6a5a'];
const ovs = [];
let ovKey = 'DEFAULT', ovDrag = null, ovSel = 0;

function ovCreate(cfg) {
    const k = ovs.length;
    const o = {
        view: { page: 'MENU', sub: 0, scratch: '', msg: '', def: null },
        on: cfg.on !== false, cal: false, cockpitOnly: cfg.cockpitOnly !== false, lock: cfg.lock !== false, hidden: false,
        a: (Array.isArray(cfg.a) && cfg.a.length === 4) ? cfg.a : null,
        h: (Array.isArray(cfg.h) && cfg.h.length === 3) ? cfg.h : null,   // pilot eye position in aircraft coordinates
        c: (Array.isArray(cfg.c) && cfg.c.length === 4) ? cfg.c : OV_DEF.map(function (p) { return [p[0] + 0.06 * (k % 5), p[1]]; }),
        handles: []
    };
    o.box = document.createElement('div');
    o.box.className = 'fmc-ov';
    o.box.style.willChange = 'transform';
    // Match the cockpit CDU overlay to the currently detected aircraft flight-deck profile.
    o.box.dataset.fmcProfile = container.dataset.fmcProfile || 'GENERIC';
    ['--fmc-ui-font', '--fmc-mono-font', '--scr'].forEach(function (prop) {
        const value = getComputedStyle(container).getPropertyValue(prop);
        if (value) o.box.style.setProperty(prop, value);
    });
    o.box.innerHTML = '<div class="fmc-ov-in fmcs"></div><div class="fmc-ov-hit"></div>';
    document.body.appendChild(o.box);
    o.inner = o.box.querySelector('.fmc-ov-in');
    o.hit = o.box.querySelector('.fmc-ov-hit');
    for (let i = 0; i < 4; i++) {
        const h = document.createElement('div');
        h.className = 'fmc-ovh';
        h.style.background = OV_COL[k % OV_COL.length];
        h.textContent = String(i + 1);
        h.title = 'Overlay ' + (k + 1) + ', corner ' + (i + 1);
        h.addEventListener('mousedown', function (e) { e.stopPropagation(); e.preventDefault(); ovDrag = { o: o, i: i }; });
        document.body.appendChild(h);
        o.handles.push(h);
    }
    o.hit.addEventListener('mousedown', function (e) {
        e.stopPropagation(); e.preventDefault();
        if (o.cal) { ovDrag = { o: o, all: true, x: e.clientX, y: e.clientY, c: o.c.map(function (p) { return p.slice(); }) }; return; }
        setFocus(o.view);
        const q = ovLocal(o, e.clientX, e.clientY);
        const r = q ? Math.floor((q[1] - 24) / 28) : -1;      // title = 24px, each row = 28px
        if (!q || q[1] < 24 || r < 0 || r > 5) { render(); return; }
        pressLSK(q[0] < OV_W / 2 ? 'L' : 'R', r);
    });
    o.hit.addEventListener('mouseenter', function () { hover = true; hoverView = o.view; });
    o.hit.addEventListener('mouseleave', function () { hover = false; hoverView = null; });
    return o;
}
function ovRemove(o) {
    if (focus === o.view) setFocus(mainView);
    if (hoverView === o.view) { hoverView = null; hover = false; }
    o.box.remove();
    o.handles.forEach(function (h) { h.remove(); });
    const i = ovs.indexOf(o);
    if (i >= 0) ovs.splice(i, 1);
}
function ovClear() { while (ovs.length) ovRemove(ovs[0]); }

function ovRead() { try { return JSON.parse(localStorage.getItem('geofs-fmc-ov2')) || {}; } catch (e) { return {}; } }
function ovSave() {
    try {
        const all = ovRead();
        all[ovKey] = ovs.map(function (o) { return { c: o.c, on: o.on, cockpitOnly: o.cockpitOnly, lock: o.lock, a: o.a, h: o.h }; });
        localStorage.setItem('geofs-fmc-ov2', JSON.stringify(all));
    } catch (e) {}
}
function ovLoad() {
    ovClear();
    ovKey = acModel();
    let list = ovRead()[ovKey];
    if (!Array.isArray(list)) {
        list = [];
        try {       // v1.4/1.5 stored a single overlay
            const old = JSON.parse(localStorage.getItem('geofs-fmc-ov')) || {};
            if (old[ovKey] && Array.isArray(old[ovKey].c)) list = [old[ovKey]];
        } catch (e) {}
    }
    list.slice(0, OV_MAX).forEach(function (cfg) { ovs.push(ovCreate(cfg)); });
    ovUpdateAll();
}
function ovReset(o) { o.c = OV_DEF.map(function (p) { return [p[0] + 0.06 * (ovs.indexOf(o) % 5), p[1]]; }); o.a = null; o.h = null; }
function inCockpit() {
    try {
        const c = geofs.camera;
        if (c && typeof c.currentModeName === 'string') return /cockpit/i.test(c.currentModeName);
    } catch (e) {}
    return true;     // unknown camera API: always show
}
function ovPx(o) { return o.c.map(function (p) { return [p[0] * window.innerWidth, p[1] * window.innerHeight]; }); }
// projective transform mapping 4 points s -> 4 points d; returns [a,b,c,d,e,f,g,h] or null
function solveH(s, d) {
    const A = [];
    for (let i = 0; i < 4; i++) {
        const x = s[i][0], y = s[i][1], u = d[i][0], v = d[i][1];
        A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
        A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    for (let i = 0; i < 8; i++) {
        let p = i;
        for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
        if (Math.abs(A[p][i]) < 1e-9) return null;
        const t = A[i]; A[i] = A[p]; A[p] = t;
        for (let r = 0; r < 8; r++) {
            if (r === i) continue;
            const f = A[r][i] / A[i][i];
            for (let k = i; k < 9; k++) A[r][k] -= f * A[i][k];
        }
    }
    return A.map(function (r, i) { return r[8] / r[i]; });
}
function ovVisible(o) { return (o.on || o.cal) && (o.cal || (!o.hidden && (!o.cockpitOnly || inCockpit()))); }
function ovUpdate(o) {
    const vis = ovVisible(o);
    o.box.style.display = vis ? 'block' : 'none';
    o.handles.forEach(function (h) { h.style.display = (vis && o.cal) ? 'flex' : 'none'; });
    if (!vis) return;
    const d = ovPx(o), H = solveH(OV_SRC, d);
    if (H) o.box.style.transform = 'matrix3d(' + [H[0], H[3], 0, H[6], H[1], H[4], 0, H[7], 0, 0, 1, 0, H[2], H[5], 0, 1].join(',') + ')';
    o.box.style.opacity = o.cal ? '0.7' : '1';
    o.box.style.outline = o.cal ? '2px dashed ' + OV_COL[ovs.indexOf(o) % OV_COL.length] : 'none';
    o.handles.forEach(function (h, i) { h.style.left = (d[i][0] - 11) + 'px'; h.style.top = (d[i][1] - 11) + 'px'; });
}
function ovUpdateAll() { ovs.forEach(ovUpdate); }

// ---- 3D lock: remember the 4 corners as points on the aircraft, then project them onto the screen every frame
function cesiumScene() {
    try { return (typeof Cesium !== 'undefined' && geofs.api && geofs.api.viewer && geofs.api.viewer.scene) || null; } catch (e) { return null; }
}
function ovMM() {
    try { const m = geofs.aircraft.instance.object3d.model; return (m._model && m._model.modelMatrix) || m.modelMatrix || null; } catch (e) { return null; }
}
function canvasOff(sc) { const r = sc.canvas.getBoundingClientRect(); return [r.left, r.top]; }
// returns how many of the 4 corners were read from the 3D scene (-1 = no Cesium scene / model)
function ovAnchor(o) {
    const sc = cesiumScene(), mm = ovMM();
    if (!sc || !mm) { o.a = null; o.h = null; return -1; }
    try {
        const inv = Cesium.Matrix4.inverseTransformation(mm, new Cesium.Matrix4());
        const off = canvasOff(sc), px = ovPx(o), world = [], depths = [];
        px.forEach(function (p, i) {
            const w = new Cesium.Cartesian2(p[0] - off[0], p[1] - off[1]);
            let pos = null;
            try { if (sc.pickPositionSupported) pos = sc.pickPosition(w); } catch (e) {}
            if (pos && isFinite(pos.x)) {
                const d = Cesium.Cartesian3.distance(pos, sc.camera.positionWC);
                if (d < 5) { world[i] = pos; depths.push(d); }      // a CDU is within a few metres of the pilot
            }
        });
        const avg = depths.length ? depths.reduce(function (a, b) { return a + b; }, 0) / depths.length : 1.0;
        px.forEach(function (p, i) {      // corners the depth buffer could not give: same ray, average depth
            if (world[i]) return;
            const ray = sc.camera.getPickRay(new Cesium.Cartesian2(p[0] - off[0], p[1] - off[1]));
            world[i] = Cesium.Cartesian3.add(ray.origin, Cesium.Cartesian3.multiplyByScalar(ray.direction, avg, new Cesium.Cartesian3()), new Cesium.Cartesian3());
        });
        o.a = world.map(function (w) {
            const l = Cesium.Matrix4.multiplyByPoint(inv, w, new Cesium.Cartesian3());
            return [l.x, l.y, l.z];
        });
        // where the pilot's eye is, in aircraft coordinates (used for the speed-proof lock)
        const hp = Cesium.Matrix4.multiplyByPoint(inv, sc.camera.positionWC, new Cesium.Cartesian3());
        o.h = [hp.x, hp.y, hp.z];
        return depths.length;
    } catch (e) { o.a = null; o.h = null; return -1; }
}
// fast path: only write the transform (no outline/opacity/handle work every frame)
function ovPose(o) {
    const H = solveH(OV_SRC, ovPx(o));
    if (H) o.box.style.transform = 'matrix3d(' + [H[0], H[3], 0, H[6], H[1], H[4], 0, H[7], 0, 0, 1, 0, H[2], H[5], 0, 1].join(',') + ')';
}
function ovTrack(o) {
    if (!o.on || o.cal || !o.lock || !o.a) { if (o.hidden) { o.hidden = false; ovUpdate(o); } return; }
    const sc = cesiumScene(), mm = ovMM();
    if (!sc || !mm) return;
    const cam = sc.camera, off = canvasOff(sc), out = [];
    // Speed-proof mode: use only the aircraft's ROTATION relative to the camera, so the aircraft's
    // movement through the world (metres per frame at high speed) can never push the overlay off the CDU.
    const P = o.h ? cam.frustum.projectionMatrix : null;
    const cw = sc.canvas.clientWidth, ch = sc.canvas.clientHeight;
    const rel = !!(P && cw && ch);
    for (let i = 0; i < 4; i++) {
        const a = o.a[i];
        let x, y;
        if (rel) {
            const r = Cesium.Matrix4.multiplyByPointAsVector(mm, new Cesium.Cartesian3(a[0] - o.h[0], a[1] - o.h[1], a[2] - o.h[2]), new Cesium.Cartesian3());
            const cl = Cesium.Matrix4.multiplyByVector(P, new Cesium.Cartesian4(
                Cesium.Cartesian3.dot(r, cam.rightWC), Cesium.Cartesian3.dot(r, cam.upWC), -Cesium.Cartesian3.dot(r, cam.directionWC), 1), new Cesium.Cartesian4());
            if (!(cl.w > 0)) { if (!o.hidden) { o.hidden = true; ovUpdate(o); } return; }     // behind the camera
            x = (cl.x / cl.w * 0.5 + 0.5) * cw;
            y = (1 - (cl.y / cl.w * 0.5 + 0.5)) * ch;
        } else {          // older saved overlay without an eye position: previous method
            const w = Cesium.Matrix4.multiplyByPoint(mm, new Cesium.Cartesian3(a[0], a[1], a[2]), new Cesium.Cartesian3());
            const q = sc.cartesianToCanvasCoordinates(w, new Cesium.Cartesian2());
            if (!q) { if (!o.hidden) { o.hidden = true; ovUpdate(o); } return; }
            x = q.x; y = q.y;
        }
        out.push([(x + off[0]) / window.innerWidth, (y + off[1]) / window.innerHeight]);
    }
    o.hidden = false;
    o.c = out;
    if (o.box.style.display === 'none') ovUpdate(o); else ovPose(o);
}
// screen point -> position on that overlay's FMC picture (0..218 / 0..232)
function ovLocal(o, cx, cy) {
    const H = solveH(ovPx(o), OV_SRC);
    if (!H) return null;
    const w = H[6] * cx + H[7] * cy + 1;
    return [(H[0] * cx + H[1] * cy + H[2]) / w, (H[3] * cx + H[4] * cy + H[5]) / w];
}
function ovToggleCal(o) {
    o.cal = !o.cal;
    if (o.cal) { o.on = true; err('DRAG DOTS 1-4 ONTO CDU'); }
    else {
        const n = ovAnchor(o);
        err(n < 0 ? 'LOCK FAILED - NO 3D DATA' : n === 4 ? 'LOCKED TO COCKPIT' : 'LOCKED (' + n + '/4 PICKED)');
        ovSave();
    }
    ovUpdate(o);
}
window.addEventListener('mousemove', function (e) {
    if (!ovDrag) return;
    const o = ovDrag.o, W = window.innerWidth, H = window.innerHeight;
    if (ovDrag.all) {
        const dx = (e.clientX - ovDrag.x) / W, dy = (e.clientY - ovDrag.y) / H;
        o.c = ovDrag.c.map(function (p) { return [p[0] + dx, p[1] + dy]; });
    } else {
        o.c[ovDrag.i] = [Math.min(1, Math.max(0, e.clientX / W)), Math.min(1, Math.max(0, e.clientY / H))];
    }
    ovUpdate(o);
});
window.addEventListener('mouseup', function () { if (ovDrag) { ovDrag = null; ovSave(); } });
window.addEventListener('resize', ovUpdateAll);
ovLoad();

// ------------------------------------------------------------------ user-made waypoints (type  NAME/lat/lon  in the scratchpad)
let userFix = {};
try { userFix = JSON.parse(localStorage.getItem('geofs-fmc-userfix')) || {}; } catch (e) {}
function saveFix() { try { localStorage.setItem('geofs-fmc-userfix', JSON.stringify(userFix)); } catch (e) {} }
let wptN = 0;
const tmpFix = {};      // points that came from a flight plan loaded in GeoFS (not saved)
const validLL = function (f) { return Math.abs(f.lat) <= 90 && Math.abs(f.lon) <= 180; };

const BUILTIN_APT = {ENGM:[60.1939,11.1004],ENBR:[60.2934,5.2181],ENZV:[58.8767,5.6378],ENVA:[63.4578,10.924],ENTC:[69.6833,18.9189],ENBO:[67.2692,14.3653],ENHD:[59.3453,5.2086],ENKB:[63.1118,7.8245],ENAL:[62.56,6.11],ENTO:[59.1867,10.2586],ENRY:[59.3789,10.7855],ENCN:[58.2042,8.0854],ENSB:[78.2461,15.4656],ENEV:[68.4913,16.6781],ENSO:[59.7919,5.3408],ENFL:[61.5836,5.0247],ENML:[62.7447,7.2625],ENLK:[68.1526,13.6094],ENAT:[69.9761,23.3717],ENKR:[69.7258,29.8913],ENDU:[69.0558,18.5404],ENLI:[58.0997,6.626],ENBN:[65.4611,12.2175],EGLL:[51.4706,-0.4619],EGKK:[51.1481,-0.1903],EGCC:[53.3537,-2.275],EHAM:[52.3086,4.7639],EDDF:[50.0333,8.5706],EDDM:[48.3538,11.7861],LFPG:[49.0097,2.5479],LEMD:[40.4719,-3.5626],LEBL:[41.2971,2.0785],LIRF:[41.8003,12.2389],LSZH:[47.4647,8.5492],LOWW:[48.1103,16.5697],EKCH:[55.618,12.656],ESSA:[59.6519,17.9186],EFHK:[60.3172,24.9633],BIKF:[63.985,-22.6056],EIDW:[53.4213,-6.2701],EBBR:[50.9014,4.4844],LPPT:[38.7813,-9.1359],LTFM:[41.2753,28.7519],UUEE:[55.9726,37.4146],OMDB:[25.2528,55.3644],OTHH:[25.2731,51.6081],VHHH:[22.308,113.9185],RJTT:[35.5523,139.7798],RJAA:[35.7647,140.3864],RKSI:[37.4602,126.4407],WSSS:[1.3644,103.9915],YSSY:[-33.9461,151.1772],NZAA:[-37.0082,174.785],KJFK:[40.6398,-73.7789],KLAX:[33.9425,-118.4081],KSFO:[37.619,-122.375],KORD:[41.9786,-87.9048],KATL:[33.6367,-84.4281],KDFW:[32.8968,-97.038],KMIA:[25.7959,-80.287],KSEA:[47.4502,-122.3088],KBOS:[42.3643,-71.0052],KLAS:[36.084,-115.1537],KDEN:[39.8561,-104.6737],CYYZ:[43.6777,-79.6248],SBGR:[-23.4356,-46.4731],FAOR:[-26.1392,28.246],HECA:[30.1219,31.4056]};
let aptCache = null, aptCacheT = 0;
function allAirports() {
    const out = [], seen = {};
    function add(id, la, lo) {
        id = String(id).toUpperCase(); la = Number(la); lo = Number(lo);
        if (seen[id] || !/^[A-Z0-9]{3,4}$/.test(id) || !isFinite(la) || !isFinite(lo)) return;
        seen[id] = 1; out.push({ id: id, lat: la, lon: lo });
    }
    try {
        const ap = geofs.mainAirportList;
        if (Array.isArray(ap)) ap.forEach(function (a) { if (Array.isArray(a)) add(a[0], a[1], a[2]); else if (a && a.icao) add(a.icao, a.lat, a.lon); });
        else if (ap) Object.keys(ap).forEach(function (k) {
            const v = ap[k];
            if (Array.isArray(v)) add(k, v[0], v[1]); else if (v && isFinite(v.lat)) add(k, v.lat, v.lon !== undefined ? v.lon : v.lng);
        });
    } catch (e) {}
    Object.keys(BUILTIN_APT).forEach(function (k) { add(k, BUILTIN_APT[k][0], BUILTIN_APT[k][1]); });
    return out;
}
function aptIndex() {
    const now = Date.now();
    if (!aptCache || now - aptCacheT > 30000) {
        aptCache = {}; aptCacheT = now;
        allAirports().forEach(function (a) { aptCache[a.id] = a; });
    }
    return aptCache;
}

function lookupFix(raw) {
    const s = String(raw).toUpperCase().trim();
    let m;
    if (!s) return null;
    if (userFix[s]) return userFix[s];
    if (tmpFix[s]) return tmpFix[s];
    if ((m = s.match(/^([A-Z0-9]{2,6})\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/))) {
        const f = { id: m[1], lat: +m[2], lon: +m[3] };
        if (validLL(f)) { userFix[f.id] = f; saveFix(); return f; }
        return null;
    }
    if ((m = s.match(/^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/))) {
        const f = { id: 'WPT' + pad2(++wptN), lat: +m[1], lon: +m[2] };
        if (validLL(f)) { userFix[f.id] = f; saveFix(); return f; }
        return null;
    }
    try {
        const ap = geofs.mainAirportList;
        if (ap) {
            if (Array.isArray(ap)) {
                for (let i = 0; i < ap.length; i++) {
                    const a = ap[i];
                    if (Array.isArray(a) && String(a[0]).toUpperCase() === s && isFinite(a[1]) && isFinite(a[2])) return { id: s, lat: +a[1], lon: +a[2] };
                }
            } else if (ap[s] && isFinite(ap[s][0]) && isFinite(ap[s][1])) {
                return { id: s, lat: +ap[s][0], lon: +ap[s][1] };
            }
        }
    } catch (e) {}
    try {
        const nv = geofs.nav && geofs.nav.navaids;
        if (nv) {
            const list = Array.isArray(nv) ? nv : Object.values(nv);
            for (let i = 0; i < list.length; i++) {
                const n = list[i];
                if (!n) continue;
                const id = String(n.id || n.ident || n.icao || n.name || '').toUpperCase();
                const la = Number(n.lat !== undefined ? n.lat : n.latitude), lo = Number(n.lon !== undefined ? n.lon : (n.lng !== undefined ? n.lng : n.longitude));
                if (id === s && isFinite(la) && isFinite(lo)) return { id: s, lat: la, lon: lo };
            }
        }
    } catch (e) {}
    const apx = aptIndex()[s];
    if (apx) return apx;
    return null;
}

// ------------------------------------------------------------------ state
const st = {
    page: 'MENU', sub: 0, scratch: '', msg: '', exec: false, active: false, na: '',
    origin: '', dest: '', flt: '', coRte: '', route: [],
    refApt: '', gate: '', irs: null,
    dep: { rwy: '', sid: '' }, arr: { star: '', appr: '', rwy: '' },
    zfw: 0, fuel: 0, resv: 0, ci: '', crz: 0,
    flaps: 0, v1: 0, vr: 0, v2: 0, derate: 0, appFlaps: 30, vrefMan: {}, vappMan: {}, windAdd: 5,
    clbSpd: 280, crzMach: 0.78, desSpd: 280, fixId: '', mapRange: 0, show3d: true
};

const BOX = '□□□□', DASH = '-----';
function row(ll, l, rl, r, o) {
    return Object.assign({ ll: ll || '', l: l || '', rl: rl || '', r: r || '', c: '', lc: '', rc: '', cc: '' }, o || {});
}
const blank = function () { return row(); };
function fill(rows) { while (rows.length < 6) rows.push(blank()); return rows; }
function err(m) { st.msg = m; }
function go(p, sub) { st.page = p; st.sub = sub || 0; render(); }

const parseAlt = function (s) {
    s = String(s).toUpperCase().trim();
    let m;
    if ((m = s.match(/^FL(\d{2,3})$/))) return +m[1] * 100;
    if (/^\d+$/.test(s)) { const n = +s; if (n <= 600) return n * 100; if (n <= 60000) return n; }
    return null;
};
const fmtAlt = function (a) { return !a ? '' : (a >= 18000 ? 'FL' + String(Math.round(a / 100)).padStart(3, '0') : String(a)); };
const parseWt = function (s) {
    if (!/^\d+(\.\d+)?$/.test(s)) return null;
    let n = +s; if (n < 1000) n *= 1000;
    return (n >= 5000 && n <= 500000) ? Math.round(n) : null;
};
const fmtWt = function (w) { return w ? (w / 1000).toFixed(1) : ''; };
const gwNow = function () { return (st.zfw && st.fuel) ? st.zfw + st.fuel : 0; };

// generic scratchpad field: empty scratch = copy value into scratch, DELETE = clear, else validate + store
function edit(get, set, val, ex) {
    return function () {
        const s = st.scratch;
        if (!s) { const v = get(); if (v) st.scratch = String(v); return; }
        if (s === 'DELETE') { set(null); st.scratch = ''; if (ex) st.exec = true; return; }
        const r = val ? val(s) : s;
        if (r === null || r === undefined) return err('INVALID ENTRY');
        set(r); st.scratch = ''; if (ex) st.exec = true;
    };
}

// ------------------------------------------------------------------ navigation maths
function nextIdx() {
    const R = st.route, p = me();
    if (!R.length || !p) return 0;
    let best = 0, bd = Infinity;
    R.forEach(function (w, i) { const d = distNm(p, w); if (d < bd) { bd = d; best = i; } });
    return bd < 1.5 ? best + 1 : best;
}
function resolveDest() { return st.dest ? lookupFix(st.dest) : null; }
function progCalc() {
    const p = me();
    if (!p) return null;
    const R = st.route, ni = nextIdx(), dp = resolveDest();
    let nxt = null, dn = 0, dd = 0;
    if (R.length && ni < R.length) {
        nxt = R[ni]; dn = distNm(p, nxt); dd = dn;
        for (let i = ni; i < R.length - 1; i++) dd += distNm(R[i], R[i + 1]);
        if (dp) dd += distNm(R[R.length - 1], dp);
    } else if (dp) {
        dd = distNm(p, dp);
    }
    return { p: p, nxt: nxt, dn: dn, dd: dd, dp: dp };
}

// whole path = route waypoints + destination airport (if it is not already the last waypoint)
function fullRoute() {
    const R = st.route.slice();
    const dp = resolveDest();
    if (dp && (!R.length || R[R.length - 1].id !== dp.id)) R.push({ id: dp.id, lat: dp.lat, lon: dp.lon, via: 'DIRECT' });
    return R;
}
function ensureDest() {
    const dp = resolveDest();
    if (dp && (!st.route.length || st.route[st.route.length - 1].id !== dp.id)) st.route.push({ id: dp.id, lat: dp.lat, lon: dp.lon, via: 'DIRECT' });
}
function pathPts() {
    const out = [], o = st.origin ? lookupFix(st.origin) : null;
    if (o) out.push({ id: o.id, lat: o.lat, lon: o.lon });
    fullRoute().forEach(function (w) { out.push(w); });
    return out;
}

// ------------------------------------------------------------------ GeoFS flight plan <-> FMC route
let lastGeoSig = '', fromGeo = false;

function geoPlanArray() {
    try {
        const fp = geofs.flightPlan;
        const a = fp && (fp.waypointArray || fp.waypoints);
        return Array.isArray(a) ? a : null;
    } catch (e) { return null; }
}
function normGeo(a) {
    const out = [];
    a.forEach(function (w) {
        if (!w) return;
        const lat = Number(w.lat !== undefined ? w.lat : w.latitude);
        const lon = Number(w.lon !== undefined ? w.lon : (w.lng !== undefined ? w.lng : w.longitude));
        if (!isFinite(lat) || !isFinite(lon)) return;
        const id = String(w.ident || w.id || w.name || w.icao || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        out.push({ id: id, lat: lat, lon: lon, alt: Number(w.alt) || 0, spd: Number(w.spd) || 0 });
    });
    return out;
}
const geoSig = function (list) {
    return list.map(function (w) { return w.id + ':' + w.lat.toFixed(4) + ':' + w.lon.toFixed(4); }).join(';');
};

function importGeo() {
    const a = geoPlanArray();
    if (!a) return false;
    const list = normGeo(a), sig = geoSig(list);
    if (sig === lastGeoSig) return false;
    lastGeoSig = sig;
    if (!list.length) {                       // plan cleared in GeoFS
        if (!st.route.length) return false;
        st.route = []; st.active = false; st.exec = false; fromGeo = false;
        drawPath(true);
        return true;
    }
    const L = list.slice();
    let org = null, dst = null;
    if (L.length > 1 && /^[A-Z]{4}$/.test(L[0].id)) org = L.shift();
    if (L.length > 1 && /^[A-Z]{4}$/.test(L[L.length - 1].id)) dst = L.pop();
    if (org) { tmpFix[org.id] = { id: org.id, lat: org.lat, lon: org.lon }; st.origin = org.id; if (!st.refApt) st.refApt = org.id; }
    if (dst) { tmpFix[dst.id] = { id: dst.id, lat: dst.lat, lon: dst.lon }; st.dest = dst.id; }
    st.route = L.map(function (w, i) {
        const r = { id: w.id || ('WPT' + pad2(i + 1)), lat: w.lat, lon: w.lon, via: 'DIRECT' };
        if (w.alt > 0) r.alt = Math.round(w.alt);
        if (w.spd > 0) r.spd = Math.round(w.spd);
        return r;
    });
    st.active = true; st.exec = false; fromGeo = true;
    st.msg = 'ROUTE LOADED FROM GEOFS';
    drawPath(true);
    return true;
}
// manual "IMPORT GEOFS" key: returns -1 (no plan), 0 (empty plan) or the number of waypoints now in the route
function importGeofs() {
    const a = geoPlanArray();
    if (!a) return -1;
    if (!normGeo(a).length) return 0;
    lastGeoSig = '';
    importGeo();
    return st.route.length;
}

// push the FMC route into GeoFS's own flight plan (so the MCP L NAV button can follow it) - best effort
function syncGeofs(empty) {
    const pts = empty ? [] : fullRoute();
    try {
        const fp = geofs.flightPlan;
        if (!fp) { drawPath(true); return false; }
        try {   // try GeoFS's own functions first
            if (typeof fp.clear === 'function' && typeof fp.addWaypoint === 'function') {
                fp.clear();
                pts.forEach(function (w) { fp.addWaypoint(w.lat, w.lon, w.alt || undefined, w.spd || undefined); });
            }
        } catch (e) {}
        let arr = fp.waypointArray;
        const ok = Array.isArray(arr) && arr.length === pts.length && pts.every(function (w, i) {
            return arr[i] && Math.abs(Number(arr[i].lat) - w.lat) < 0.01 && Math.abs(Number(arr[i].lon) - w.lon) < 0.01;
        });
        if (!ok) {   // otherwise fill the array ourselves
            if (!Array.isArray(arr)) { fp.waypointArray = []; arr = fp.waypointArray; }
            arr.length = 0;
            pts.forEach(function (w) { arr.push({ lat: w.lat, lon: w.lon, ident: w.id, type: 'FMC', alt: w.alt || undefined, spd: w.spd || undefined }); });
        }
        ['refreshWaypoints', 'updatePath', 'draw', 'refresh', 'update', 'redraw'].forEach(function (n) {
            try { if (typeof fp[n] === 'function') fp[n](); } catch (e) {}
        });
        lastGeoSig = geoSig(normGeo(fp.waypointArray || arr));   // so we don't re-import our own plan
        drawPath(true);
        return true;
    } catch (e) { drawPath(true); return false; }
}
function clearRoute() {
    st.route = []; st.origin = ''; st.dest = ''; st.active = false; st.exec = false;
}

// the route is NOT drawn on the 3D globe - it is only shown inside the FMC (MAP page)
function drawPath() {}
function draw3D() {}

function nearestApt() {
    const p = me();
    if (!p) return null;
    let best = null, bd = 1e9;
    allAirports().forEach(function (a) { const d = distNm(p, a); if (d < bd) { bd = d; best = a; } });
    return best && bd < 40 ? best : null;
}
// one-step route for new players: nearest airport -> (optional waypoints) -> destination
function quickRoute(destStr, viaStr) {
    const d = lookupFix(destStr || '');
    if (!d) return { ok: false, text: 'Destination "' + esc(destStr || '') + '" not found. Use a 4-letter airport code like ENBR.' };
    const vias = [], names = String(viaStr || '').split(/[\s,]+/).filter(Boolean);
    for (let i = 0; i < names.length; i++) {
        const f = lookupFix(names[i]);
        if (!f) return { ok: false, text: 'Waypoint "' + esc(names[i]) + '" not found. Leave it empty, or type NAME/lat/lon.' };
        vias.push({ id: f.id, lat: f.lat, lon: f.lon, via: 'DIRECT' });
    }
    const o = nearestApt();
    if (o) { st.origin = o.id; if (!st.refApt) st.refApt = o.id; }
    st.dest = d.id; st.route = vias; ensureDest();
    st.exec = false; st.active = true;
    const p = me();
    let total = 0;
    if (p) { let prev = p; st.route.forEach(function (w) { total += distNm(prev, w); prev = w; }); }
    if (!st.crz) st.crz = total < 60 ? 6000 : total < 150 ? 14000 : total < 300 ? 24000 : total < 600 ? 33000 : 37000;
    go('MAP');
    return { ok: true, text: '✅ Route made: <b>' + (o ? o.id : 'your position') + ' → ' + st.route.map(function (w) { return w.id; }).join(' → ') +
        '</b> (' + Math.round(total) + ' NM, cruise ' + fmtAlt(st.crz) + ').<br>It is shown on the FMC <b>MAP</b> page only - nothing is drawn outside the FMC.<br>To let the MCP fly it, see step 4.' };
}

// set a value on the MCP panel (the MCP script reads geofs.autopilot every 200 ms)
function toMCP(key, v) {
    try {
        const ap = geofs.autopilot;
        if (!ap) return false;
        ap[key] = v;
        if (ap.values) ap.values[key] = v;
        return true;
    } catch (e) { return false; }
}

// ------------------------------------------------------------------ approx performance
function calcV() {
    const gw = gwNow();
    if (!gw) { err('ENTER ZFW & FUEL'); return false; }
    if (!st.flaps) { err('ENTER FLAPS'); return false; }
    const t = gw / 1000;
    let v2 = 132 + (t - 60) * 1.15;
    v2 += ({ 1: 4, 5: 0, 10: -2, 15: -4, 25: -8 })[st.flaps] || 0;
    v2 = Math.round(v2);
    st.v2 = v2; st.vr = v2 - 4; st.v1 = v2 - 5;
    return true;
}

// ---- landing flap profile per aircraft family
function acNameFull() {
    try {
        const a = geofs.aircraft.instance;
        return String((a.aircraftRecord && a.aircraftRecord.name) || a.name || '').toLowerCase();
    } catch (e) { return ''; }
}
function appProfile() {
    const n = acNameFull();
    if (/a220|a318|a319|a320|a321|a330|a340|a350|a35k|a359|a380|airbus|\bbd-500/.test(n))
        return { type: 'AIRBUS', flaps: [3, 'FULL'], def: 'FULL' };
    if (/737|717|\bmd-?95/.test(n))
        return { type: 'BOEING', flaps: [25, 30, 40], def: 30 };
    return { type: 'STD', flaps: [25, 30], def: 30 };
}
function flapText(prof, f) { return prof.type === 'AIRBUS' ? (f === 'FULL' ? 'FULL' : 'CONF ' + f) : f + '°'; }
function appFlapNow(prof) {
    if (prof.flaps.indexOf(st.appFlaps) < 0) st.appFlaps = prof.def;   // aircraft changed: pick a valid setting
    return st.appFlaps;
}
function vrefAuto(prof, f) {
    const t = (gwNow() || 60000) / 1000;
    const off = prof.type === 'AIRBUS' ? ({ 3: 6, FULL: 0 })[f] : ({ 25: 4, 30: 0, 40: -5 })[f];
    return Math.round(125 + (t - 50) * 1.2 + (off || 0));
}
function vrefEff(prof, f) { return st.vrefMan[String(f)] || vrefAuto(prof, f); }
function vappEff(prof, f) { return st.vappMan[String(f)] || (vrefEff(prof, f) + st.windAdd); }

// ------------------------------------------------------------------ OAT / assumed temp flex (throttle-limit method)
st.oat = null; st.assumed = null; st.flexOn = false;
const DERATE = [1, 24 / 26, 22 / 26];

function oatAuto() {
    try {
        const v = vals();
        const c = [v.airTemp, v.temperature, v.oat];
        for (let i = 0; i < c.length; i++) if (c[i] !== null && c[i] !== undefined && isFinite(c[i])) return Math.round(c[i]);
        const w = geofs.weather;
        if (w && w.currentWeather && isFinite(w.currentWeather.temperature)) return Math.round(w.currentWeather.temperature);
    } catch (e) {}
    const p = me();
    return Math.round(15 - 0.00198 * (p ? p.alt : 0));
}
function oatNow() { return st.oat !== null ? st.oat : oatAuto(); }
function flexFactor() {
    let f = 1;
    if (st.assumed !== null) {
        const p = me(), elev = p ? p.alt : 0;
        const flat = 15 - 0.00198 * elev + 15;
        if (st.assumed > flat) f = 1 - 0.0085 * (st.assumed - flat);
    }
    const d = DERATE[st.derate] || 1;
    return Math.max(0.75 * d, Math.min(1, f * d));
}
function throttleLimit() { return Math.min(1, Math.sqrt(flexFactor())); }
function n1Est() { return (100 * throttleLimit()).toFixed(1); }
function ratingK() {
    try { return Math.round(geofs.aircraft.instance.engines[0].thrust / 4.448 / 1000) + 'K'; }
    catch (e) { return '--K'; }
}
// clamp every place the throttle value lives, so the lever, the gauges and the engines all see the limit
function capThrottle() {
    const lim = throttleLimit();
    try {
        const inst = geofs.aircraft.instance;
        if (inst.controls && typeof inst.controls.throttle === 'number' && inst.controls.throttle > lim) inst.controls.throttle = lim;
        (inst.engines || []).forEach(function (e) {
            if (typeof e.throttle === 'number' && e.throttle > lim) e.throttle = lim;
        });
        const v = geofs.animation.values;
        if (v && typeof v.throttle === 'number' && v.throttle > lim) v.throttle = lim;
    } catch (e) {}
}
// flex ends above 1500 ft AGL (climb thrust)
function flexTick() {
    if (!st.flexOn) return;
    const agl = Number(vals().haglFeet) || 0;
    if (agl > 1500) { st.flexOn = false; err('FLEX OFF - CLIMB THRUST'); }
}

// ------------------------------------------------------------------ pushback bridge
const PB_P = '#y-pushback-panel [data-act="', PB_L = '#y-pushback-launcher [data-act="';
function pbState() {
    const present = !!$('y-pushback-launcher');
    const panel = $('y-pushback-panel');
    const vis = function (id) { const e = $(id); return !!(e && panel && panel.style.display !== 'none' && e.style.display !== 'none'); };
    return { present: present, sel: vis('y-pb-setup'), run: vis('y-pb-run') };
}
function pb(sel) {
    const b = document.querySelector(sel);
    if (b && !b.disabled) { b.click(); } else err('PUSHBACK NOT READY');
}
const pbAct = function (a) { return function () { pb(PB_P + a + '"]'); }; };
function pbKey(key, shift) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: key, shiftKey: !!shift, bubbles: true, cancelable: true }));
}
const txt = function (id) { const e = $(id); return e ? e.textContent.trim() : ''; };

// ------------------------------------------------------------------ PAGES
const PAGES = {};

PAGES.MENU = function () {
    return {
        title: 'MENU', rows: fill([
            row('', '<FMC', '', 'REQUEST', { rc: 'a' }),
            row('', '<ACARS'),
            row('', '<PUSHBACK', '', '', { lc: 'g' }),
            row('', '<ROUTE MAP', '', '', { lc: 'g' }),
            row('', '<COCKPIT SCREEN', '', '', { lc: 'g' }),
            row('', '<HELP / TUTORIAL', '', '', { lc: 'p' })
        ]),
        L: [function () { go('IDENT'); }, function () { err('ACARS NOT AVAILABLE'); }, function () { go('PUSHBACK'); },
            function () { go('MAP'); }, function () { go('COCKPIT'); }, function () { toggleHelp(true); }], R: []
    };
};

PAGES.COCKPIT = function () {
    const L = [], R = [];
    const rows = [row('', '<ADD OVERLAY', '', ovs.length >= OV_MAX ? 'MAX ' + OV_MAX : '', { lc: ovs.length < OV_MAX ? 'g' : '', rc: 'a' })];
    L[0] = function () {
        if (ovs.length >= OV_MAX) return err('MAX ' + OV_MAX + ' OVERLAYS');
        const o = ovCreate({});
        ovs.push(o); ovSel = ovs.length - 1;
        ovToggleCal(o);
        go('OVLSET');
    };
    for (let i = 0; i < OV_MAX; i++) {
        const o = ovs[i];
        if (!o) { rows.push(blank()); continue; }
        rows.push(row('', '<OVL' + (i + 1) + (o.on ? ' ON' : ' OFF'), viewPage(o.view), 'KEYS>', { lc: o.on ? 'g' : '', rc: o.view === focus ? 'a' : '' }));
        L[i + 1] = function () { ovSel = i; go('OVLSET'); };
        R[i + 1] = function () { setFocus(o.view); };
    }
    rows.push(row('', '<MENU'));
    L[5] = function () { go('MENU'); };
    return { title: 'COCKPIT SCREENS', rows: rows, L: L, R: R };
};

PAGES.OVLSET = function () {
    const o = ovs[ovSel];
    if (!o) {
        return { title: 'OVERLAY', rows: fill([blank(), blank(), row('', '', '', '', { c: 'NO OVERLAY', cc: 'a' }), blank(), blank(), row('', '<BACK')]),
            L: [, , , , , function () { go('COCKPIT'); }], R: [] };
    }
    return {
        title: 'OVERLAY ' + (ovSel + 1), rows: fill([
            row('', '<CALIBRATE ' + (o.cal ? 'ON' : 'OFF'), '', 'RESET>', { lc: o.cal ? 'a' : 'g', rc: 'a' }),
            row('', '<SHOW ' + (o.on ? 'ON' : 'OFF'), '', '', { lc: o.on ? 'g' : '' }),
            row('', '<LOCK ' + (o.lock ? 'ON' : 'OFF') + (o.a ? '' : ' (NOT SET)'), '', '', { lc: o.lock && o.a ? 'g' : '' }),
            row('', '<COCKPIT ONLY ' + (o.cockpitOnly ? 'ON' : 'OFF')),
            row('', '<CONTROL KEYS', '', 'DELETE>', { lc: o.view === focus ? 'a' : 'g', rc: 'r' }),
            row('', '<BACK')
        ]),
        L: [function () { ovToggleCal(o); },
            function () { o.on = !o.on; if (!o.on) o.cal = false; ovSave(); ovUpdate(o); },
            function () { o.lock = !o.lock; if (o.lock && !o.a) err('CALIBRATE TO SET LOCK'); ovSave(); ovUpdate(o); },
            function () { o.cockpitOnly = !o.cockpitOnly; ovSave(); ovUpdate(o); },
            function () { setFocus(o.view); },
            function () { go('COCKPIT'); }],
        R: [function () { ovReset(o); ovSave(); ovUpdate(o); err('CORNERS RESET'); }, , , ,
            function () { const self = (o.view === focus); ovRemove(o); ovSave(); if (!self) go('COCKPIT'); }]
    };
};

PAGES.IDENT = function () {
    return {
        title: 'IDENT', rows: fill([
            row('MODEL', acModel(), 'ENG RATING', ratingK()),
            row('NAV DATA', 'GEOFS DB', 'ACTIVE', 'BUILT-IN'),
            blank(),
            row('OP PROGRAM', 'FMC-MCP 1.9'),
            blank(),
            row('', '<INDEX', '', 'POS INIT>')
        ]),
        L: [, , , , , function () { go('INDEX'); }], R: [, , , , , function () { go('POSINIT'); }]
    };
};

PAGES.INDEX = function () {
    return {
        title: 'INIT/REF INDEX', rows: fill([
            row('', '<IDENT', '', 'NAV DATA>'),
            row('', '<POS'),
            row('', '<PERF'),
            row('', '<TAKEOFF'),
            row('', '<APPROACH'),
            row('', '<MENU')
        ]),
        L: [function () { go('IDENT'); }, function () { go('POSINIT'); }, function () { go('PERF'); },
            function () { go('TAKEOFF'); }, function () { go('APPREF'); }, function () { go('MENU'); }],
        R: [function () { go('FIX'); }]
    };
};

PAGES.POSINIT = function () {
    const p = me();
    return {
        title: 'POS INIT', rows: fill([
            row('LAST POS', fmtPos(p), '', '', { lc: 'g' }),
            row('REF AIRPORT', st.refApt || BOX, 'GMT', utc(), { rc: 'g' }),
            row('GATE', st.gate || DASH),
            row('SET IRS POS', st.irs ? fmtPos(st.irs) : '□□□°□□.□ □□□°□□.□', 'IRS', st.irs ? 'ALIGNED' : 'NOT SET', { rc: st.irs ? 'g' : 'a' }),
            row('GPS POS', fmtPos(p), '', '', { lc: 'g' }),
            row('', '<INDEX', '', 'ROUTE>')
        ]),
        L: [
            function () { if (!st.scratch && p) st.scratch = p.lat.toFixed(4) + '/' + p.lon.toFixed(4); },
            edit(function () { return st.refApt; }, function (v) { st.refApt = v || ''; if (v && !st.origin) st.origin = v; },
                function (s) { return /^[A-Z]{4}$/.test(s) ? s : null; }),
            edit(function () { return st.gate; }, function (v) { st.gate = v || ''; }, function (s) { return /^[A-Z0-9]{1,5}$/.test(s) ? s : null; }),
            function () {
                const s = st.scratch;
                if (!s) { if (p) st.scratch = p.lat.toFixed(4) + '/' + p.lon.toFixed(4); return; }
                if (s === 'DELETE') { st.irs = null; st.scratch = ''; return; }
                const m = s.match(/^(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)$/);
                if (!m || !validLL({ lat: +m[1], lon: +m[2] })) return err('INVALID ENTRY');
                st.irs = { lat: +m[1], lon: +m[2] }; st.scratch = '';
            },
            function () { if (!st.scratch && p) st.scratch = p.lat.toFixed(4) + '/' + p.lon.toFixed(4); },
            function () { go('INDEX'); }
        ],
        R: [, , , , , function () { go('RTE'); }]
    };
};

PAGES.RTE = function () {
    const n = Math.ceil((st.route.length + 1) / 5);
    const pages = 1 + Math.max(1, n);
    if (st.sub >= pages) st.sub = pages - 1;
    const title = (st.active ? 'ACT ' : '') + 'RTE 1';
    const L = [], R = [];
    let rows;
    if (st.sub === 0) {
        rows = fill([
            row('ORIGIN', st.origin || BOX, 'DEST', st.dest || BOX, { lc: 'g', rc: 'g' }),
            row('FLT NO', st.flt || DASH, 'CO ROUTE', st.coRte || DASH),
            row('', '<ROUTE MAP', '', 'CLEAR ROUTE>', { lc: 'g', rc: 'a' }),
            row('', '<IMPORT GEOFS'),
            row('', '<HELP / TUTORIAL', '', '', { lc: 'p' }),
            row('', '<INDEX', '', st.active ? 'LEGS>' : 'ACTIVATE>', { rc: st.active ? '' : 'g' })
        ]);
        const icao = function (s) { return /^[A-Z]{4}$/.test(s) ? s : null; };
        L[0] = edit(function () { return st.origin; }, function (v) { st.origin = v || ''; }, icao, true);
        R[0] = edit(function () { return st.dest; }, function (v) { st.dest = v || ''; }, icao, true);
        L[1] = edit(function () { return st.flt; }, function (v) { st.flt = v || ''; }, function (s) { return /^[A-Z0-9]{1,8}$/.test(s) ? s : null; });
        R[1] = edit(function () { return st.coRte; }, function (v) { st.coRte = v || ''; }, function (s) { return /^[A-Z0-9]{1,10}$/.test(s) ? s : null; });
        L[2] = function () { go('MAP'); };
        R[2] = function () { clearRoute(); err('ROUTE CLEARED'); };
        L[3] = function () { const n = importGeofs(); err(n < 0 ? 'NO GEOFS FLIGHT PLAN' : (n ? 'IMPORTED ' + n + ' WPTS' : 'GEOFS PLAN IS EMPTY')); };
        L[4] = function () { toggleHelp(true); };
        L[5] = function () { go('INDEX'); };
        R[5] = function () { if (st.active) go('LEGS'); else st.exec = true; };
    } else {
        const base = (st.sub - 1) * 5;
        rows = [];
        for (let i = 0; i < 5; i++) {
            (function (i) {
                const idx = base + i, w = st.route[idx];
                if (w) rows.push(row('VIA', w.via || 'DIRECT', 'TO', w.id, { rc: 'g' }));
                else if (idx === st.route.length) rows.push(row('VIA', DASH, 'TO', DASH));
                else rows.push(blank());
                if (w) L[i] = edit(function () { return w.via || 'DIRECT'; }, function (v) { w.via = v || 'DIRECT'; },
                    function (s) { return /^[A-Z0-9]{1,6}$/.test(s) ? s : null; }, true);
                R[i] = function () {
                    const s = st.scratch;
                    if (!s) { if (w) st.scratch = w.id; return; }
                    if (s === 'DELETE') { if (w) { st.route.splice(idx, 1); st.scratch = ''; st.exec = true; } return; }
                    if (!w && idx !== st.route.length) return;
                    const f = lookupFix(s);
                    if (!f) return err('NOT IN DATA BASE');
                    if (w) { w.id = f.id; w.lat = f.lat; w.lon = f.lon; }
                    else st.route.push({ id: f.id, lat: f.lat, lon: f.lon, via: 'DIRECT' });
                    st.scratch = ''; st.exec = true;
                };
            })(i);
        }
        rows.push(row('', '<INDEX', '', st.active ? 'LEGS>' : 'ACTIVATE>', { rc: st.active ? '' : 'g' }));
        L[5] = function () { go('INDEX'); };
        R[5] = function () { if (st.active) go('LEGS'); else st.exec = true; };
    }
    return { title: title, pages: pages, rows: rows, L: L, R: R };
};

PAGES.DEPARR = function () {
    return {
        title: 'DEP/ARR INDEX', rows: fill([
            row(st.origin || '----', '<DEP', st.dest || '----', 'ARR>'),
            blank(), blank(), blank(), blank(),
            row('', '<RTE', '', '')
        ]),
        L: [function () { go('DEP'); }, , , , , function () { go('RTE'); }],
        R: [function () { go('ARR'); }]
    };
};

PAGES.DEP = function () {
    return {
        title: (st.origin || '----') + ' DEPARTURES', rows: fill([
            row('RUNWAY', st.dep.rwy || BOX, 'SID', st.dep.sid || DASH, { lc: 'g', rc: 'g' }),
            blank(), blank(), blank(), blank(),
            row('', '<INDEX', '', 'ROUTE>')
        ]),
        L: [edit(function () { return st.dep.rwy; }, function (v) { st.dep.rwy = v || ''; }, function (s) { return /^\d{2}[LRC]?$/.test(s) ? s : null; }, true),
            , , , , function () { go('DEPARR'); }],
        R: [edit(function () { return st.dep.sid; }, function (v) { st.dep.sid = v || ''; }, function (s) { return /^[A-Z0-9]{3,8}$/.test(s) ? s : null; }, true),
            , , , , function () { go('RTE'); }]
    };
};

PAGES.ARR = function () {
    return {
        title: (st.dest || '----') + ' ARRIVALS', rows: fill([
            row('STAR', st.arr.star || DASH, 'APPROACH', st.arr.appr || DASH, { lc: 'g', rc: 'g' }),
            row('RUNWAY', st.arr.rwy || BOX, '', '', { lc: 'g' }),
            blank(), blank(), blank(),
            row('', '<INDEX', '', 'ROUTE>')
        ]),
        L: [edit(function () { return st.arr.star; }, function (v) { st.arr.star = v || ''; }, function (s) { return /^[A-Z0-9]{3,8}$/.test(s) ? s : null; }, true),
            edit(function () { return st.arr.rwy; }, function (v) { st.arr.rwy = v || ''; }, function (s) { return /^\d{2}[LRC]?$/.test(s) ? s : null; }, true),
            , , , function () { go('DEPARR'); }],
        R: [edit(function () { return st.arr.appr; }, function (v) { st.arr.appr = v || ''; }, function (s) { return /^[A-Z0-9]{3,8}$/.test(s) ? s : null; }, true),
            , , , , function () { go('RTE'); }]
    };
};

PAGES.LEGS = function () {
    const R = st.route, pages = Math.max(1, Math.ceil((R.length + 1) / 5));
    if (st.sub >= pages) st.sub = pages - 1;
    const base = st.sub * 5, p = me(), ni = nextIdx();
    const rows = [], L = [], Rr = [];
    for (let i = 0; i < 5; i++) {
        (function (i) {
            const idx = base + i, w = R[idx];
            if (!w && idx !== R.length) { rows.push(blank()); return; }
            let ll = '', l = DASH, r = '', rc = '';
            if (w) {
                const prev = idx > 0 ? R[idx - 1] : p;
                if (prev) ll = String(Math.round(brgDeg(prev, w)) % 360).padStart(3, '0') + '° ' + Math.round(distNm(prev, w)) + 'NM';
                l = w.id;
                r = (w.spd || '---') + '/' + (w.alt ? fmtAlt(w.alt) : '-----');
                rc = (w.spd || w.alt) ? 'g' : '';
            }
            rows.push(row(ll, l, w ? 'SPD/ALT' : '', r, { lc: (w && idx === ni) ? 'm' : '', rc: rc }));
            L[i] = function () {
                const s = st.scratch;
                if (!s) { if (w) st.scratch = w.id; return; }
                if (s === 'DELETE') { if (w) { R.splice(idx, 1); st.scratch = ''; st.exec = true; } return; }
                const f = lookupFix(s);
                if (!f) return err('NOT IN DATA BASE');
                const j = R.findIndex(function (x, k) { return k > idx && x.id === f.id; });
                if (j > 0) R.splice(idx, j - idx);                          // direct-to: skip the legs in between
                else R.splice(idx, 0, { id: f.id, lat: f.lat, lon: f.lon, via: 'DIRECT' });
                st.scratch = ''; st.exec = true;
            };
            if (w) Rr[i] = function () {
                const s = st.scratch;
                if (!s) return;
                if (s === 'DELETE') { delete w.spd; delete w.alt; st.scratch = ''; return; }
                let a = '', b = '';
                if (s.indexOf('/') >= 0) { const q = s.split('/'); a = q[0]; b = q[1] || ''; }
                else if (/^\d{3}$/.test(s)) a = s; else b = s;
                if (a && !/^\d{3}$/.test(a)) return err('INVALID ENTRY');
                let alt = 0;
                if (b) { alt = parseAlt(b); if (alt === null) return err('INVALID ENTRY'); }
                if (a) w.spd = +a;
                if (b) w.alt = alt;
                st.scratch = ''; st.exec = true;
            };
        })(i);
    }
    rows.push(row('', '<RTE', '', 'SYNC LNAV>', { rc: 'g' }));
    L[5] = function () { go('RTE'); };
    Rr[5] = function () { ensureDest(); const ok = syncGeofs(); st.active = true; err(ok ? 'SENT TO GEOFS FOR MCP L NAV' : 'GEOFS PLAN NOT AVAILABLE'); };
    return { title: (st.active ? 'ACT ' : 'MOD ') + 'RTE 1 LEGS', pages: pages, rows: rows, L: L, R: Rr };
};

PAGES.PROG = function () {
    const c = progCalc(), gs = gsKt(), v = vals();
    const ete = function (d) { return (gs > 30 && isFinite(d)) ? d / gs : NaN; };
    const eta = function (d) { return (gs > 30 && isFinite(d)) ? utc(d / gs * 60) : '-----'; };
    const alt = me() ? Math.round(me().alt) : 0;
    const h = hdgNow();
    return {
        title: 'PROGRESS', rows: fill([
            row('NEXT WPT', c && c.nxt ? c.nxt.id : DASH, 'DTG', c && c.nxt ? Math.round(c.dn) + 'NM' : DASH, { lc: 'm' }),
            row('ETE', c && c.nxt ? fmtEte(ete(c.dn)) : DASH, 'ETA', c && c.nxt ? eta(c.dn) : DASH),
            row('DEST', st.dest || DASH, 'DTG', c && c.dd ? Math.round(c.dd) + 'NM' : DASH, { lc: 'g' }),
            row('ETE', c && c.dd ? fmtEte(ete(c.dd)) : DASH, 'ETA', c && c.dd ? eta(c.dd) : DASH),
            row('ALT', alt ? alt + 'FT' : DASH, 'GS', Math.round(gs) + 'KT'),
            row('HDG', h !== null ? String(Math.round(h) % 360).padStart(3, '0') + '°' : DASH, 'KIAS', Math.round(Number(v.kias) || 0) + 'KT')
        ]),
        L: [], R: []
    };
};

PAGES.PERF = function () {
    const gw = gwNow();
    const wt = function (key) {
        return edit(function () { return fmtWt(st[key]); }, function (v) { st[key] = v || 0; }, parseWt);
    };
    return {
        title: 'PERF INIT', rows: fill([
            row('GR WT', gw ? fmtWt(gw) : DASH, 'CRZ ALT', st.crz ? fmtAlt(st.crz) : BOX, { rc: 'g' }),
            row('FUEL', st.fuel ? fmtWt(st.fuel) : BOX),
            row('ZFW', st.zfw ? fmtWt(st.zfw) : BOX),
            row('RESERVES', st.resv ? fmtWt(st.resv) : DASH),
            row('COST INDEX', st.ci || BOX, '', '', { lc: 'g' }),
            row('', '<INDEX', '', 'THRUST LIM>')
        ]),
        L: [, wt('fuel'), wt('zfw'), wt('resv'),
            edit(function () { return st.ci; }, function (v) { st.ci = v || ''; }, function (s) { return (/^\d{1,3}$/.test(s)) ? s : null; }),
            function () { go('INDEX'); }],
        R: [edit(function () { return st.crz ? fmtAlt(st.crz) : ''; }, function (v) { st.crz = v || 0; }, parseAlt),
            , , , , function () { go('N1'); }]
    };
};

PAGES.TAKEOFF = function () {
    const gw = gwNow();
    const vfld = function (key) {
        return function () {
            const s = st.scratch;
            if (!s) { if (!st[key]) { if (calcV()) err('V-SPEEDS CALCULATED'); } else st.scratch = String(st[key]); return; }
            if (s === 'DELETE') { st[key] = 0; st.scratch = ''; return; }
            if (!/^\d{2,3}$/.test(s)) return err('INVALID ENTRY');
            st[key] = +s; st.scratch = '';
        };
    };
    return {
        title: 'TAKEOFF REF', rows: fill([
            row('FLAPS', st.flaps ? st.flaps + '°' : BOX, 'V1', st.v1 || BOX, { lc: 'g', rc: 'g' }),
            row('THRUST', ['TO', 'TO-1', 'TO-2'][st.derate], 'VR', st.vr || BOX, { rc: 'g' }),
            row('GR WT', gw ? fmtWt(gw) : DASH, 'V2', st.v2 || BOX, { rc: 'g' }),
            row('RUNWAY', st.dep.rwy || DASH),
            row('', '', '', '', { c: 'V-SPEEDS ARE APPROX.', cc: 'a' }),
            row('', '<INDEX', '', 'V2 > MCP')
        ]),
        L: [edit(function () { return st.flaps || ''; }, function (v) { st.flaps = v || 0; },
                function (s) { return [1, 5, 10, 15, 25].indexOf(+s) >= 0 ? +s : null; }),
            function () { go('N1'); }, , , , function () { go('INDEX'); }],
        R: [vfld('v1'), vfld('vr'), vfld('v2'), , ,
            function () { if (!st.v2) return err('NO V2 SET'); err(toMCP('speed', st.v2) ? 'V2 SET ON MCP' : 'MCP NOT AVAILABLE'); }]
    };
};

PAGES.APPREF = function () {
    const prof = appProfile(), cur = appFlapNow(prof), key = String(cur), gw = gwNow();
    const vr = vrefEff(prof, cur), va = vappEff(prof, cur);
    const manR = !!st.vrefMan[key], manA = !!st.vappMan[key];
    const spd = function (s) { return (/^\d{2,3}$/.test(s) && +s >= 40 && +s <= 250) ? +s : null; };
    const L = [], R = [];

    // rows 1-3: landing flap choices on the left, VREF / VAPP / wind additive on the right
    const right = [
        ['VREF', vr + 'KT', manR ? 'c' : ''],
        ['VAPP', va + 'KT', manA ? 'c' : ''],
        ['WIND ADD', st.windAdd + 'KT', '']
    ];
    const rows = [row('GR WT', gw ? fmtWt(gw) : DASH, 'LDG FLAPS', flapText(prof, cur), { rc: 'g' })];
    for (let i = 0; i < 3; i++) {
        const f = prof.flaps[i];
        rows.push(row('', f !== undefined ? '<' + flapText(prof, f) : '', right[i][0], right[i][1],
            { lc: f === cur ? 'g' : '', rc: right[i][2] }));
        if (f !== undefined) L[i + 1] = function () { st.appFlaps = f; };
    }

    // VREF: free entry (3 digits, 40-250). Empty scratchpad copies the value down, DEL then LSK = back to auto
    R[1] = function () {
        const s = st.scratch;
        if (!s) { st.scratch = String(vr); return; }
        if (s === 'DELETE') { delete st.vrefMan[key]; st.scratch = ''; return; }
        const n = spd(s);
        if (n === null) return err('INVALID ENTRY');
        st.vrefMan[key] = n; st.scratch = '';
    };
    // VAPP: free entry, must not be below VREF
    R[2] = function () {
        const s = st.scratch;
        if (!s) { st.scratch = String(va); return; }
        if (s === 'DELETE') { delete st.vappMan[key]; st.scratch = ''; return; }
        const n = spd(s);
        if (n === null) return err('INVALID ENTRY');
        if (n < vrefEff(prof, cur)) return err('VAPP < VREF');
        st.vappMan[key] = n; st.scratch = '';
    };
    // wind / gust additive used when VAPP is automatic (VAPP = VREF + additive)
    R[3] = function () {
        const s = st.scratch;
        if (!s) { st.scratch = String(st.windAdd); return; }
        if (s === 'DELETE') { st.windAdd = 5; st.scratch = ''; return; }
        if (!/^\d{1,2}$/.test(s) || +s > 30) return err('INVALID ENTRY');
        st.windAdd = +s; st.scratch = '';
    };

    rows.push(row((manR || manA) ? 'MANUAL SPEEDS' : 'AUTO SPEEDS (APPROX)', '<RESET SPEEDS', '', 'VAPP > MCP', { lc: 'a', rc: 'g' }));
    L[4] = function () { delete st.vrefMan[key]; delete st.vappMan[key]; err('SPEEDS RESET TO AUTO'); };
    R[4] = function () { err(toMCP('speed', va) ? 'VAPP SET ON MCP' : 'MCP NOT AVAILABLE'); };

    rows.push(row('', '<INDEX', '', ''));
    L[5] = function () { go('INDEX'); };

    return { title: 'APPROACH REF', rows: fill(rows), L: L, R: R };
};

PAGES.N1 = function () {
    const sel = function (i) { return function () { st.derate = i; }; };
    const tnum = function (s) { return /^[+-]?\d{1,2}$/.test(s) ? +s : null; };
    const k = parseInt(ratingK()) || 0;
    return {
        title: 'THRUST LIM', rows: fill([
            row('OAT', oatNow() + '°C', 'ASSUMED TEMP', st.assumed !== null ? st.assumed + '°C' : BOX, { lc: 'g', rc: 'g' }),
            row('', '<TO', '', k + 'K', { lc: st.derate === 0 ? 'g' : '' }),
            row('', '<TO-1', '', Math.round(k * DERATE[1]) + 'K', { lc: st.derate === 1 ? 'g' : '' }),
            row('', '<TO-2', '', Math.round(k * DERATE[2]) + 'K', { lc: st.derate === 2 ? 'g' : '' }),
            row('THR LIMIT', n1Est() + '%', '', st.flexOn ? 'FLEX ACTIVE>' : 'APPLY FLEX>', { rc: st.flexOn ? 'g' : 'a' }),
            row('', '<INDEX', '', 'TAKEOFF>')
        ]),
        L: [edit(function () { return oatNow(); }, function (v) { st.oat = v; }, tnum), sel(0), sel(1), sel(2), , function () { go('INDEX'); }],
        R: [function () {
                const s = st.scratch;
                if (!s) { if (st.assumed !== null) st.scratch = String(st.assumed); return; }
                if (s === 'DELETE') { st.assumed = null; st.scratch = ''; return; }
                const n = tnum(s);
                if (n === null) return err('INVALID ENTRY');
                if (n < oatNow()) return err('ASSUMED < OAT');
                st.assumed = n; st.scratch = '';
            },
            , , ,
            function () { st.flexOn = !st.flexOn; err(st.flexOn ? 'FLEX ARMED' : 'FLEX OFF'); },
            function () { go('TAKEOFF'); }]
    };
};

PAGES.VNAV = function () {
    const c = progCalc(), p = me();
    let td = DASH;
    if (c && c.dd && p) {
        const tod = Math.max(0, (p.alt - 1500) / 1000 * 3);
        td = Math.max(0, Math.round(c.dd - tod)) + 'NM';
    }
    const numf = function (key, lo, hi) {
        return edit(function () { return st[key]; }, function (v) { if (v !== null) st[key] = v; },
            function (s) { return (/^\d{3}$/.test(s) && +s >= lo && +s <= hi) ? +s : null; });
    };
    return {
        title: 'VNAV', rows: fill([
            row('CRZ ALT', st.crz ? fmtAlt(st.crz) : BOX, 'TRANS ALT', '18000', { lc: 'g' }),
            row('CLB SPD', st.clbSpd + 'KT', 'CRZ MACH', '.' + String(Math.round(st.crzMach * 100)).padStart(2, '0'), { lc: 'g', rc: 'g' }),
            row('DES SPD', st.desSpd + 'KT', 'COST INDEX', st.ci || DASH, { lc: 'g' }),
            row('T/D IN', td),
            blank(),
            row('', '<INDEX', '', 'CRZ > MCP')
        ]),
        L: [edit(function () { return st.crz ? fmtAlt(st.crz) : ''; }, function (v) { st.crz = v || 0; }, parseAlt),
            numf('clbSpd', 150, 340), numf('desSpd', 150, 340), , , function () { go('INDEX'); }],
        R: [, edit(function () { return String(Math.round(st.crzMach * 100)); }, function (v) { if (v !== null) st.crzMach = v / 100; },
                function (s) { const n = s.replace(/^\./, ''); return (/^\d{2}$/.test(n) && +n >= 50 && +n <= 92) ? +n : null; }),
            , , ,
            function () { if (!st.crz) return err('NO CRZ ALT SET'); err(toMCP('altitude', st.crz) ? 'CRZ ALT SET ON MCP' : 'MCP NOT AVAILABLE'); }]
    };
};

PAGES.FIX = function () {
    const f = st.fixId ? lookupFix(st.fixId) : null, p = me();
    let info = DASH;
    if (f && p) info = String(Math.round(brgDeg(p, f)) % 360).padStart(3, '0') + '°/' + Math.round(distNm(p, f)) + 'NM';
    return {
        title: 'FIX INFO', rows: fill([
            row('FIX', st.fixId || BOX, '', '', { lc: 'g' }),
            row('BRG/DIST FROM PPOS', info),
            row('POSITION', f ? fmtPos(f) : DASH),
            blank(), blank(),
            row('', '<INDEX')
        ]),
        L: [function () {
            const s = st.scratch;
            if (!s) { if (st.fixId) st.scratch = st.fixId; return; }
            if (s === 'DELETE') { st.fixId = ''; st.scratch = ''; return; }
            const q = lookupFix(s);
            if (!q) return err('NOT IN DATA BASE');
            st.fixId = q.id; st.scratch = '';
        }, , , , , function () { go('INDEX'); }], R: []
    };
};

// ------------------------------------------------------------------ ND (MAP page): Boeing or Airbus style, auto-detected from the aircraft
const MAP_RANGES = [0, 10, 20, 40, 80, 160, 320];
let ndMode = 'ARC', ndWpt = true, ndArpt = true;

function ndPick() {
    for (let i = 0; i < arguments.length; i++) {
        const x = arguments[i];
        if (x !== undefined && x !== null && x !== '' && isFinite(x)) return +x;
    }
    return null;
}
function ndWind() {          // best effort: GeoFS does not expose wind in one fixed place
    try {
        const v = vals(), w = geofs.weather || {}, cw = w.currentWeather || {};
        const d = ndPick(v.windDirection, w.windDirection, cw.windDirection, cw.windDir);
        const s = ndPick(v.windSpeed, w.windSpeed, cw.windSpeed);
        if (d === null || s === null) return null;
        return { d: ((Math.round(d) % 360) + 360) % 360, s: Math.round(s) };
    } catch (e) { return null; }
}
let navCache = null, navCacheT = 0;
function navList() {
    const now = Date.now();
    if (navCache && now - navCacheT < 30000) return navCache;
    navCache = []; navCacheT = now;
    try {
        const nv = geofs.nav && geofs.nav.navaids;
        if (nv) (Array.isArray(nv) ? nv : Object.values(nv)).forEach(function (n) {
            if (!n) return;
            const id = String(n.id || n.ident || n.icao || n.name || '').toUpperCase();
            const la = Number(n.lat !== undefined ? n.lat : n.latitude);
            const lo = Number(n.lon !== undefined ? n.lon : (n.lng !== undefined ? n.lng : n.longitude));
            if (id && isFinite(la) && isFinite(lo)) navCache.push({ id: id.slice(0, 5), lat: la, lon: lo });
        });
    } catch (e) {}
    return navCache;
}

PAGES.MAP = function () {
    const air = container.dataset.fmcProfile === 'AIRBUS', plan = ndMode === 'PLAN';
    const p = me(), hh = plan ? 0 : (hdgNow() || 0), c = progCalc();
    const fr = fullRoute(), ni = Math.min(nextIdx(), Math.max(0, fr.length - 1));
    const all = pathPts(), ahead = fr.slice(ni), wpts = plan ? all : ahead;
    let ctr = p;
    if (plan && all.length) {
        ctr = {
            lat: all.reduce(function (a, q) { return a + q.lat; }, 0) / all.length,
            lon: all.reduce(function (a, q) { return a + q.lon; }, 0) / all.length
        };
    }
    const CY = '#4fe3ff', GRN = '#2dff5b', MAG = '#ff5cf0', YEL = '#ffd23a';
    const ROUTE = air ? GRN : MAG;
    const cx = 109, cy = plan ? 112 : 180, RC = 128, Rm = plan ? 84 : 112;
    const fmt = function (v) { return v % 1 ? v.toFixed(1) : String(v); };
    const T = function (x, y, str, fill, size, anchor, bold) {
        return '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" fill="' + fill + '" font-size="' + size + '" text-anchor="' + (anchor || 'start') + '"' +
            (bold ? ' font-weight="bold"' : '') + '>' + esc(str) + '</text>';
    };
    const lab = function (x, y, str, fill, anc) {
        return '<text x="' + x + '" y="' + y + '" fill="' + fill + '" font-size="8" text-anchor="' + anc + '" stroke="#000" stroke-width="2.5" paint-order="stroke" stroke-linejoin="round">' + esc(str) + '</text>';
    };
    const pol = function (r, deg) { const a = rad(deg); return [cx + r * Math.sin(a), cy - r * Math.cos(a)]; };
    const ring = function (r, attrs) {
        return plan ? '<circle cx="' + cx + '" cy="' + cy + '" r="' + r + '" fill="none" ' + attrs + '/>'
            : '<path d="M' + (cx - r) + ',' + cy + ' A' + r + ',' + r + ' 0 0 1 ' + (cx + r) + ',' + cy + '" fill="none" ' + attrs + '/>';
    };
    let range = MAP_RANGES[st.mapRange];
    if (!range) {
        let m = 10;
        if (ctr) {
            wpts.forEach(function (q) { m = Math.max(m, distNm(ctr, q) * 1.15); });
            if (plan && p) m = Math.max(m, distNm(ctr, p) * 1.15);
        }
        range = MAP_RANGES.slice(1).find(function (r) { return r >= m; }) || 320;
    }

    let s = '<svg width="100%" height="100%" viewBox="0 0 218 232" preserveAspectRatio="none" style="display:block;font-family:var(--fmc-mono-font,monospace)">' +
        '<defs><clipPath id="fmcnd">' + (plan ? '<circle cx="' + cx + '" cy="' + cy + '" r="' + (Rm + 3) + '"/>'
            : '<path d="M' + (cx - RC) + ',' + cy + ' A' + RC + ',' + RC + ' 0 0 1 ' + (cx + RC) + ',' + cy + 'Z"/>') + '</clipPath></defs>';

    if (!ctr) {
        s += T(109, 110, 'NO POSITION', '#ffb340', 11, 'middle') + '</svg>';
    } else {
        const k = Rm / range, hr = rad(hh), cH = Math.cos(hr), sH = Math.sin(hr), ls = 60 * Math.cos(rad(ctr.lat));
        const proj = function (q) {
            const e = (q.lon - ctr.lon) * ls, n = (q.lat - ctr.lat) * 60;
            return [cx + (e * cH - n * sH) * k, cy - (e * sH + n * cH) * k];
        };

        // ---- range rings
        if (air) {
            for (let i = 1; i <= 3; i++) {
                s += ring(Rm * i / 3, 'stroke="#fff" stroke-opacity=".75" stroke-width="1" stroke-dasharray="4 4"');
                const q = pol(Rm * i / 3, plan ? -40 : -34);
                s += T(q[0], q[1] + 3, fmt(range * i / 3), CY, 8, 'middle');
            }
        } else {
            s += ring(Rm, 'stroke="#fff" stroke-width="1"') + ring(Rm / 2, 'stroke="#fff" stroke-opacity=".6" stroke-width="1"');
            let q = pol(Rm / 2, -20); s += T(q[0] + 2, q[1], fmt(range / 2), '#fff', 8);
            q = pol(Rm, -20); s += T(q[0] + 2, q[1], fmt(range), '#fff', 8);
        }

        // ---- compass scale
        if (plan) {
            for (let a = 0; a < 360; a += 10) {
                const o = pol(Rm + 3, a), i2 = pol(Rm + 3 - (a % 30 ? 3 : 6), a);
                s += '<line x1="' + o[0].toFixed(1) + '" y1="' + o[1].toFixed(1) + '" x2="' + i2[0].toFixed(1) + '" y2="' + i2[1].toFixed(1) + '" stroke="#fff"/>';
            }
            [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(function (d) {
                const q = pol(Rm + 11, d[1]); s += T(q[0], q[1] + 3, d[0], '#fff', 8, 'middle');
            });
        } else {
            s += ring(RC, 'stroke="#fff" stroke-width="1.2"');
            for (let hd = Math.ceil((hh - 66) / 5) * 5; hd <= hh + 66; hd += 5) {
                const rel = hd - hh, major = ((hd % 10) + 10) % 10 === 0;
                const a = pol(RC, rel), b = pol(RC - (major ? 7 : 4), rel);
                s += '<line x1="' + a[0].toFixed(1) + '" y1="' + a[1].toFixed(1) + '" x2="' + b[0].toFixed(1) + '" y2="' + b[1].toFixed(1) + '" stroke="#fff"/>';
                const n = ((hd % 360) + 360) % 360;
                if (air ? n % 10 === 0 : n % 30 === 0) {
                    const q = pol(air ? RC + 8 : RC - 15, rel);
                    s += T(q[0], q[1] + 3, String(n === 0 ? 36 : n / 10), '#fff', 8, 'middle');
                }
            }
        }

        // ---- everything that moves with the map (clipped to the arc / circle)
        s += '<g clip-path="url(#fmcnd)">';
        const near = function (q) { return Math.abs(q.lat - ctr.lat) * 60 <= range * 1.3 && distNm(ctr, q) <= range * 1.3; };
        if (ndArpt) {
            const idx = aptIndex(), list = [];
            Object.keys(idx).forEach(function (id) { const a = idx[id]; if (near(a)) list.push([distNm(ctr, a), a]); });
            list.sort(function (a, b) { return a[0] - b[0]; }).slice(0, 14).forEach(function (e) {
                const q = proj(e[1]);
                s += '<circle cx="' + q[0].toFixed(1) + '" cy="' + q[1].toFixed(1) + '" r="3.2" fill="none" stroke="' + CY + '"/>' +
                    '<path d="M' + (q[0] - 5).toFixed(1) + ',' + q[1].toFixed(1) + ' h10 M' + q[0].toFixed(1) + ',' + (q[1] - 5).toFixed(1) + ' v10" stroke="' + CY + '"/>' +
                    T(q[0] + 6, q[1] + 10, e[1].id, '#fff', 7);
            });
        }
        if (ndWpt) {
            navList().filter(near).slice(0, 14).forEach(function (n) {
                const q = proj(n);
                s += (air
                    ? '<rect x="' + (q[0] - 2.5).toFixed(1) + '" y="' + (q[1] - 2.5).toFixed(1) + '" width="5" height="5" fill="none" stroke="' + CY + '"/>'
                    : '<path d="M' + q[0].toFixed(1) + ',' + (q[1] - 4).toFixed(1) + ' l4,7 h-8z" fill="none" stroke="' + CY + '"/>') +
                    T(q[0] + 6, q[1] + 3, n.id, '#fff', 7);
            });
        }
        // route line (arc mode: from the aircraft through the legs ahead; plan mode: whole route)
        const line = plan ? all : (p && ahead.length ? [p].concat(ahead) : []);
        if (line.length > 1) {
            s += '<polyline fill="none" stroke="' + ROUTE + '" stroke-width="2" points="' + line.map(proj).map(function (q) { return q[0].toFixed(1) + ',' + q[1].toFixed(1); }).join(' ') + '"/>';
        }
        wpts.forEach(function (w, i) {
            const q = proj(w), act = !plan && i === 0;
            s += '<g transform="translate(' + q[0].toFixed(1) + ' ' + q[1].toFixed(1) + ')">' + (air
                ? '<path d="M0,-4.5 L4.5,0 L0,4.5 L-4.5,0Z" fill="#000" stroke="' + (act ? GRN : '#fff') + '" stroke-width="1.3"/>'
                : '<path d="M0,-6 L1.6,-1.6 L6,0 L1.6,1.6 L0,6 L-1.6,1.6 L-6,0 L-1.6,-1.6Z" fill="' + (act ? MAG : '#fff') + '" stroke="' + MAG + '" stroke-width="1"/>') + '</g>' +
                T(q[0] + 7, q[1] - 3, w.id, air ? GRN : (act ? MAG : '#fff'), 8);
        });
        s += '</g>';

        // ---- own-ship symbol
        const sx = plan ? proj(p || ctr)[0] : cx, sy = plan ? proj(p || ctr)[1] : cy, rot = plan ? (hdgNow() || 0) : 0;
        if (!plan && !air) s += '<line x1="' + cx + '" y1="' + (cy - 12) + '" x2="' + cx + '" y2="' + (cy - RC) + '" stroke="#fff" stroke-dasharray="4 4"/>';
        s += '<g transform="translate(' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ') rotate(' + rot + ')">' + (air
            ? '<path d="M0,-11 L0,9 M-11,-1 L11,-1 M-4.5,7 L4.5,7" stroke="' + YEL + '" stroke-width="2" fill="none"/>'
            : '<path d="M0,-9 L6,8 L0,4 L-6,8Z" fill="#000" stroke="#fff" stroke-width="1.5"/>') + '</g>';

        // ---- heading read-out
        if (plan) {
            s += T(109, 12, 'PLAN', '#fff', 9, 'middle', true);
        } else if (air) {
            s += '<path d="M' + cx + ',' + (cy - RC - 6) + ' l4,5 l-4,5 l-4,-5z" fill="' + YEL + '"/>';
        } else {
            const h3 = String(Math.round(hh) % 360).padStart(3, '0');
            s += '<rect x="' + (cx - 17) + '" y="30" width="34" height="17" fill="#000" stroke="#fff" stroke-width="1.5"/>' +
                T(cx, 43, h3, '#fff', 13, 'middle', true) + T(cx - 21, 43, 'HDG', GRN, 8, 'end') + T(cx + 21, 43, 'MAG', GRN, 8, 'start') +
                '<path d="M' + (cx - 5) + ',' + (cy - RC + 1) + ' h10 l-5,-8z" fill="#000" stroke="#fff" transform="rotate(180 ' + cx + ' ' + (cy - RC - 3) + ')"/>';
        }

        // ---- GS / TAS / wind (top left)
        const v = vals(), gs = Math.round(gsKt()), tas = Math.round(Number(v.ktas) || Number(v.kias) || 0), wd = ndWind();
        const vc = air ? GRN : '#fff', wc = air ? GRN : '#fff';
        s += T(3, 10, 'GS', '#fff', 7) + T(14, 11, String(gs), vc, 11, 'start', true) +
            T(50, 10, 'TAS', '#fff', 7) + T(66, 11, String(tas), vc, 11, 'start', true);
        if (wd) {
            s += T(14, 25, String(wd.d).padStart(3, '0') + '/' + wd.s, wc, 9) +
                '<g transform="translate(8 21) rotate(' + ((wd.d + 180 - (plan ? 0 : hh)) % 360).toFixed(0) + ')"><path d="M0,-5 L0,5 M0,5 L-2.5,1.5 M0,5 L2.5,1.5" stroke="' + wc + '" stroke-width="1.3" fill="none"/></g>';
        } else {
            s += T(14, 25, '---/--', wc, 9);
        }

        // ---- active waypoint (top right)
        if (c && c.nxt && p) {
            const brg = String(Math.round(brgDeg(p, c.nxt)) % 360).padStart(3, '0') + '°';
            const dn = c.dn < 100 ? c.dn.toFixed(1) : String(Math.round(c.dn));
            if (air) {
                s += T(215, 10, brg, CY, 9, 'end') + T(215 - brg.length * 5.6 - 3, 10, c.nxt.id, '#fff', 9, 'end', true) + T(215, 22, dn + 'NM', CY, 9, 'end');
            } else {
                s += T(215, 10, c.nxt.id, MAG, 9, 'end', true) + T(215, 22, dn + 'NM', '#fff', 9, 'end');
            }
        }
        if (!wpts.length) s += T(109, 198, 'NO ROUTE - MENU > HELP', '#ffb340', 8, 'middle');
    }

    // ---- soft-key labels (these line up with the LSKs)
    const on = '#4fe3ff', off = '#6f8e96';
    s += lab(3, 47, ndMode, '#fff', 'start') +
        lab(3, 75, 'WPT', ndWpt ? on : off, 'start') +
        lab(3, 103, 'ARPT', ndArpt ? on : off, 'start') +
        lab(3, 159, '-RNG', '#fff', 'start') + lab(215, 159, 'RNG+', '#fff', 'end') +
        lab(3, 187, '<RTE', '#fff', 'start') + lab(215, 187, 'LEGS>', '#fff', 'end') +
        '</svg>';

    return {
        title: (st.active ? 'ACT ' : '') + 'ND', full: true, raw: s, rows: fill([]),
        L: [function () { ndMode = ndMode === 'ARC' ? 'PLAN' : 'ARC'; },
            function () { ndWpt = !ndWpt; },
            function () { ndArpt = !ndArpt; },
            undefined,
            function () { st.mapRange = Math.max(0, st.mapRange - 1); },
            function () { go('RTE'); }],
        R: [undefined, undefined, undefined, undefined,
            function () { st.mapRange = Math.min(MAP_RANGES.length - 1, st.mapRange + 1); },
            function () { go('LEGS'); }]
    };
};

PAGES.NA = function () {
    return {
        title: st.na || '', rows: fill([blank(), blank(), row('', '', '', '', { c: 'NOT AVAILABLE', cc: 'a' }),
            row('', '', '', '', { c: 'IN THIS FMC', cc: 'a' }), blank(), row('', '<MENU')]),
        L: [, , , , , function () { go('MENU'); }], R: []
    };
};

PAGES.PUSHBACK = function () {
    const s = pbState();
    const menu = function () { go('MENU'); };
    if (!s.present) {
        return {
            title: 'PUSHBACK', rows: fill([blank(), blank(),
                row('', '', '', '', { c: 'PUSHBACK SCRIPT', cc: 'a' }), row('', '', '', '', { c: 'NOT INSTALLED', cc: 'a' }),
                blank(), row('', '<MENU')]),
            L: [, , , , , menu], R: []
        };
    }
    if (s.run) {
        return {
            title: 'PUSHBACK ACTIVE', rows: fill([
                row('', '<STOP', '', '', { lc: 'r' }),
                row('', '<NEXT CAM', '', 'PREV CAM>'),
                row('SPEED ' + txt('y-pb-speed-val'), '<SLOWER', '', 'FASTER>'),
                row('MODE', '<' + (/non/i.test(txt('y-pb-nonstop-btn')) ? 'NONSTOP' : 'STOPS'), 'WAIT ' + txt('y-pb-wait-val'), 'WAIT +>'),
                row('', '', '', 'WAIT ->'),
                row('', '<MENU')
            ]),
            L: [pbAct('stop'), function () { pbKey('v', false); }, pbAct('spdD'), pbAct('nonstop'), , menu],
            R: [, function () { pbKey('v', true); }, pbAct('spdU'), pbAct('waitU'), pbAct('waitD')]
        };
    }
    if (s.sel) {
        return {
            title: 'PUSHBACK PLAN', rows: fill([
                row('', '<READY / START', '', 'CANCEL>', { lc: 'g' }),
                row('', '<UNDO STOP', '', 'CLEAR ALL>'),
                row('', '<STRAIGHT ' + (/ON/.test(txt('y-pb-straight-btn')) ? 'ON' : 'OFF'), '', 'SAVE PLAN>'),
                row('SPEED ' + txt('y-pb-speed-val'), '<SLOWER', '', 'FASTER>'),
                row('MODE', '<' + (/non/i.test(txt('y-pb-nonstop-btn')) ? 'NONSTOP' : 'STOPS'), 'WAIT ' + txt('y-pb-wait-val'), 'WAIT +>'),
                row('', '<MENU', '', 'WAIT ->')
            ]),
            L: [pbAct('ready'), pbAct('undo'), pbAct('straight'), pbAct('spdD'), pbAct('nonstop'), menu],
            R: [pbAct('cancel'), pbAct('clear'), pbAct('savePlan'), pbAct('spdU'), pbAct('waitU'), pbAct('waitD')]
        };
    }
    return {
        title: 'PUSHBACK', rows: fill([
            row('', '<PUSH BACK', '', '', { lc: 'g' }),
            row('', '<PULL FORWARD', '', '', { lc: 'g' }),
            row('', '<SAVED PLANS'),
            blank(), blank(),
            row('', '<MENU')
        ]),
        L: [function () { pb(PB_L + 'push"]'); }, function () { pb(PB_L + 'pull"]'); }, function () { pb(PB_L + 'saved"]'); }, , , menu], R: []
    };
};

// ------------------------------------------------------------------ rendering
const esc = function (s) { return String(s).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); };
const sp = function (t, c) { return '<span' + (c ? ' class="' + c + '"' : '') + '>' + esc(t) + '</span>'; };
let curDef = null;

function viewHtml(V) {
    return inView(V, function () {
        const def = (PAGES[st.page] || PAGES.MENU)();
        V.def = def;
        if (V === focus) curDef = def;
        if (def.full) {         // full-screen page (ND): the SVG fills the whole display
            const t = st.msg || st.scratch;
            return '<div style="position:absolute;left:0;top:0;right:0;bottom:0">' + def.raw + '</div>' +
                '<div class="scr' + (st.msg ? ' a' : '') + '"' + (t ? ' style="background:#000"' : '') + '>' + esc(t) + '</div>';
        }
        const pg = (def.pages && def.pages > 1) ? (st.sub + 1) + '/' + def.pages : '';
        let h = '<div class="ttl">' + esc(def.title) + (pg ? '<i>' + pg + '</i>' : '') + '</div>';
        if (def.raw) h += '<div style="height:112px">' + def.raw + '</div>';
        (def.raw ? def.rows.slice(4) : def.rows).forEach(function (r) {
            h += '<div class="lb">' + sp(r.ll) + sp('') + sp(r.rl) + '</div>';
            h += '<div class="dt">' + sp(r.l, r.lc) + sp(r.c, r.cc) + sp(r.r, r.rc) + '</div>';
        });
        h += '<div class="scr' + (st.msg ? ' a' : '') + '">' + esc(st.msg || st.scratch) + '</div>';
        return h;
    });
}
function render() {
    screen.innerHTML = viewHtml(mainView);
    ovs.forEach(function (o) { o.inner.innerHTML = viewHtml(o.view); });
    const lamp = $('fmc-exec-lamp');
    if (lamp && lamp.parentNode) lamp.parentNode.classList.toggle('on', !!st.exec);
    const lab = $('fmc-label');
    if (lab) lab.textContent = 'KEYS → ' + (focus === mainView ? 'PANEL' : 'OVL' + (ovs.findIndex(function (o) { return o.view === focus; }) + 1)) + ' · Alt+wheel = resize';
    drawPath();
    ovUpdateAll();
}

// ------------------------------------------------------------------ input
function press(k) {
    if (st.msg) { st.msg = ''; if (k === 'CLR') { render(); return; } }
    switch (k) {
        case 'INITREF': go(st.page === 'INDEX' ? 'IDENT' : (['IDENT', 'POSINIT', 'PERF', 'TAKEOFF', 'APPREF'].indexOf(st.page) >= 0 ? 'INDEX' : 'IDENT')); return;
        case 'RTE': go('RTE'); return;
        case 'DEPARR': go('DEPARR'); return;
        case 'VNAV': go('VNAV'); return;
        case 'FIX': go('FIX'); return;
        case 'LEGS': go('LEGS'); return;
        case 'PROG': go('PROG'); return;
        case 'MENU': go('MENU'); return;
        case 'N1': go('N1'); return;
        case 'MAP': go('MAP'); return;
        case 'ATC': st.na = 'ATC'; go('NA'); return;
        case 'HOLD': st.na = 'HOLD'; go('NA'); return;
        case 'COMM': st.na = 'FMC COMM'; go('NA'); return;
        case 'EXEC':
            if (st.exec || st.route.length) {
                ensureDest();
                st.exec = false;
                st.active = true;
                err('ROUTE ACTIVE');
            }
            render(); return;
        case 'PREV':
        case 'NEXT': {
            const n = (curDef && curDef.pages) || 1;
            if (n > 1) st.sub = (st.sub + (k === 'NEXT' ? 1 : -1) + n) % n;
            render(); return;
        }
        case 'SP': if (st.scratch.length < 24) st.scratch += ' '; render(); return;
        case 'DEL': st.scratch = 'DELETE'; render(); return;
        case 'CLR': st.scratch = st.scratch === 'DELETE' ? '' : st.scratch.slice(0, -1); render(); return;
        case '+/-': {
            const last = st.scratch.slice(-1);
            if (last === '-') st.scratch = st.scratch.slice(0, -1) + '+';
            else if (last === '+') st.scratch = st.scratch.slice(0, -1) + '-';
            else if (st.scratch.length < 24) st.scratch += '-';
            render(); return;
        }
        default:
            if (st.scratch === 'DELETE') st.scratch = '';
            if (st.scratch.length < 24) st.scratch += k;
            render();
    }
}

function pressLSK(side, i) {
    if (st.msg) st.msg = '';
    const f = curDef && curDef[side] && curDef[side][i];
    if (typeof f === 'function') f();
    render();
}

let clrTimer = null;
let drag = null;
container.addEventListener('mousedown', function (e) {
    const k = e.target.closest('.fmc-k'), l = e.target.closest('.fmc-lsk');
    if (k) {
        e.stopPropagation(); e.preventDefault();
        const key = k.dataset.k;
        press(key);
        if (key === 'CLR') clrTimer = setTimeout(function () { st.scratch = ''; st.msg = ''; render(); }, 600);
        return;
    }
    if (l) { e.stopPropagation(); e.preventDefault(); setFocus(mainView); pressLSK(l.dataset.s, +l.dataset.i); return; }
    if (e.target.closest('#fmc-screen')) { e.preventDefault(); setFocus(mainView); render(); return; }
    // drag the unit by its housing
    drag = { x: e.clientX - container.offsetLeft, y: e.clientY - container.offsetTop };
    e.preventDefault();
});
window.addEventListener('mouseup', function () {
    if (clrTimer) { clearTimeout(clrTimer); clrTimer = null; }
    drag = null;
});
window.addEventListener('mousemove', function (e) {
    if (!drag) return;
    container.style.left = (e.clientX - drag.x) + 'px';
    container.style.top = (e.clientY - drag.y) + 'px';
});
container.addEventListener('wheel', function (e) {
    if (!e.altKey) return;
    scale = Math.min(1.8, Math.max(0.5, scale + (e.deltaY < 0 ? 0.05 : -0.05)));
    applyScale();
    e.preventDefault();
}, { passive: false });

// physical keyboard while the mouse is over the FMC (keys go to the focused view) or over a cockpit overlay (keys go to that overlay)
container.addEventListener('mouseenter', function () { hover = true; hoverView = null; });
container.addEventListener('mouseleave', function () { hover = false; });
window.addEventListener('keydown', function (e) {
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (!hover || (container.style.display !== 'block' && !ovs.some(ovVisible))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    let out = null;
    if (/^[a-zA-Z0-9.\/]$/.test(k)) out = k.toUpperCase();
    else if (k === ' ') out = 'SP';
    else if (k === 'Backspace') out = 'CLR';
    else if (k === 'Delete') out = 'DEL';
    else if (k === '-' || k === '+') out = '+/-';
    else if (k === 'PageDown') out = 'NEXT';
    else if (k === 'PageUp') out = 'PREV';
    else if (k === 'Enter') out = 'EXEC';
    if (!out) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (hoverView) setFocus(hoverView);
    press(out);
}, true);

// live pages refresh themselves; the flight plan is imported even when the FMC is hidden
setInterval(function () {
    updateAircraftTheme();
    flexTick();
    ovUpdateAll();                       // follows camera mode changes (cockpit / outside)
    const imported = importGeo();
    drawPath();
    if (container.style.display !== 'block' && !ovs.some(ovVisible)) return;
    const live = ['PROG', 'LEGS', 'POSINIT', 'PUSHBACK', 'VNAV', 'FIX', 'MAP', 'N1'];
    const pages = [viewPage(mainView)].concat(ovs.map(function (o) { return viewPage(o.view); }));
    if (imported || pages.some(function (pg) { return live.indexOf(pg) >= 0; })) render();
}, 500);

// ------------------------------------------------------------------ HELP / TUTORIAL
const helpEl = document.createElement('div');
helpEl.id = 'geofs-fmc-help';
document.body.appendChild(helpEl);
['keydown', 'keyup', 'keypress'].forEach(function (n) { helpEl.addEventListener(n, function (e) { e.stopPropagation(); }); });

const HELP_STEPS = [
    { t: 'Welcome 👋 (read this once)',
    h: 'The <b>FMC</b> is the plane\'s flight computer. You tell it <b>where you want to go</b>, it makes a <b>route</b>, shows it on a map (the <code>MAP</code> key). The route is only shown <b>inside the FMC</b>.' +
        '<div class="note">The FMC <b>plans</b>. The <b>🎛️ MCP PANEL</b> (the other tab) is what <b>flies</b> the plane along that plan.</div>' +
        'This guide takes about 1 minute. Press <b>Next</b>.' },
    { t: '1) Make a route (easiest way)', form: true,
    h: 'Type where you want to go. The FMC uses the airport you are standing at as the start.' },
    { t: '2) What the buttons do',
    h: '• The <b>grey buttons beside the screen</b> (called LSKs) pick a line on the screen.<br>' +
        '• Type with the keypad (or your keyboard while the mouse is over the FMC). Text appears at the <b>bottom</b>.<br>' +
        '• Then press the grey button <b>next to the line</b> you want to fill.<br>' +
        '• Press an LSK with an <b>empty</b> bottom line = copies that value down. <code>DEL</code> then LSK = delete it.<br>' +
        '• <code>CLR</code> erases one letter (hold = all). <code>EXEC</code> (lights up) = confirm.<br>' +
        '• <code>MAP</code> = see your route (an ND in Boeing or Airbus style, chosen from your aircraft). <code>NEXT PAGE</code> = more pages.<br>' +
        '• Amber text at the bottom is a message, e.g. <i>NOT IN DATA BASE</i>.',
    go: 'MENU', gl: 'Show me the FMC menu' },
    { t: '3) Make a route by hand',
    h: '1. Press <code>RTE</code>.<br>2. Type your start airport (e.g. <code>ENGM</code>) and press the LSK next to <b>ORIGIN</b>.<br>' +
        '3. Type your destination and press the LSK next to <b>DEST</b>.<br>4. <code>NEXT PAGE</code>: type a waypoint name and press the <b>right</b> LSK next to the first dashes. Repeat for more.<br>' +
        '5. Press <code>EXEC</code> - the route becomes active (look at the <code>MAP</code> key).' +
        '<div class="note">Your own waypoint: type <code>NAME/59.9/10.7</code> (name / latitude / longitude). Airways (like UZ707) are not supported - use waypoints.</div>',
    go: 'RTE', gl: 'Open the RTE page' },
    { t: '4) Fly it with the MCP panel',
    h: '1. Open the <b>🎛️ MCP PANEL</b> tab.<br>2. Set the <b>altitude</b> with the ALT knob (or on the FMC: <code>VNAV</code> page → <b>CRZ &gt; MCP</b>).<br>' +
        '3. On the FMC press <code>LEGS</code> → <b>SYNC LNAV&gt;</b> (hands the route to GeoFS so the MCP can follow it).<br>4. Take off, press <b>CMD</b>, then <b>L NAV</b> (or NAV) - the plane follows the route.<br>' +
        '5. Optional: <code>INIT REF</code> → TAKEOFF → <b>V2 &gt; MCP</b> sets your takeoff speed.' +
        '<div class="note">If the plane does not turn: check the route shows on the MAP page, that you pressed EXEC, and that you pressed SYNC LNAV.</div>',
    go: 'MAP', gl: 'Show the route map' },
    { t: '5) Reduced thrust (flex)',
    h: 'Press <code>N1 LIMIT</code>. Type an <b>assumed temperature</b> (higher than the OAT) and press the right LSK next to ASSUMED TEMP. Pick TO / TO-1 / TO-2 if you want, then press <b>APPLY FLEX</b>.<br>' +
        'The throttle is limited to the <b>THR LIMIT</b> percentage, so the engine gauges stop there too. It switches off by itself above 1500 ft AGL.' +
        '<div class="note">This is an approximation - GeoFS has no real N1 / flex model.</div>',
    go: 'N1', gl: 'Open THRUST LIM' },
    { t: '6) FMC on cockpit screens',
    h: 'Put the FMC picture on the plane\'s own screens (e.g. captain CDU and first officer CDU). Each one shows <b>its own page</b>:<br>' +
        '1. Cockpit view, then <code>MENU</code> → <b>COCKPIT SCREEN</b> → <b>ADD OVERLAY</b>.<br>' +
        '2. Drag the 4 dots (1 top left, 2 top right, 3 bottom right, 4 bottom left) onto the CDU corners. Dragging inside moves all four. Press <b>CALIBRATE</b> again to save - it then <b>locks to the cockpit</b> and follows the CDU when you look around, also at high speed.<br>' +
        '3. Click the left / right half of a line on a picture to use its LSK. That picture then gets the keypad, the function keys and your keyboard (the panel label shows <i>KEYS → OVL n</i>). Click the panel\'s own screen to control the panel again.' +
        '<div class="note">Pictures sit on top of the 3D scene, so things in front of a CDU do not hide them. If one does not follow, turn its <b>LOCK</b> off. Saved per aircraft, up to 4. Overlays made with an older version: press CALIBRATE on and off once to get the speed-proof lock.</div>',
    go: 'COCKPIT', gl: 'Open COCKPIT SCREENS' },
    { t: '7) Pushback (leaving the gate)',
    h: 'On the FMC press <code>MENU</code> → <b>PUSHBACK</b>.<br>• <b>Push back</b> or <b>Pull forward</b>, then click on the ground map to place stops.<br>• Press <b>READY / START</b>.<br>' +
        '• Use <b>STOP</b> any time.',
    go: 'PUSHBACK', gl: 'Open the PUSHBACK page' },
    { t: 'Tips',
    h: '• Drag the FMC by its grey frame. <b>Alt + mouse wheel</b> resizes it.<br>• The route is only drawn inside the FMC (MAP page), never on the 3D world.<br>' +
        '• Waypoint not found? Use the 4-letter airport code or <code>NAME/lat/lon</code>.<br>• Come back any time: FMC <code>MENU</code> → <b>HELP / TUTORIAL</b>.' }
];
let helpStep = 0;

function helpRender() {
    const s = HELP_STEPS[helpStep];
    let h = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><h3>' + s.t + '</h3><button class="fmc-hb" data-h="close">✕</button></div>';
    h += '<div>' + (s.h || '') + '</div>';
    if (s.form) {
        h += '<div style="margin-top:10px">Destination airport (4 letters)<input id="fmc-q-dest" maxlength="4" placeholder="e.g. ENBR"></div>' +
            '<div>Waypoints in between (optional)<input id="fmc-q-via" placeholder="e.g. ENZV  (space between names)"></div>' +
            '<button class="fmc-hb g" data-h="quick">✈ Create my route</button><div id="fmc-q-out" style="margin-top:8px"></div>';
    }
    if (s.go) h += '<div style="margin-top:10px"><button class="fmc-hb g" data-h="go">' + s.gl + '</button></div>';
    h += '<div style="margin-top:14px;display:flex;justify-content:space-between;align-items:center">' +
        '<button class="fmc-hb" data-h="back"' + (helpStep === 0 ? ' disabled style="opacity:.4"' : '') + '>◀ Back</button>' +
        '<span style="opacity:.7">' + (helpStep + 1) + ' / ' + HELP_STEPS.length + '</span>' +
        '<button class="fmc-hb" data-h="' + (helpStep === HELP_STEPS.length - 1 ? 'close' : 'next') + '">' + (helpStep === HELP_STEPS.length - 1 ? 'Done ✔' : 'Next ▶') + '</button></div>';
    helpEl.innerHTML = h;
}
function showFMC() { if (container.style.display !== 'block') tab.click(); }
helpEl.addEventListener('click', function (e) {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    const a = b.dataset.h, s = HELP_STEPS[helpStep];
    if (a === 'close') toggleHelp(false);
    else if (a === 'next') { helpStep = Math.min(HELP_STEPS.length - 1, helpStep + 1); helpRender(); }
    else if (a === 'back') { helpStep = Math.max(0, helpStep - 1); helpRender(); }
    else if (a === 'go') { showFMC(); go(s.go); }
    else if (a === 'quick') {
        const r = quickRoute(($('fmc-q-dest') || {}).value, ($('fmc-q-via') || {}).value);
        const out = $('fmc-q-out');
        if (out) out.innerHTML = '<div class="note"' + (r.ok ? '' : ' style="border-color:#ff6a5a;background:#2a1a1a"') + '>' + r.text + '</div>';
        if (r.ok) showFMC();
    }
});
function toggleHelp(force) {
    const show = force !== undefined ? force : helpEl.style.display !== 'block';
    helpEl.style.display = show ? 'block' : 'none';
    if (show) {
        helpStep = 0; helpRender();
        try { localStorage.setItem('geofs-fmc-help-seen', '1'); } catch (e) {}
    }
}

// thrust limit must be re-applied every frame, because GeoFS rewrites the throttle constantly
(function loop() {
    try { if (st.flexOn) capThrottle(); } catch (e) {}
    requestAnimationFrame(loop);
})();

// cockpit overlay lock: update right after Cesium draws each frame (falls back to requestAnimationFrame)
(function () {
    let hooked = false;
    function tick() { try { ovs.forEach(ovTrack); } catch (e) {} }
    setInterval(function () {
        const sc = cesiumScene();
        if (sc && !hooked) { try { sc.postRender.addEventListener(tick); hooked = true; } catch (e) {} }
    }, 1000);
    (function loop() { if (!hooked) tick(); requestAnimationFrame(loop); })();
})();

render();
// publish the selected thrust limit so the EICAS script can show it
window.GFSBus = window.GFSBus || {};
window.GFSBus.thrust = function () {
    return { derate: st.derate, assumed: st.assumed, flexOn: st.flexOn,
             f1: Math.sqrt(DERATE[1]), f2: Math.sqrt(DERATE[2]),               // D-TO1 / D-TO2 N1 factors
             flexLimit: st.assumed !== null ? throttleLimit() : null,          // D-TO (assumed temp) N1 factor
             // assumed-temp reduction counts only once APPLY FLEX is pressed; the derate counts as soon as it is selected
             limit: st.flexOn ? throttleLimit() : Math.sqrt(DERATE[st.derate] || 1) };
};
console.log('[GeoFS FMC] ready (v1.10)');
})();
} catch (e) { console.error('[GeoFS Suite] FMC module failed', e); }
}
gfsLaunch('FMC', GFS_CONFIG.fmc, gfsStartFmc, function () { return !!document.getElementById('geofs-fmc-container'); });

// ==================== MODULE: Overhead panel ====================
function gfsStartOverhead() {
try {
(function () {
  'use strict';

  // ============================================================
  //  SOUND (WebAudio, no external files)
  // ============================================================
  let actx;
  function tone(freq, dur, type = 'sine', vol = 0.12, when = 0) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t = actx.currentTime + when;
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      g.gain.setValueAtTime(vol, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g); g.connect(actx.destination);
      o.start(t); o.stop(t + dur + 0.02);
    } catch (e) {}
  }
  const playClick = () => { tone(1900, 0.025, 'square', 0.04); tone(260, 0.06, 'triangle', 0.1); };
  const playChime = () => { tone(880, 0.5, 'sine', 0.12); tone(1320, 0.6, 'sine', 0.08, 0.12); };

  // ============================================================
  //  STYLES
  // ============================================================
  const css = document.createElement('style');
  css.textContent = `
  .oh-panel{--bg:#46586a;--ink:#e9eef3;--line:#c5d0da;--flow:#9ad77a;--plate:#2b3743;
    position:fixed;top:60px;right:20px;width:470px;max-height:88vh;display:flex;flex-direction:column;
    background:var(--bg);color:var(--ink);border-radius:10px;border:3px solid #1b232b;
    box-shadow:0 10px 30px rgba(0,0,0,.6),inset 0 0 0 2px rgba(255,255,255,.07),inset 0 0 40px rgba(0,0,0,.25);
    font-family:'Bahnschrift','Arial Narrow','Roboto Condensed',Arial,sans-serif;z-index:9999;user-select:none}
  .oh-panel[data-fam=boeing]{--bg:#555b61;--ink:#f2f2f2;--line:#d2d5d8;--plate:#33373b}
  .oh-panel[data-fam=regional]{--bg:#41474d;--ink:#eceff1;--line:#bfc6cc;--plate:#2a2f33}
  .oh-panel[data-fam=classic]{--bg:#938a6c;--ink:#1d1a10;--line:#2c2718;--flow:#2c2718;--plate:#6d6650}
  .oh-panel.night{--bg:#0e1210;--ink:#8dff72;--line:#4c9a3c;--flow:#4c9a3c;--plate:#050706}
  .oh-panel.night .lbl,.oh-panel.night .sec-t,.oh-panel.night .oh-title,.oh-panel.night .kl{text-shadow:0 0 5px rgba(141,255,114,.8)}
  .oh-head{display:flex;align-items:center;justify-content:space-between;padding:7px 10px;cursor:move;
    background:var(--plate);border-radius:7px 7px 0 0;border-bottom:2px solid rgba(0,0,0,.4)}
  .oh-title{font-size:13px;font-weight:700;letter-spacing:.14em}
  .oh-panel.collapsed{width:auto}
  .oh-panel.collapsed .oh-body,.oh-panel.collapsed #oh-select,.oh-panel.collapsed #oh-night{display:none}
  .oh-panel.collapsed .oh-head{border-radius:7px;border-bottom:none;gap:14px}
  .oh-head button{background:#12161a;color:#d7dde2;border:1px solid #000;border-radius:3px;padding:3px 8px;margin-left:5px;
    font:inherit;font-size:11px;letter-spacing:.08em;cursor:pointer;box-shadow:inset 0 1px 0 rgba(255,255,255,.15)}
  .oh-head button:hover{background:#1e252b}
  .oh-body{overflow-y:auto;padding:16px 10px 6px;scrollbar-width:thin}
  .sec{position:relative;border:1.5px solid var(--line);border-radius:3px;margin:0 0 18px;padding:16px 8px 8px;
    box-shadow:inset 0 0 0 1px rgba(0,0,0,.25)}
  .sec::before,.sec::after{content:'';position:absolute;bottom:4px;width:7px;height:7px;border-radius:50%;
    background:radial-gradient(circle at 35% 30%,#ddd,#555 70%);box-shadow:0 0 0 1px rgba(0,0,0,.5)}
  .sec::before{left:4px}.sec::after{right:4px}
  .sec-t{position:absolute;top:-8px;left:10px;padding:0 6px;background:var(--bg);font-size:11px;font-weight:700;
    letter-spacing:.14em;text-transform:uppercase;cursor:pointer}
  .sec-t i{font-style:normal;margin-left:6px;font-size:9px;opacity:.7}
  .sec.col .grid{display:none}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px 4px;padding-bottom:8px}
  .cell{position:relative;display:flex;flex-direction:column;align-items:center}
  .cell.w2{grid-column:span 2}
  .ctl{position:relative;z-index:1;height:42px;display:flex;align-items:center;justify-content:center}
  .cell.w2 .ctl{height:62px}
  .lbl{margin-top:3px;font-size:9.5px;line-height:1.1;text-align:center;letter-spacing:.06em;text-transform:uppercase}
  .sec.flow .cell:not(.w2)::before{content:'';position:absolute;left:-3px;right:-3px;top:20px;height:2px;background:var(--flow);opacity:.8}

  /* pushbutton: split lens */
  .pb{width:46px;height:40px;box-sizing:border-box;padding:3px;display:flex;flex-direction:column;gap:2px;
    background:linear-gradient(#2b3138,#12161a);border:1px solid #000;border-radius:3px;cursor:pointer;
    box-shadow:0 1px 0 rgba(255,255,255,.18),inset 0 1px 0 rgba(255,255,255,.12);transition:transform .08s}
  .pb.bo{background:linear-gradient(#5a6066,#33383d)}
  .pb:active{transform:translateY(1px)}
  .pb.dn{box-shadow:inset 0 2px 4px rgba(0,0,0,.7)}
  .sg{flex:1;display:flex;align-items:center;justify-content:center;border-radius:2px;background:#1a1f24;color:#3c454d;
    font-size:8px;font-weight:700;letter-spacing:.05em;transition:background .15s,box-shadow .15s}
  .sg.am{background:#f0a800;color:#2a1a00;box-shadow:0 0 7px #ffb300}
  .sg.wh{background:#e8eef2;color:#1b2228;box-shadow:0 0 6px rgba(255,255,255,.6)}
  .sg.bl{background:#2d8cff;color:#fff;box-shadow:0 0 7px #2d8cff}
  .sg.gr{background:#2ec84a;color:#04210a;box-shadow:0 0 7px #2ec84a}

  /* metal toggle */
  .tg{position:relative;width:34px;height:40px;cursor:pointer}
  .tg .bz{position:absolute;left:50%;top:50%;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:50%;
    background:radial-gradient(circle at 35% 30%,#bfc4c8,#5a6066 55%,#23272b);border:1px solid #000;box-shadow:0 1px 2px rgba(0,0,0,.6)}
  .tg .lv{position:absolute;left:50%;top:50%;width:8px;height:13px;margin-left:-4px;transform-origin:50% 0;
    background:linear-gradient(90deg,#6c7379,#e4e8eb 45%,#7d848a);border-radius:3px 3px 4px 4px;
    box-shadow:0 1px 2px rgba(0,0,0,.6);transition:transform .15s}
  .tg .lv::after{content:'';position:absolute;left:-1px;bottom:-4px;width:10px;height:10px;border-radius:50%;
    background:radial-gradient(circle at 35% 30%,#fff,#9aa1a6 55%,#4b5258)}
  .tg.on .lv{transform:rotate(180deg)}

  /* guard cover */
  .gd{position:absolute;left:50%;top:50%;width:36px;height:28px;margin:-14px 0 0 -18px;box-sizing:border-box;
    background:rgba(214,40,40,.55);border:2px solid #b01818;border-radius:3px;box-shadow:0 2px 4px rgba(0,0,0,.6);
    cursor:pointer;transition:transform .2s,opacity .2s;transform-origin:50% 0}
  .gd.open{transform:translateY(-26px) scaleY(.35);opacity:.75}

  /* rotary knob */
  .kn{position:relative;width:92px;height:60px;cursor:pointer}
  .kn .dial{position:absolute;left:50%;top:50%;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;
    background:conic-gradient(#2a2f33,#7b838a,#2a2f33,#7b838a,#2a2f33);border:2px solid #0c0e10;
    box-shadow:0 2px 4px rgba(0,0,0,.6),inset 0 0 6px rgba(0,0,0,.6);transition:transform .25s}
  .kn .dial::after{content:'';position:absolute;left:50%;top:1px;width:3px;height:11px;margin-left:-1.5px;background:#fff;border-radius:1px}
  .kn .tk{position:absolute;left:50%;top:50%;width:2px;height:5px;margin-left:-1px;background:var(--ink);transform-origin:50% 0}
  .kn .kl{position:absolute;left:50%;top:50%;font-size:8px;font-weight:700;letter-spacing:.05em;white-space:nowrap}

  /* popup (ECAM / EICAS style) */
  .oh-popup{position:fixed;bottom:40px;left:50%;transform:translateX(-50%);padding:9px 18px;border-radius:4px;
    background:rgba(0,0,0,.9);border:1px solid #333;font:600 14px 'Consolas','Courier New',monospace;letter-spacing:.06em;z-index:999999}
  .oh-popup.airbus{color:#3dff5a}.oh-popup.boeing,.oh-popup.classic{color:#ffb000}.oh-popup.regional{color:#35e0ff}

  /* aircraft selector */
  .oh-sel{position:fixed;inset:0;background:rgba(0,0,0,.88);z-index:99999;display:none;flex-direction:column;align-items:center;
    padding-top:40px;color:#e9eef3;font-family:'Bahnschrift','Arial Narrow',Arial,sans-serif;overflow-y:auto}
  .oh-sel h2{margin:0 0 20px;font-size:24px;letter-spacing:.2em}
  .oh-cat{width:420px;margin-bottom:6px;border:1px solid #4a545c;border-radius:4px;background:#12161a}
  .oh-cat-h{padding:10px;cursor:pointer;display:flex;justify-content:space-between;font-size:17px;font-weight:700;letter-spacing:.1em}
  .oh-cat-c{display:none;padding:8px 10px;background:#1b2126;border-top:1px solid #333}
  .oh-ac{padding:9px;margin:5px 0;background:#2a3238;border:1px solid #55606a;border-radius:3px;cursor:pointer;font-size:15px;letter-spacing:.05em}
  .oh-ac:hover{background:#3a454d}
  `;
  css.textContent += `
  .sec{border-width:3px}
  .sec-t{top:-10px;font-size:12px}
  .sec.flow .cell:not(.w2)::before{height:4px;top:19px;opacity:.95}
  .lbl,.sec-t,.oh-title,.kl,.oh-head button{font-weight:800;-webkit-text-stroke:.45px currentColor}
  .lbl{font-size:10.5px}
  .sg{font-size:9px;font-weight:800;-webkit-text-stroke:.3px currentColor}
  .pb{border-width:2px}
  .tg .lv{width:9px;margin-left:-4.5px}
  .kn .tk{width:3px;height:6px;margin-left:-1.5px}
  .kn .dial::after{width:4px;margin-left:-2px}
  .gd{border-width:3px}
  .oh-popup{font-weight:800;-webkit-text-stroke:.3px currentColor}
  `;
  document.head.appendChild(css);

  // ============================================================
  //  POPUP  (+ announcement on the EICAS via window.GFSBus)
  // ============================================================
  let popupEl, popupTimer;
  function showPopup(msg, fam) {
    // announce on the EICAS module (it shows the latest message for ~6 s)
    try {
      const b = (window.GFSBus = window.GFSBus || {});
      (b.msgs = b.msgs || []).push({ t: Date.now(), text: String(msg).replace(/\s*→\s*/g, ' ').replace('…', '...') });
      if (b.msgs.length > 20) b.msgs.shift();
    } catch (e) {}
    if (popupEl) popupEl.remove();
    clearTimeout(popupTimer);
    popupEl = document.createElement('div');
    popupEl.className = 'oh-popup ' + (fam || 'airbus');
    popupEl.textContent = msg;
    document.body.appendChild(popupEl);
    popupTimer = setTimeout(() => popupEl && popupEl.remove(), 2500);
  }

  // ============================================================
  //  AIRCRAFT DATA
  //  item syntax:  p: pushbutton   t: toggle   g: guarded switch
  //                s: APU start    k: temp knob
  // ============================================================
  const APU_AB = ['APU', ['p:APU MASTER', 's:APU START']];
  const APU_BO = ['APU', ['p:APU SWITCH', 's:APU START']];
  const APU_RG = ['APU', ['t:APU MASTER', 's:APU START']];
  const CAB = ['CABIN TEMP', ['k:TEMP MODE']];
  const eng = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));

  const R_ELEC = ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2']];
  const R_FUEL = ['FUEL', ['t:L FUEL PUMP', 't:R FUEL PUMP', 't:X-FEED']];
  const R_AIR = ['AIR SYSTEMS', ['t:PACK L', 't:PACK R']];
  const R_LT = ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING']];
  const R_ICE = x => ['ANTI-ICE', ['t:ENG 1 ANTI-ICE', 't:ENG 2 ANTI-ICE', x]];

  const BO_LT5 = ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING', 't:TAXI']];
  const BO_ICE = ['ANTI-ICE', ['t:ENG ANTI-ICE', 't:WING ANTI-ICE']];
  const BO_ICE3 = ['ANTI-ICE', ['t:ENG 1 ANTI-ICE', 't:ENG 2 ANTI-ICE', 't:WING ANTI-ICE']];

  const AC = {
    // ---------- AIRBUS ----------
    'Airbus A220': { f: 'airbus', s: [
      ['EXT LT', ['t:BEACON', 't:NAV', 't:LAND']], APU_AB,
      ['FUEL', ['p:L FUEL PUMP', 'p:R FUEL PUMP', 'p:X-FEED']],
      ['AIR SYSTEMS', ['p:PACK 1', 'p:PACK 2']],
      ['ANTI-ICE', ['p:ENG ANTI-ICE', 'p:WING ANTI-ICE']], CAB ] },
    'Airbus A300': { f: 'airbus', s: [
      ['ELECTRICAL', ['p:BATTERY', 'p:GEN 1', 'p:GEN 2', 'p:APU GEN']],
      ['FUEL', ['p:L PUMP', 'p:CTR PUMP', 'p:R PUMP', 'p:X-FEED']],
      ['BLEED / PACKS', ['p:PACK L', 'p:PACK R', 'p:ENG 1 BLEED', 'p:ENG 2 BLEED']], APU_AB, CAB,
      ['ANTI-ICE', ['p:ENG 1 ANTI-ICE', 'p:ENG 2 ANTI-ICE', 'p:WING ANTI-ICE']],
      ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING']] ] },
    'Airbus A320': { f: 'airbus', s: [
      ['EXT LT', ['t:STROBE', 't:BEACON', 't:NAV & LOGO', 't:RWY TURN OFF', 't:LAND']],
      ['SIGNS', ['p:SEATBELTS', 'p:NO SMOKING', 'p:EMER EXIT LT']],
      ['APU / POWER', ['p:APU MASTER', 's:APU START', 'p:EXT PWR']],
      ['FUEL', ['p:L FUEL PUMP', 'p:R FUEL PUMP', 'p:X-FEED']],
      ['AIR COND / BLEED', ['p:PACK 1', 'p:PACK 2', 'p:ENG 1 BLEED', 'p:ENG 2 BLEED', 'p:X-BLEED']],
      ['ANTI-ICE / PROBE', ['p:ENG 1 ANTI-ICE', 'p:ENG 2 ANTI-ICE', 'p:PROBE/WINDOW HEAT']], CAB ] },
    'Airbus A330': { f: 'airbus', s: [
      ['EXT LT', ['t:STROBE', 't:BEACON', 't:NAV & LOGO', 't:LAND']],
      ['SIGNS', ['p:SEATBELTS', 'p:NO SMOKING']], APU_AB,
      ['FUEL', ['p:L FUEL PUMP', 'p:CTR FUEL PUMP', 'p:R FUEL PUMP', 'p:X-FEED']],
      ['AIR COND / BLEED', ['p:PACK 1', 'p:PACK 2', 'p:ENG 1 BLEED', 'p:ENG 2 BLEED', 'p:APU BLEED']],
      ['ANTI-ICE', ['p:ENG 1 ANTI-ICE', 'p:ENG 2 ANTI-ICE', 'p:WING ANTI-ICE']], CAB ] },
    'Airbus A340': { f: 'airbus', s: [
      ['EXT LT', ['t:STROBE', 't:BEACON', 't:NAV & LOGO', 't:LAND']],
      ['FUEL', [...eng(4, i => `p:ENG ${i} PUMP`), 'p:X-FEED']], APU_AB,
      ['BLEED / PACKS', eng(4, i => `p:PACK ${i}`)],
      ['ANTI-ICE', [...eng(4, i => `p:ENG ${i} ANTI-ICE`), 'p:WING ANTI-ICE']], CAB ] },
    'Airbus A350': { f: 'airbus', s: [
      ['EXT LT', ['t:BEACON', 't:NAV', 't:LAND']], APU_AB,
      ['FUEL', ['p:L FUEL PUMP', 'p:R FUEL PUMP', 'p:X-FEED']],
      ['AIR SYSTEMS', ['p:PACK 1', 'p:PACK 2', 'p:ENG BLEED']],
      ['ANTI-ICE', ['p:ENG ANTI-ICE', 'p:WING ANTI-ICE']], CAB ] },
    'Airbus A380': { f: 'airbus', s: [
      ['EXT LT', ['t:BEACON', 't:NAV & LOGO', 't:LAND']], APU_AB,
      ['FUEL', [...eng(4, i => `p:ENG ${i} PUMP`), 'p:X-FEED']],
      ['AIR SYSTEMS', [...eng(4, i => `p:PACK ${i}`), 'p:ENG BLEED']],
      ['ANTI-ICE', [...eng(4, i => `p:ENG ${i} ANTI-ICE`), 'p:WING ANTI-ICE']], CAB ] },

    // ---------- BOEING ----------
    'Boeing 737': { f: 'boeing', s: [
      ['ELECTRICAL', ['g:BATTERY', 'g:STANDBY PWR', 'p:GEN 1', 'p:GEN 2', 'p:APU GEN', 'p:EXT PWR', 'p:BUS TRANSFER']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']],
      ['AIR SYSTEMS', ['t:PACK L', 't:PACK R', 'p:BLEED AIR']],
      ['ANTI-ICE', ['t:ENG 1 ANTI-ICE', 't:ENG 2 ANTI-ICE', 't:WING ANTI-ICE', 't:PROBE HEAT']], APU_BO,
      ['LIGHTS', ['t:BEACON', 't:STROBE', 't:POSITION', 't:WING', 't:WHEEL WELL', 't:LANDING', 't:TAXI']], CAB ] },
    'Boeing 747': { f: 'boeing', s: [
      ['ELECTRICAL', [...eng(4, i => `p:GEN ${i}`), 'p:APU GEN']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR L PUMP', 't:CTR R PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 't:X-FEED']],
      ['HYDRAULICS', ['t:SYS A PUMP', 't:SYS B PUMP', 't:SYS C PUMP']], APU_BO,
      ['BLEED / PACKS', ['t:PACK L', 't:PACK C', 't:PACK R', ...eng(4, i => `t:ENG ${i} BLEED`), 't:APU BLEED']], BO_ICE,
      ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING', 't:TAXI', 't:LOGO', 't:WING', 't:RTO L', 't:RTO R']], CAB ] },
    'Boeing 757': { f: 'boeing', s: [
      ['ELECTRICAL', ['p:GEN 1', 'p:GEN 2', 'p:APU GEN']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']],
      ['HYDRAULICS', ['t:SYS A PUMP', 't:SYS B PUMP']], APU_BO,
      ['BLEED / PACKS', ['t:PACK L', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED', 't:APU BLEED']], BO_ICE, BO_LT5, CAB ] },
    'Boeing 767': { f: 'boeing', s: [
      ['ELECTRICAL', ['p:GEN 1', 'p:GEN 2', 'p:APU GEN']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR L PUMP', 't:CTR R PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']],
      ['HYDRAULICS', ['t:SYS L PUMP', 't:SYS R PUMP']], APU_BO,
      ['BLEED / PACKS', ['t:PACK L', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED', 't:APU BLEED']], BO_ICE, BO_LT5, CAB ] },
    'Boeing 777': { f: 'boeing', s: [
      ['ELECTRICAL', ['g:BATTERY', 'p:GEN 1', 'p:GEN 2', 'p:APU GEN']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']], APU_BO,
      ['AIR SYSTEMS', ['t:PACK L', 't:PACK R', 'p:BLEED AIR']],
      ['ANTI-ICE', ['t:ENG 1 ANTI-ICE', 't:ENG 2 ANTI-ICE', 't:WING ANTI-ICE']], CAB,
      ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING']] ] },
    'Boeing 787': { f: 'boeing', s: [
      ['ELECTRICAL', ['g:BATTERY', 'p:GEN 1', 'p:GEN 2', 'p:APU GEN']], APU_BO,
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']],
      ['AIR SYSTEMS', ['t:PACK L', 't:PACK R', 'p:BLEED AIR']],
      ['ANTI-ICE', ['t:ENG 1 ANTI-ICE', 't:ENG 2 ANTI-ICE', 't:WING ANTI-ICE']],
      ['LIGHTS', ['t:BEACON', 't:STROBE', 't:NAV', 't:LANDING']], CAB ] },

    // ---------- CLASSIC (beige panels) ----------
    'MD-11': { f: 'classic', s: [
      ['ELECTRICAL', ['p:BATTERY', 'p:APU GEN', 'p:GEN 1', 'p:GEN 2', 'p:GEN 3']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR FWD PUMP', 't:CTR AFT PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']], APU_AB,
      ['HYDRAULICS', ['t:HYD SYS 1', 't:HYD SYS 2', 't:HYD SYS 3']],
      ['BLEED / PACKS', ['t:PACK L', 't:PACK C', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED', 't:ENG 3 BLEED', 't:APU BLEED']],
      ['ANTI-ICE', ['t:ENG ANTI-ICE', 't:WING ANTI-ICE']], BO_LT5, CAB ] },
    'L-1011 TriStar': { f: 'classic', s: [
      ['ELECTRICAL', ['p:BATTERY', 'p:APU GEN', 'p:GEN 1', 'p:GEN 2', 'p:GEN 3']],
      ['FUEL', ['t:L FWD PUMP', 't:L AFT PUMP', 't:CTR FWD PUMP', 't:CTR AFT PUMP', 't:R FWD PUMP', 't:R AFT PUMP', 'p:X-FEED']],
      ['HYDRAULICS', eng(4, i => `t:HYD SYS ${i}`)],
      ['BLEED / PACKS', ['t:PACK L', 't:PACK C', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED', 't:ENG 3 BLEED', 't:APU BLEED']],
      ['ANTI-ICE', ['t:ENG ANTI-ICE', 't:WING ANTI-ICE']], BO_LT5, APU_AB, CAB ] },
    'DC-3': { f: 'classic', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2']],
      ['FUEL', ['t:L BOOST PUMP', 't:R BOOST PUMP', 'p:CROSSFEED']],
      ['ANTI-ICE', ['t:PITOT HEAT', 't:CARB HEAT']],
      ['LIGHTS', ['t:BEACON', 't:NAV', 't:LANDING']] ] },
    'Concorde': { f: 'classic', s: [
      ['ELECTRICAL', [...eng(4, i => `p:GEN ${i}`), 'p:BATTERY', 't:AC BUS 1', 't:AC BUS 2', 't:DC BUS 1', 't:DC BUS 2']],
      ['FUEL SYSTEM', [...eng(4, i => `t:FEED TANK ${i}`), 'p:TRANSFER FWD', 'p:TRANSFER AFT', 'p:TRIM TANK', 't:CROSSFEED 1-2', 't:CROSSFEED 3-4']],
      ['BLEED / PACKS', ['t:PACK 1', 't:PACK 2', ...eng(4, i => `t:ENG ${i} BLEED`)]],
      ['PRESSURIZATION', ['t:CABIN AUTO', 't:OUTFLOW VALVE', 't:DUMP']],
      ['HYDRAULICS', ['t:HYD A', 't:HYD B', 't:HYD C']],
      ['ENGINE CONTROL', ['p:IGNITION', 't:REHEAT', 't:INTAKE RAMP']],
      ['GROUND POWER', ['p:EXT PWR', 'p:AIR START']],
      ['ANTI-ICE', ['t:ENG ANTI-ICE', 't:WING ANTI-ICE', 't:PITOT HEAT']], BO_LT5 ] },

    // ---------- REGIONAL / TURBOPROP ----------
    'Dash-8 Q400': { f: 'regional', s: [R_ELEC, R_FUEL, R_AIR, R_ICE('t:PROP HEAT'), R_LT, CAB] },
    'ATR-72': { f: 'regional', s: [R_ELEC, R_FUEL, R_AIR, R_ICE('t:PROP HEAT'), R_LT, CAB] },
    'CRJ-700': { f: 'regional', s: [R_ELEC, R_FUEL, R_AIR, R_ICE('t:WING ANTI-ICE'), R_LT, CAB] },
    'CRJ-200': { f: 'regional', s: [R_ELEC, R_FUEL, R_AIR, R_ICE('t:WING ANTI-ICE'),
      ['LIGHTS', ['t:BEACON', 't:NAV', 't:LANDING']], CAB] },
    'Embraer E190': { f: 'regional', s: [R_ELEC, R_FUEL, R_AIR, R_ICE('t:WING ANTI-ICE'),
      ['LIGHTS', ['t:BEACON', 't:NAV', 't:LANDING']], CAB] },
    'Embraer E195-E2': { f: 'regional', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2', 't:APU GEN']],
      ['FUEL', ['t:L PUMP', 't:R PUMP', 'p:X-FEED']],
      ['BLEED / PACKS', ['t:PACK L', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED']], APU_RG,
      R_ICE('t:WING ANTI-ICE'), R_LT, CAB ] },
    'Embraer E175': { f: 'regional', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2']],
      ['FUEL', ['t:L PUMP', 't:R PUMP', 'p:X-FEED']],
      ['BLEED / PACKS', ['t:PACK L', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED']], APU_RG,
      R_ICE('t:WING ANTI-ICE'), R_LT, CAB ] },
    'Embraer ERJ170': { f: 'regional', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2']], CAB,
      ['FUEL', ['t:L PUMP', 't:R PUMP', 'p:X-FEED']],
      ['BLEED / PACKS', ['t:PACK L', 't:PACK R', 't:ENG 1 BLEED', 't:ENG 2 BLEED']], APU_RG,
      R_ICE('t:WING ANTI-ICE'), R_LT ] },
    'ATR-42': { f: 'regional', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2', 't:EXT PWR']],
      ['FUEL', ['t:L FUEL PUMP', 't:R FUEL PUMP', 'p:X-FEED']],
      ['HYDRAULICS', ['t:HYD PUMP 1', 't:HYD PUMP 2']],
      ['BLEED / AIR', ['t:ENG 1 BLEED', 't:ENG 2 BLEED', 't:PACK 1', 't:PACK 2']],
      R_ICE('t:WING ANTI-ICE'), BO_LT5, CAB ] },
    'Saab 340': { f: 'regional', s: [
      ['ELECTRICAL', ['t:BATTERY', 't:GEN 1', 't:GEN 2', 't:EXT PWR']],
      ['FUEL', ['t:L PUMP', 't:R PUMP', 'p:CROSSFEED']],
      ['ENGINE / PROP', ['t:AUTO IGNITION', 't:L CONDITION', 't:R CONDITION', 't:PROP SYNC']],
      ['BLEED / AIR', ['t:L BLEED', 't:R BLEED', 't:PACK']],
      ['DE-ICE', ['t:PROP DE-ICE', 't:WING BOOTS', 't:ENG ANTI-ICE', 't:PITOT HEAT']],
      ['PRESSURIZATION', ['t:AUTO PRESS', 't:DUMP']], BO_LT5 ] }
  };

  const categories = {
    'Airbus': ['Airbus A220', 'Airbus A300', 'Airbus A320', 'Airbus A330', 'Airbus A340', 'Airbus A350', 'Airbus A380'],
    'Boeing': ['Boeing 737', 'Boeing 747', 'Boeing 757', 'Boeing 767', 'Boeing 777', 'Boeing 787'],
    'McDonnell Douglas': ['MD-11', 'DC-3'],
    'Embraer': ['Embraer ERJ170', 'Embraer E175', 'Embraer E195-E2', 'Embraer E190'],
    'Turboprops': ['ATR-72', 'ATR-42', 'Dash-8 Q400', 'Saab 340'],
    'Other': ['Concorde', 'CRJ-200', 'CRJ-700', 'L-1011 TriStar']
  };

  let currentAircraft = 'Boeing 777';

  // ============================================================
  //  HELPERS
  // ============================================================
  function el(tag, cls, txt) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (txt != null) e.textContent = txt;
    return e;
  }

  const LIGHT_KEY = { 'STROBE': 'strobe', 'BEACON': 'beacon', 'NAV': 'navigation', 'POSITION': 'navigation',
    'NAV & LOGO': 'navigation', 'LANDING': 'landing', 'LAND': 'landing', 'TAXI': 'taxi', 'RWY TURN OFF': 'taxi' };

  function describe(label, s) {
    const u = label.toUpperCase();
    if (u === 'X-FEED') return 'CROSSFEED ' + (s ? 'OPEN' : 'CLOSED');
    if (u === 'X-BLEED') return 'X-BLEED ' + (s ? 'OPEN' : 'SHUT');
    if (/CROSSFEED/.test(u)) return u + ' ' + (s ? 'OPEN' : 'CLOSED');
    if (u === 'EMER EXIT LT') return u + ' ' + (s ? 'ARMED' : 'OFF');
    if (u === 'CABIN AUTO' || u === 'AUTO PRESS') return 'CABIN MODE ' + (s ? 'AUTO' : 'MANUAL');
    return u + ' ' + (s ? 'ON' : 'OFF');
  }

  function onAction(label, s, fam) {
    const k = LIGHT_KEY[label];
    if (k) { try { geofs.aircraft.instance.lights[k] = s; } catch (e) {} }
    showPopup(describe(label, s), fam);
  }

  // ---- pushbutton (split lens) ----
  function pushCtl(ctl, label, fam, start) {
    const b = el('div', 'pb' + (fam === 'airbus' ? '' : ' bo'));
    const top = el('div', 'sg'), bot = el('div', 'sg');
    b.append(top, bot);
    let s = false, timer;
    function draw(avail) {
      top.className = 'sg'; bot.className = 'sg';
      top.textContent = start ? 'AVAIL' : 'FAULT';
      if (start) {
        if (avail) top.classList.add('gr');
        bot.textContent = 'ON'; if (s) bot.classList.add('bl');
      } else if (fam === 'airbus') {
        bot.textContent = s ? 'ON' : 'OFF'; bot.classList.add(s ? 'bl' : 'wh');
      } else {
        bot.textContent = 'ON'; if (s) bot.classList.add('bl');
      }
      b.classList.toggle('dn', s);
    }
    draw(false);
    b.onclick = () => {
      playClick();
      s = !s; clearTimeout(timer); draw(false);
      if (start) {
        if (s) {
          showPopup('APU STARTING…', fam);
          timer = setTimeout(() => { draw(true); showPopup('APU → RUNNING', fam); playChime(); }, 2000);
        } else showPopup('APU → SHUTDOWN', fam);
      } else onAction(label, s, fam);
    };
    ctl.appendChild(b);
  }

  // ---- toggle / guarded toggle ----
  function toggleCtl(ctl, label, fam, guarded) {
    const t = el('div', 'tg');
    t.append(el('div', 'bz'), el('div', 'lv'));
    let s = false, armed = !guarded;
    t.onclick = () => {
      playClick();
      if (!armed) return;
      s = !s; t.classList.toggle('on', s);
      onAction(label, s, fam);
    };
    ctl.appendChild(t);
    if (guarded) {
      const g = el('div', 'gd');
      g.onclick = () => { playClick(); armed = !armed; g.classList.toggle('open', armed); };
      ctl.appendChild(g);
    }
  }

  // ---- cabin temp knob ----
  function knobCtl(ctl, label, fam) {
    const k = el('div', 'kn');
    const dial = el('div', 'dial');
    const modes = ['COLD', 'WARM', 'HOT'], angles = [-60, 0, 60];
    const pos = [[-30, -14], [0, -27], [30, -14]];
    angles.forEach(a => {
      const tk = el('div', 'tk');
      tk.style.transform = `rotate(${a}deg) translateY(-23px)`;
      k.appendChild(tk);
    });
    modes.forEach((m, i) => {
      const l = el('div', 'kl', m);
      l.style.transform = `translate(-50%,-50%) translate(${pos[i][0]}px,${pos[i][1]}px)`;
      k.appendChild(l);
    });
    k.appendChild(dial);
    let idx = 1;
    dial.style.transform = `rotate(${angles[idx]}deg)`;
    k.onclick = () => {
      playClick();
      idx = (idx + 1) % 3;
      dial.style.transform = `rotate(${angles[idx]}deg)`;
      showPopup('CABIN TEMP → ' + modes[idx], fam);
    };
    ctl.appendChild(k);
  }

  // ============================================================
  //  PANEL
  // ============================================================
  const panel = el('div', 'oh-panel');
  panel.innerHTML = `
    <div class="oh-head" id="oh-head">
      <div class="oh-title" id="oh-title"></div>
      <div>
        <button id="oh-select">SELECT A/C</button>
        <button id="oh-night" title="Backlit night mode">☾</button>
        <button id="oh-min">–</button>
      </div>
    </div>`;
  const body = el('div', 'oh-body');
  panel.appendChild(body);
  document.body.appendChild(panel);

  // collapse the whole panel to just its title bar (state is remembered; double-click the title bar also toggles)
  const COLL_KEY = 'gfs-ovhd-collapsed';
  const minBtn = document.getElementById('oh-min');
  function setCollapsed(c) {
    panel.classList.toggle('collapsed', c);
    minBtn.textContent = c ? '+' : '–';
    minBtn.title = c ? 'Expand overhead panel' : 'Collapse overhead panel';
    try { localStorage.setItem(COLL_KEY, c ? '1' : '0'); } catch (e) {}
  }
  const toggleCollapsed = () => { playClick(); setCollapsed(!panel.classList.contains('collapsed')); };
  minBtn.onclick = toggleCollapsed;
  document.getElementById('oh-head').addEventListener('dblclick', e => { if (!e.target.closest('button')) toggleCollapsed(); });
  let wasCollapsed = false; try { wasCollapsed = localStorage.getItem(COLL_KEY) === '1'; } catch (e) {}
  setCollapsed(wasCollapsed);
  document.getElementById('oh-night').onclick = () => {
    playClick();
    panel.classList.toggle('night');
  };

  // dragging (header only)
  let dragging = false, offX = 0, offY = 0;
  document.getElementById('oh-head').addEventListener('mousedown', e => {
    if (e.target.closest('button')) return;
    dragging = true;
    const r = panel.getBoundingClientRect();
    offX = e.clientX - r.left; offY = e.clientY - r.top;
    panel.style.right = 'auto';
    panel.style.left = r.left + 'px'; panel.style.top = r.top + 'px';
    e.preventDefault();
  });
  document.addEventListener('mouseup', () => dragging = false);
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    panel.style.left = (e.clientX - offX) + 'px';
    panel.style.top = (e.clientY - offY) + 'px';
  });

  // ============================================================
  //  OVERHEAD BUILDER
  // ============================================================
  function loadOverhead() {
    const def = AC[currentAircraft];
    body.innerHTML = '';
    if (!def) return;
    panel.dataset.fam = def.f;
    document.getElementById('oh-title').textContent = currentAircraft.toUpperCase() + ' OVERHEAD';

    def.s.forEach(([title, items]) => {
      const sec = el('div', 'sec' + (/FUEL|ELEC|HYD|BLEED|AIR/i.test(title) ? ' flow' : ''));
      const h = el('div', 'sec-t', title);
      const arrow = el('i', null, '▼');
      h.appendChild(arrow);
      h.onclick = () => {
        playClick();
        const c = sec.classList.toggle('col');
        arrow.textContent = c ? '▶' : '▼';
      };
      const grid = el('div', 'grid');

      items.forEach(spec => {
        const i = spec.indexOf(':');
        const kind = spec.slice(0, i), label = spec.slice(i + 1);
        const cell = el('div', 'cell' + (kind === 'k' ? ' w2' : ''));
        const ctl = el('div', 'ctl');
        cell.appendChild(ctl);
        if (kind === 'p') pushCtl(ctl, label, def.f, false);
        else if (kind === 's') pushCtl(ctl, label, def.f, true);
        else if (kind === 't') toggleCtl(ctl, label, def.f, false);
        else if (kind === 'g') toggleCtl(ctl, label, def.f, true);
        else if (kind === 'k') knobCtl(ctl, label, def.f);
        cell.appendChild(el('div', 'lbl', label));
        grid.appendChild(cell);
      });

      sec.append(h, grid);
      body.appendChild(sec);
    });
  }

  // ============================================================
  //  AIRCRAFT SELECTOR
  // ============================================================
  const sel = el('div', 'oh-sel');
  sel.appendChild(el('h2', null, 'SELECT AIRCRAFT'));
  Object.keys(categories).forEach(cat => {
    const wrap = el('div', 'oh-cat');
    const h = el('div', 'oh-cat-h', cat);
    const arrow = el('span', null, '▶');
    h.appendChild(arrow);
    const c = el('div', 'oh-cat-c');
    categories[cat].forEach(ac => {
      const b = el('div', 'oh-ac', ac);
      b.onclick = () => {
        playClick();
        currentAircraft = ac;
        sel.style.display = 'none';
        loadOverhead();
      };
      c.appendChild(b);
    });
    h.onclick = () => {
      const open = c.style.display !== 'block';
      c.style.display = open ? 'block' : 'none';
      arrow.textContent = open ? '▼' : '▶';
    };
    wrap.append(h, c);
    sel.appendChild(wrap);
  });
  sel.onclick = e => { if (e.target === sel) sel.style.display = 'none'; };
  document.body.appendChild(sel);
  document.getElementById('oh-select').onclick = () => { playClick(); sel.style.display = 'flex'; };

  loadOverhead();
})();
} catch (e) { console.error('[GeoFS Suite] Overhead panel module failed', e); }
}
gfsLaunch('overhead panel', GFS_CONFIG.overhead, gfsStartOverhead, function () { return !!document.querySelector('.oh-panel, #oh-head'); });
