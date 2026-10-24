// lib/atcf.js — ATCF a-deck parsing + storm building. Pure functions, no network, unit-tested offline.
import { gunzipSync } from 'node:zlib';
import { toNum, categoryOf } from './logic.js';

const H = 3.6e6;

export const BASINS = ['al', 'ep', 'cp', 'wp', 'io', 'sh'];
// ATCF basin -> invest/storm suffix letter (io is A or B depending on the sea, so none)
const SUFFIX = { al: 'L', ep: 'E', cp: 'C', wp: 'W', io: '', sh: 'S' };

// Official forecast aids first (NHC/CPHC = OFCL, JTWC = JTWC). Invests have no official
// forecast, so fall back to model consensus aids, best first.
export const OFFICIAL_TECHS = ['OFCL', 'JTWC'];
export const GUIDANCE_TECHS = ['OFCI', 'TVCN', 'TVCE', 'TVCX', 'HCCA', 'CONW', 'TCON', 'ICON', 'AVNO', 'AVNI', 'EMXI', 'ECMF', 'NVGM', 'EGRR', 'UKMI', 'AEMN', 'AC00'];
// never a forecast, whatever the tau
const NOT_A_FORECAST = new Set(['CARQ', 'BEST', 'WRNG']);
// single ensemble members (AP01..AP30, NP12, CP05 ...): one member is not a forecast
const ENSEMBLE_MEMBER = /^[A-Z]{1,2}P\d{2}$/;

// JTWC/NCEP vitals lines carry TY = "XX": derive a usable class from the wind instead.
export function normalizeType(type, kt, isInvest) {
  if (type && !['XX', 'NONE'].includes(type)) return type;
  if (isInvest) return 'DB';
  const c = categoryOf(kt).key;
  return c === 'unknown' ? null : c;
}

export const isInvestNumber = (n) => n >= 90 && n <= 99;

// ---- low-level parsing ---------------------------------------------------------
// ATCF lat/lon are tenths of a degree with a hemisphere letter: "123N" -> 12.3, "0456W" -> -45.6
export function parseLatLon(s, pos, neg) {
  const m = String(s ?? '').trim().match(/^(\d{1,4})([NSEW])$/i);
  if (!m) return null;
  const v = Number(m[1]) / 10;
  const hemi = m[2].toUpperCase();
  return hemi === pos ? v : hemi === neg ? -v : null;
}

export function parseDtg(s) {
  const m = String(s ?? '').trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) : NaN;
}

// Accepts gzip or plain bytes (some servers decompress on the fly).
export function decodeAdeck(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return (b.length > 2 && b[0] === 0x1f && b[1] === 0x8b ? gunzipSync(b) : b).toString('utf8');
}

const pos = (v) => (v != null && v > 0 ? v : null);

// a-deck columns (0-based): 0 BASIN, 1 CY, 2 YYYYMMDDHH, 4 TECH, 5 TAU, 6 LAT, 7 LON, 8 VMAX,
// 9 MSLP, 10 TY, 11 RAD (34/50/64), 13-16 RAD1-4 (NE,SE,SW,NW nm), 20 GUSTS, 27 STORMNAME.
// A fix is repeated once per wind-radius threshold; those lines are merged into one entry.
export function parseAdeck(text) {
  const byKey = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = line.split(',').map((x) => x.trim());
    if (c.length < 11) continue;
    const dtg = parseDtg(c[2]);
    const tau = toNum(c[5]);
    const lat = parseLatLon(c[6], 'N', 'S');
    const lon = parseLatLon(c[7], 'E', 'W');
    if (!Number.isFinite(dtg) || tau == null || lat == null || lon == null) continue;
    const tech = c[4].toUpperCase();
    const key = `${tech}|${dtg}|${tau}`;
    let e = byKey.get(key);
    if (!e) {
      e = {
        basin: c[0].toLowerCase(), cy: c[1], dtg, tech, tau, lat, lon,
        kt: pos(toNum(c[8])), pressure: pos(toNum(c[9])), type: c[10].toUpperCase() || null,
        gustKt: pos(toNum(c[20])), name: c[27] || '', radii: {},
      };
      byKey.set(key, e);
    }
    if (!e.name && c[27]) e.name = c[27];
    const rad = toNum(c[11]);
    const q = [toNum(c[13]), toNum(c[14]), toNum(c[15]), toNum(c[16])];
    if ([34, 50, 64].includes(rad) && q.some((v) => v > 0)) {
      e.radii[`r${rad}`] = { ne: q[0] ?? 0, se: q[1] ?? 0, sw: q[2] ?? 0, nw: q[3] ?? 0 };
    }
  }
  return [...byKey.values()];
}

// ---- directory listing (NHC aid_public) ---------------------------------------
// Returns [{ basin, nn, year, mtime }] for every a-deck file in an Apache-style index page.
export function parseListing(html) {
  const out = new Map();
  const re = /href="a([a-z]{2})(\d{2})(\d{4})\.dat(?:\.gz)?"/gi;
  let m;
  while ((m = re.exec(html))) {
    const basin = m[1].toLowerCase();
    if (!BASINS.includes(basin)) continue;
    const near = html.slice(m.index, m.index + 300);
    const d = near.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/);
    const mtime = d ? Date.parse(`${d[1]}T${d[2]}:00Z`) : NaN;
    out.set(`${basin}${m[2]}${m[3]}`, { basin, nn: m[2], year: m[3], mtime });
  }
  return [...out.values()];
}

// ---- names ----------------------------------------------------------------------
const UNITS = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN', 'ELEVEN',
  'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
const TENS = { TWENTY: 20, THIRTY: 30, FORTY: 40, FIFTY: 50, SIXTY: 60, SEVENTY: 70, EIGHTY: 80, NINETY: 90 };
const GENERIC_NAMES = new Set(['', 'INVEST', 'NONAME', 'UNNAMED', 'NAMELESS', 'XXXXXXXXX']);

function wordsToNumber(w) {
  const i = UNITS.indexOf(w);
  if (i > 0) return i;
  for (const [t, n] of Object.entries(TENS)) {
    if (w === t) return n;
    if (w.startsWith(t)) {
      const u = UNITS.indexOf(w.slice(t.length));
      if (u > 0) return n + u;
    }
  }
  return null;
}

// every spelled-out number 1..99 ("TWENTYTHREE"), to recognise numbered depressions even when
// the name field is cut short ("TWENTY-TH" = first 9 characters of "TWENTY-THREE")
const NUMBER_WORDS = (() => {
  const out = UNITS.slice(1);
  for (const t of Object.keys(TENS)) {
    out.push(t);
    for (const u of UNITS.slice(1, 10)) out.push(t + u);
  }
  return out;
})();
const isNumberWord = (w) => wordsToNumber(w) != null || (w.length >= 4 && NUMBER_WORDS.some((x) => x.startsWith(w)));

export function displayName({ rawName, basin, nn, isInvest }) {
  const suf = SUFFIX[basin] ?? '';
  const num = Number(nn);
  if (isInvest) return `Invest ${num}${suf}`;
  const raw = String(rawName ?? '').trim().toUpperCase();
  const squashed = raw.replace(/-/g, '');
  if (GENERIC_NAMES.has(raw) || /^\d{1,2}[A-Z]$/.test(raw) || isNumberWord(squashed)) return `Tropical Depression ${num}${suf}`;
  return raw.split(/([- ])/).map((p) => (p.length > 1 ? p[0] + p.slice(1).toLowerCase() : p)).join('');
}

// ---- storm building ---------------------------------------------------------------
export function deriveStatus(lastObservedMs, nowMs, staleHours = 12) {
  return (nowMs - lastObservedMs) / H <= staleHours ? 'active' : 'ended';
}

function observedTrack(entries) {
  // CARQ = the analysed position at each cycle (tau 0) plus the few hours before it (tau < 0).
  const pts = new Map();
  for (const e of entries) {
    if (e.tech === 'CARQ' && e.tau <= 0) pts.set(e.dtg + e.tau * H, { ...e, t: e.dtg + e.tau * H });
  }
  if (!pts.size) {
    // no CARQ lines: use the tau-0 line of the newest cycle, whichever aid wrote it
    const zero = entries.filter((e) => e.tau === 0);
    const newest = zero.reduce((m, e) => Math.max(m, e.dtg), -Infinity);
    const e = zero.find((x) => x.dtg === newest);
    if (e) pts.set(e.dtg, { ...e, t: e.dtg });
  }
  return [...pts.values()].sort((a, b) => a.t - b.t);
}

function pickForecast(entries, afterMs) {
  for (const tech of [...OFFICIAL_TECHS, ...GUIDANCE_TECHS]) {
    const mine = entries.filter((e) => e.tech === tech && e.tau > 0);
    if (!mine.length) continue;
    const cycle = mine.reduce((m, e) => Math.max(m, e.dtg), -Infinity);
    const points = mine
      .filter((e) => e.dtg === cycle)
      .map((e) => ({ t: e.dtg + e.tau * H, lat: e.lat, lon: e.lon, kt: e.kt, type: e.type, radii: e.radii }))
      .filter((p) => p.t > afterMs)
      .sort((a, b) => a.t - b.t);
    if (points.length) return { tech, cycle, points };
  }
  // Unknown aid names (mirrors differ): take the aid with the longest forecast at its newest cycle,
  // so an active system is never left without a track. The aid's name stays visible in forecastSource.
  let best = null;
  const techs = new Set(entries.filter((e) => e.tau > 0 && !NOT_A_FORECAST.has(e.tech) && !ENSEMBLE_MEMBER.test(e.tech)).map((e) => e.tech));
  for (const tech of techs) {
    const mine = entries.filter((e) => e.tech === tech && e.tau > 0);
    const cycle = mine.reduce((m, e) => Math.max(m, e.dtg), -Infinity);
    const points = mine
      .filter((e) => e.dtg === cycle)
      .map((e) => ({ t: e.dtg + e.tau * H, lat: e.lat, lon: e.lon, kt: e.kt, type: e.type, radii: e.radii }))
      .filter((p) => p.t > afterMs)
      .sort((a, b) => a.t - b.t);
    if (points.length >= 3 && (!best || points.length > best.points.length)) best = { tech, cycle, points };
  }
  return best;
}

// For the dry-run log: which of the aids we rely on are in the file, and what else is there.
export function techSummary(entries) {
  const count = new Map();
  for (const e of entries) if (e.tau > 0) count.set(e.tech, (count.get(e.tech) ?? 0) + 1);
  const wanted = [...OFFICIAL_TECHS, ...GUIDANCE_TECHS];
  const have = wanted.filter((t) => count.has(t)).map((t) => `${t}:${count.get(t)}`);
  const other = [...count].filter(([t]) => !wanted.includes(t) && !ENSEMBLE_MEMBER.test(t) && !NOT_A_FORECAST.has(t))
    .sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t, c]) => `${t}:${c}`);
  const members = [...count.keys()].filter((t) => ENSEMBLE_MEMBER.test(t)).length;
  return `forecast aids [${have.join(' ') || 'none of JTWC/OFCL/consensus'}] other [${other.join(' ') || '-'}] ensemble members: ${members}`;
}

// meta = { basin, nn, year, source }.  Returns null when the file has no usable position.
export function buildStormFromAdeck(entries, meta, nowMs, staleHours = 12) {
  const observed = observedTrack(entries);
  if (!observed.length) return null;
  const last = observed.at(-1);
  const number = Number(meta.nn);
  const isInvest = isInvestNumber(number);
  const status = deriveStatus(last.t, nowMs, staleHours);
  const fc = status === 'active' ? pickForecast(entries, last.t) : null;
  const forecast = fc ? fc.points.map((p) => ({ ...p, type: normalizeType(p.type, p.kt, isInvest) })) : [];
  const rawName = [...entries].reverse().map((e) => e.name).find((n) => n && !GENERIC_NAMES.has(n.toUpperCase())) ?? null;
  const peak = (arr) => arr.reduce((m, p) => (p.kt != null && p.kt > m ? p.kt : m), 0) || null;
  return {
    id: `${meta.basin}${meta.nn}${meta.year}`,
    name: displayName({ rawName, basin: meta.basin, nn: meta.nn, isInvest }),
    rawName,
    basin: meta.basin,
    number,
    year: Number(meta.year),
    isInvest,
    source: meta.source ?? null,
    status,
    // first fix of the file (meta.startedAt comes from the file head when only the tail was
    // downloaded): lets a re-used invest number (90-99) count as a new system
    startedAt: meta.startedAt ?? observed[0].t,
    lastAdvisory: last.t,
    current: {
      t: last.t, lat: last.lat, lon: last.lon, kt: last.kt,
      category: isInvest ? 'DB' : categoryOf(last.kt).key,
      type: normalizeType(last.type, last.kt, isInvest), // DB, LO, TD, TS, TY, HU, ST, SD, SS, EX ...
      gustKt: last.gustKt, pressure: last.pressure, radii: last.radii,
    },
    peakKt: peak(observed),
    forecastPeakKt: peak(forecast),
    forecastSource: fc?.tech ?? null, // OFCL / JTWC, or a model consensus aid for invests
    forecastCycle: fc?.cycle ?? null,
    observed: observed.map((p) => ({ t: p.t, lat: p.lat, lon: p.lon, kt: p.kt, type: normalizeType(p.type, p.kt, isInvest) })),
    forecast,
    forecastTrack: forecast, // alias of `forecast`
    updatedAt: nowMs,
  };
}
