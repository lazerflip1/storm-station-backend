// lib/logic.js — pure functions, no dependencies. Everything here is unit-tested offline.

export const EARTH_KM = 6371;

// ---- units & parsing ---------------------------------------------------------
export const toNum = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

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
const CATEGORY_LEVEL = { TD: 1, TS: 2, TY: 3, STY: 4 };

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
// ignoreWind: used for invests, whose intensity is too uncertain to filter on.
export function assessThreat(storm, rule, steps = 8, ignoreWind = false) {
  const path = [
    { t: storm.current.t ?? storm.lastAdvisory, lat: storm.current.lat, lon: storm.current.lon, kt: storm.current.kt },
    ...(storm.forecast ?? []),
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
      if (d <= rule.radiusKm && (ignoreWind || p.kt >= rule.minWindKt)) {
        maxKtInside = Math.max(maxKtInside, p.kt);
        first ??= { t: p.t, distKm: d, kt: p.kt };
      }
    }
  }
  return { threat: first !== null, minDistKm, maxKtInside, first };
}

// ---- alert decisions --------------------------------------------------------------
// rule = { id, latitude, longitude, radiusKm, minWindKt, minCategory?: 'TD'|'TS'|'TY'|'STY',
//          includeInvests?: boolean, label? }
// entries = { "<stormId>:<ruleId>": { cat, at, start } }  (what this user was already told)
// Returns notifications; the caller applies `updates` to entries only after the push was sent.
export function decideNotifications(storms, rules, entries = {}, nowMs = Date.now()) {
  const out = [];
  for (const storm of storms) {
    if (storm.status !== 'active') continue;
    const invest = !!storm.isInvest;
    const catLevel = invest ? 0 : categoryOf(storm.current.kt).level;
    const updates = [];
    let chosen = null;
    for (const rule of rules) {
      if (invest && !rule.includeInvests) continue; // disturbances only for users who opted in
      if (!invest && catLevel < (CATEGORY_LEVEL[rule.minCategory] ?? 0)) continue;
      const threat = assessThreat(storm, rule, 8, invest);
      if (!threat.threat) continue;
      const key = `${storm.id}:${rule.id}`;
      const prev = entries[key];
      // a re-used invest number (90-99) is a different system: `start` tells them apart
      const sameSystem = prev && prev.start === storm.startedAt;
      let kind = null;
      if (!sameSystem) kind = 'approach';
      else if (catLevel > prev.cat) kind = 'intensify';
      if (!kind) continue;
      updates.push([key, { cat: catLevel, at: nowMs, start: storm.startedAt }]);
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
    const when = `${h === 0 ? 'now' : `in ~${h} h`}`;
    title = storm.isInvest ? `${storm.name} (disturbance) may affect ${label}` : `${storm.name} may threaten ${label}`;
    body = storm.isInvest
      ? `Forecast track passes within ${Math.round(threat.first.distKm)} km ${when}. Not yet a named storm.`
      : `Forecast within ${Math.round(threat.first.distKm)} km ${when}, winds up to ${Math.round(threat.maxKtInside)} kt.`;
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
