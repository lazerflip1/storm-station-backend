// lib/xweather.js — Xweather /tropicalcyclones response -> StormStation storm document.
// Pure functions, no network, unit-testable offline. Output keeps the shape the old ATCF builder
// produced (current / observed / forecast / forecastTrack ...), so lib/logic.js and the app need no changes.
import { toNum, categoryOf } from './logic.js';

const H = 3.6e6;

export const BASINS = ['al', 'ep', 'cp', 'wp', 'io', 'sh'];
// basin -> invest/storm suffix letter (io is A or B depending on the sea, so none)
const SUFFIX = { al: 'L', ep: 'E', cp: 'C', wp: 'W', io: '', sh: 'S' };
// Who issues the official forecast in each basin (Xweather merges NHC, CPHC and JTWC)
const FORECAST_CENTER = { al: 'NHC', ep: 'NHC', cp: 'CPHC', wp: 'JTWC', io: 'JTWC', sh: 'JTWC' };

// Xweather storm types -> the ATCF-style codes the app already knows
const TYPE_MAP = { H: 'HU', STY: 'ST', I: 'DB', WV: 'DB' };

export const isInvestNumber = (n) => n >= 90 && n <= 99;

export function normalizeType(type, kt, isInvest) {
  if (isInvest) return 'DB';
  const t = String(type ?? '').toUpperCase();
  if (t && !['XX', 'NONE'].includes(t)) return TYPE_MAP[t] ?? t;
  const c = categoryOf(kt).key;
  return c === 'unknown' ? null : c;
}

// ---- ids & names -----------------------------------------------------------------
// Xweather id "2026-EP-06" -> { year: '2026', basin: 'ep', nn: '06' }
export function parseXweatherId(id, profile = {}) {
  const m = String(id ?? '').trim().match(/^(\d{4})-([A-Za-z]{2})-(\d{1,2})$/);
  const year = m?.[1] ?? (profile.year != null ? String(profile.year) : null);
  const basin = (m?.[2] ?? profile.basinOrigin ?? '').toLowerCase();
  const n = m?.[3] ?? (profile.event != null ? String(profile.event) : null);
  if (!year || !basin || n == null) return null;
  return { year, basin, nn: n.padStart(2, '0') };
}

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

// Xweather names an unnamed system with its number: "Four", "Six-E", "Twentythree"
export function displayName({ rawName, basin, nn, isInvest }) {
  const suf = SUFFIX[basin] ?? '';
  const num = Number(nn);
  if (isInvest) return `Invest ${num}${suf}`;
  const raw = String(rawName ?? '').trim();
  const up = raw.toUpperCase();
  const base = up.replace(/-[A-Z]$/, '').replace(/-/g, '');
  if (GENERIC_NAMES.has(up) || /^\d{1,2}[A-Z]?$/.test(up) || wordsToNumber(base) != null) {
    return `Tropical Depression ${num}${suf}`;
  }
  return raw.split(/([- ])/).map((p) => (p.length > 1 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p)).join('');
}

export function deriveStatus(lastObservedMs, nowMs, staleHours = 24) {
  return (nowMs - lastObservedMs) / H <= staleHours ? 'active' : 'ended';
}

// ---- point conversion --------------------------------------------------------------
const posInt = (v) => {
  const n = toNum(v);
  return n != null && n > 0 ? Math.round(n) : null;
};

function latLon(p) {
  const lat = toNum(p?.loc?.lat ?? p?.location?.coordinates?.[1]);
  const lon = toNum(p?.loc?.long ?? p?.location?.coordinates?.[0]);
  return lat == null || lon == null ? null : { lat, lon };
}

// windRadii: [{ windSpeedKTS: 34|50|64, quadrants: { ne: { distanceNM }, se, sw, nw } }]
// -> { r34: { ne, se, sw, nw }, ... } in nautical miles (same units the ATCF builder used)
export function radiiFrom(windRadii) {
  const out = {};
  if (!Array.isArray(windRadii)) return out;
  for (const w of windRadii) {
    const kt = Math.round(Number(w?.windSpeedKTS));
    if (![34, 50, 64].includes(kt) || !w?.quadrants) continue;
    const nm = (k) => toNum(w.quadrants[k]?.distanceNM) ?? 0;
    const q = { ne: nm('ne'), se: nm('se'), sw: nm('sw'), nw: nm('nw') };
    if (Object.values(q).some((v) => v > 0)) out[`r${kt}`] = q;
  }
  return out;
}

function toPoint(p, isInvest) {
  const t = Number(p?.timestamp) * 1000; // Xweather timestamps are unix seconds
  const ll = latLon(p);
  if (!Number.isFinite(t) || !ll) return null;
  const d = p.details ?? {};
  const kt = posInt(d.windSpeedKTS);
  return {
    t, lat: ll.lat, lon: ll.lon, kt,
    type: normalizeType(d.stormType, kt, isInvest),
    gustKt: posInt(d.gustSpeedKTS),
    pressure: posInt(d.pressureMB),
    radii: radiiFrom(d.windRadii),
    movement: d.movement?.speedKTS != null
      ? { deg: toNum(d.movement.directionDEG), kt: toNum(d.movement.speedKTS) }
      : null,
  };
}

// ---- optional geometry (Firestore has no nested arrays, so GeoJSON is flattened) ---------
function coneFrom(cone) {
  const g = cone?.geometry ?? cone;
  const ring = (r) => (Array.isArray(r) ? r.filter((c) => Array.isArray(c) && c.length >= 2).map(([lon, lat]) => ({ lat, lon })) : []);
  if (g?.type === 'Polygon') return [{ ring: ring(g.coordinates?.[0]) }];
  if (g?.type === 'MultiPolygon') return (g.coordinates ?? []).map((poly) => ({ ring: ring(poly?.[0]) }));
  return [];
}

function alertsFrom(list) {
  if (!Array.isArray(list)) return null;
  const out = list
    .map((a) => ({
      type: a?.alertType ?? null, // TR.A / TR.W / HU.A / HU.W
      points: (a?.coords?.coordinates ?? []).filter((c) => Array.isArray(c) && c.length >= 2).map(([lon, lat]) => ({ lat, lon })),
    }))
    .filter((a) => a.type && a.points.length);
  return out.length ? out : null;
}

// ---- storm building ---------------------------------------------------------------------
const peak = (arr) => arr.reduce((m, p) => (p.kt != null && p.kt > m ? p.kt : m), 0) || null;

// raw = one element of the Xweather `response` array. Returns null when it has no usable position.
export function buildStormFromXweather(raw, nowMs, staleHours = 24) {
  const ids = parseXweatherId(raw?.id, raw?.profile);
  if (!ids) return null;
  const profile = raw.profile ?? {};
  const number = Number(ids.nn);

  // track + current fix, oldest first, one entry per timestamp (the docs say "descending", the sample is ascending).
  // Archived (ended) storms come with position = null: their newest track point is the last fix.
  const rawPts = [...(raw.track ?? []), ...(raw.position ? [raw.position] : [])]
    .filter((p) => Number.isFinite(Number(p?.timestamp)));
  const newestRaw = rawPts.reduce((m, p) => (m == null || p.timestamp > m.timestamp ? p : m), null);
  if (!newestRaw) return null;
  const posType = String(newestRaw.details?.stormType ?? '').toUpperCase();
  const isInvest = isInvestNumber(number) || ['DB', 'I'].includes(posType);

  const byT = new Map();
  for (const p of rawPts) {
    const pt = toPoint(p, isInvest);
    if (pt) byT.set(pt.t, pt);
  }
  const all = [...byT.values()].sort((a, b) => a.t - b.t);
  if (!all.length) return null;
  const last = all.at(-1);

  const status = raw.profile?.isActive !== false && deriveStatus(last.t, nowMs, staleHours) === 'active' ? 'active' : 'ended';

  const forecast = status === 'active'
    ? (raw.forecast ?? [])
      .map((p) => toPoint(p, isInvest))
      .filter((p) => p && p.t > last.t)
      .sort((a, b) => a.t - b.t)
      .map(({ t, lat, lon, kt, type, radii }) => ({ t, lat, lon, kt, type, radii }))
    : [];

  const cone = status === 'active' ? coneFrom(raw.errorCone) : [];
  const cat = isInvest ? 'DB' : categoryOf(last.kt).key;
  const profileMax = posInt(profile.windSpeed?.maxKTS);
  const startedAt = Number(profile.lifespan?.startTimestamp) * 1000 || all[0].t;
  const endedAt = Number(profile.lifespan?.endTimestamp) * 1000 || last.t;

  return {
    id: `${ids.basin}${ids.nn}${ids.year}`, // same id format as before: wp232026
    xweatherId: raw.id,
    name: displayName({ rawName: profile.name, basin: ids.basin, nn: ids.nn, isInvest }),
    rawName: profile.name ?? null,
    basin: ids.basin,
    number,
    year: Number(ids.year),
    isInvest,
    source: 'xweather',
    sourceName: 'xweather',
    status,
    startedAt,
    endedAt: status === 'ended' ? endedAt : null,
    lastAdvisory: last.t,
    advisoryNumber: newestRaw.details?.advisoryNumber ?? null,
    current: {
      t: last.t, lat: last.lat, lon: last.lon, kt: last.kt,
      category: cat,
      type: last.type,
      gustKt: last.gustKt, pressure: last.pressure, radii: last.radii, movement: last.movement,
    },
    peakKt: peak(all) ?? profileMax,
    forecastPeakKt: peak(forecast),
    forecastSource: forecast.length ? FORECAST_CENTER[ids.basin] ?? null : null, // NHC / CPHC / JTWC
    forecastCycle: forecast.length ? last.t : null, // forecasts are issued with each advisory
    observed: all.map(({ t, lat, lon, kt, type }) => ({ t, lat, lon, kt, type })),
    forecast,
    forecastTrack: forecast, // alias of `forecast`
    errorCone: cone.length ? cone : null, // [{ ring: [{ lat, lon }] }] — official NHC/JTWC cone when Xweather sends it
    breakPointAlerts: status === 'active' ? alertsFrom(raw.breakPointAlerts) : null,
    updatedAt: nowMs,
  };
}
