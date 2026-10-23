// lib/logic.js — pure functions, no dependencies. Everything here is unit-tested offline.

export const EARTH_KM = 6371;
const KT_PER_MS = 1 / 0.514444;
export const STATUS_GRACE_HOURS = 36;

// ---- units & parsing ---------------------------------------------------------
export const toNum = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
// GDACS timeline wind_speed / wind_gusts are metres per second.
export const msToKt = (ms) => (ms == null ? null : Math.round(ms * KT_PER_MS));

// GDACS times have no time zone but are UTC (NOAA advisories at 03/09/15/21, JTWC at 00/06/12/18).
export function parseGdacsTime(s) {
  if (!s) return NaN;
  const str = String(s).trim();
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(str)) return Date.parse(`${str}Z`); // 2026-10-21T21:00:00
  if (/(Z|[+-]\d{2}:\d{2})$/.test(str)) return Date.parse(str);
  return Date.parse(`${str} UTC`); // 21 Oct 2026 21:00
}

// ---- intensity ------------------------------------------------------------------
export function categoryOf(kt) {
  if (kt == null) return { level: 0, key: 'unknown' };
  if (kt < 34) return { level: 1, key: 'TD' }; // tropical depression
  if (kt < 64) return { level: 2, key: 'TS' }; // tropical storm
  if (kt < 130) return { level: 3, key: 'TY' }; // typhoon / hurricane
  return { level: 4, key: 'STY' }; // super typhoon
}
const CATEGORY_NAME = {
  TD: 'tropical depression',
  TS: 'tropical storm',
  TY: 'typhoon / hurricane',
  STY: 'super typhoon',
};

// ---- names ----------------------------------------------------------------------
const UNITS = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE', 'TEN', 'ELEVEN',
  'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
const TENS = { TWENTY: 20, THIRTY: 30, FORTY: 40, FIFTY: 50, SIXTY: 60, SEVENTY: 70, EIGHTY: 80, NINETY: 90 };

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

// "TWENTYEIGHT-26" -> "Tropical Depression 28", "NINETEEN-E-26" -> "Tropical Depression 19E", "CHOI-WAN-26" -> "Choi-Wan"
export function cleanName(raw) {
  const s = String(raw ?? '').trim().toUpperCase().replace(/-\d{2}$/, '');
  const m = s.match(/^([A-Z]+)(?:-([A-Z]))?$/);
  if (m) {
    const n = wordsToNumber(m[1]);
    if (n) return `Tropical Depression ${n}${m[2] ?? ''}`;
  }
  return s.split(/([- ])/).map((p) => (p.length > 1 ? p[0] + p.slice(1).toLowerCase() : p)).join('');
}

// ---- timeline -------------------------------------------------------------------
export function normalizeTimeline(items = []) {
  return items
    .map((it) => {
      const radii = {};
      for (const [k, v] of Object.entries(it)) {
        if (k.startsWith('windrad_nm_') && v !== '' && v != null) radii[k] = Number(v); // nautical miles
      }
      return {
        adv: toNum(it.advisory_number),
        t: parseGdacsTime(it.advisory_datetime),
        observed: String(it.actual).toLowerCase() === 'true',
        lat: toNum(it.latitude),
        lon: toNum(it.longitude),
        kt: msToKt(toNum(it.wind_speed)),
        gustKt: msToKt(toNum(it.wind_gusts)),
        pressure: toNum(it.pressure),
        status: Array.isArray(it.storm_status) ? (it.storm_status[0] ?? null) : (it.storm_status ?? null),
        radii,
      };
    })
    .filter((p) => Number.isFinite(p.t) && p.lat != null && p.lon != null)
    .sort((a, b) => a.t - b.t || Number(b.observed) - Number(a.observed));
}

export function deriveStatus(lastObservedMs, nowMs, staleHours = 12, isCurrent = false) {
  const ageH = (nowMs - lastObservedMs) / 3.6e6;
  if (ageH <= staleHours) return 'active';
  return isCurrent && ageH <= STATUS_GRACE_HOURS ? 'active' : 'ended';
}

export function buildStorm(event, points, nowMs, staleHours = 12) {
  const observed = points.filter((p) => p.observed);
  if (!observed.length) return null;
  const last = observed.at(-1);
  const status = deriveStatus(last.t, nowMs, staleHours);
  // Ended storms keep stale forecast points in GDACS; never expose them.
  const forecast = status === 'active' ? points.filter((p) => !p.observed && p.t > last.t) : [];
  const peak = (arr) => arr.reduce((m, p) => (p.kt != null && p.kt > m ? p.kt : m), 0) || null;
  return {
    id: event.id,
    name: cleanName(event.name),
    rawName: event.name ?? null,
    source: event.source ?? null,
    country: event.country ?? null,
    alertLevel: String(event.level ?? 'Green').toLowerCase(), // exposure colour, not intensity
    status,
    lastAdvisory: last.t,
    current: {
      t: last.t, lat: last.lat, lon: last.lon, kt: last.kt,
      category: categoryOf(last.kt).key, gustKt: last.gustKt, pressure: last.pressure,
      status: last.status, radii: last.radii,
    },
    peakKt: peak(observed),
    forecastPeakKt: peak(forecast),
    observed: observed.map((p) => ({ t: p.t, lat: p.lat, lon: p.lon, kt: p.kt })),
    forecast: forecast.map((p) => ({ t: p.t, lat: p.lat, lon: p.lon, kt: p.kt, radii: p.radii })),
    updatedAt: nowMs,
  };
}

// ---- geometry -------------------------------------------------------------------
export function haversineKm(lat1, lon1, lat2, lon2) {
  const r = (d) => (d * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2
    + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}
const lerp = (a, b, f) => a + (b - a) * f;
const lonLerp = (a, b, f) => a + (((b - a + 540) % 360) - 180) * f; // shortest way across the 180° meridian

// Walks current position + forecast (interpolated) and checks the rule's zone and wind threshold.
export function assessThreat(storm, rule, steps = 8) {
  const path = [
    { t: storm.current.t ?? storm.lastAdvisory, lat: storm.current.lat, lon: storm.current.lon, kt: storm.current.kt },
    ...storm.forecast,
  ];
  let minDistKm = Infinity;
  let maxKtInside = 0;
  let first = null;
  for (let i = 0; i < path.length; i++) {
    const a = path[i];
    const b = path[i + 1];
    const n = b ? steps : 1;
    for (let s = 0; s < n; s++) {
      const f = b ? s / steps : 0;
      const p = b
        ? { t: lerp(a.t, b.t, f), lat: lerp(a.lat, b.lat, f), lon: lonLerp(a.lon, b.lon, f), kt: lerp(a.kt ?? 0, b.kt ?? 0, f) }
        : { ...a, kt: a.kt ?? 0 };
      const d = haversineKm(rule.latitude, rule.longitude, p.lat, p.lon);
      minDistKm = Math.min(minDistKm, d);
      if (d <= rule.radiusKm && p.kt >= rule.minWindKt) {
        maxKtInside = Math.max(maxKtInside, p.kt);
        first ??= { t: p.t, distKm: d, kt: p.kt };
      }
    }
  }
  return { threat: first !== null, minDistKm, maxKtInside, first };
}

// ---- alert decisions --------------------------------------------------------------
const ALERT_RANK = { green: 0, orange: 1, red: 2 };

// rule = { id, latitude, longitude, radiusKm, minWindKt, minAlert?: 'green'|'orange'|'red', label? }
// entries = { "<stormId>:<ruleId>": { cat, at } }  (what this user was already told)
// Returns notifications; the caller applies `updates` to entries only after the push was sent.
export function decideNotifications(storms, rules, entries = {}, nowMs = Date.now()) {
  const out = [];
  for (const storm of storms) {
    if (storm.status !== 'active') continue;
    const catLevel = categoryOf(storm.current.kt).level;
    const updates = [];
    let chosen = null;
    for (const rule of rules) {
      if ((ALERT_RANK[storm.alertLevel] ?? 0) < (ALERT_RANK[rule.minAlert ?? 'green'] ?? 0)) continue;
      const threat = assessThreat(storm, rule);
      if (!threat.threat) continue;
      const key = `${storm.id}:${rule.id}`;
      const prev = entries[key];
      let kind = null;
      if (!prev) kind = 'approach';
      else if (catLevel > prev.cat) kind = 'intensify';
      if (!kind) continue;
      updates.push([key, { cat: catLevel, at: nowMs }]);
      chosen ??= { storm, rule, kind, threat };
    }
    if (chosen) out.push({ ...chosen, updates }); // one push per storm, even if several zones match
  }
  return out;
}

export function formatMessage({ storm, rule, kind, threat }, nowMs = Date.now()) {
  const label = rule.label || 'your area';
  const catName = CATEGORY_NAME[categoryOf(storm.current.kt).key] ?? 'tropical cyclone';
  let title;
  let body;
  if (kind === 'approach') {
    const h = Math.max(0, Math.round((threat.first.t - nowMs) / 3.6e6));
    title = `${storm.name} may threaten ${label}`;
    body = `Forecast within ${Math.round(threat.first.distKm)} km ${h === 0 ? 'now' : `in ~${h} h`}, winds up to ${Math.round(threat.maxKtInside)} kt.`;
  } else {
    title = `${storm.name} strengthened to ${catName}`;
    body = `${storm.current.kt} kt now, still forecast to threaten ${label}.`;
  }
  return {
    title,
    body,
    data: { stormId: String(storm.id), kind, lat: String(storm.current.lat), lon: String(storm.current.lon) },
  };
}
