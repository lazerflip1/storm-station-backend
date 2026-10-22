import test from 'node:test';
import assert from 'node:assert/strict';
import {
  msToKt, parseGdacsTime, deriveStatus, cleanName, normalizeTimeline, buildStorm,
  assessThreat, decideNotifications, formatMessage, categoryOf,
} from '../lib/logic.js';

const NOW = Date.UTC(2026, 9, 22, 1, 30); // 22 Oct 2026 01:30 UTC
const H = 3.6e6;

test('wind m/s converts to knots (values from the real feed)', () => {
  assert.equal(msToKt(18.004), 35);
  assert.equal(msToKt(38.58), 75);
  assert.equal(msToKt(15.432), 30);
  assert.equal(msToKt(null), null);
});

test('GDACS times are parsed as UTC in both formats', () => {
  assert.equal(parseGdacsTime('21 Oct 2026 21:00'), Date.UTC(2026, 9, 21, 21, 0));
  assert.equal(parseGdacsTime('2026-10-21T21:00:00'), Date.UTC(2026, 9, 21, 21, 0));
});

test('status comes from advisory age, not the GDACS flag', () => {
  assert.equal(deriveStatus(parseGdacsTime('21 Oct 2026 21:00'), NOW), 'active'); // VANCE, 4.5 h
  assert.equal(deriveStatus(parseGdacsTime('20 Oct 2026 03:00'), NOW), 'ended'); // TRUDY, 46.5 h
  assert.equal(deriveStatus(parseGdacsTime('19 Oct 2026 06:00'), NOW), 'ended'); // WATI, 67.5 h
});

test('names are cleaned', () => {
  assert.equal(cleanName('VANCE-26'), 'Vance');
  assert.equal(cleanName('CHOI-WAN-26'), 'Choi-Wan');
  assert.equal(cleanName('TWENTYEIGHT-26'), 'Tropical Depression 28');
  assert.equal(cleanName('NINETEEN-E-26'), 'Tropical Depression 19E');
});

test('categories', () => {
  assert.equal(categoryOf(30).key, 'TD');
  assert.equal(categoryOf(35).key, 'TS');
  assert.equal(categoryOf(75).key, 'TY');
  assert.equal(categoryOf(135).key, 'STY');
});

const item = (adv, dt, actual, lat, lon, ms) => ({
  advisory_number: String(adv), advisory_datetime: dt, actual: actual ? 'True' : 'False',
  latitude: String(lat), longitude: String(lon), wind_speed: ms === '' ? '' : String(ms),
  wind_gusts: '', pressure: '', windrad_nm_34kt_ne: '60', storm_status: ['Tropical Storm'],
});

test('buildStorm: active keeps forecast, ended drops it, bad rows are ignored', () => {
  const items = [
    item(1, '21 Oct 2026 15:00', true, 10, 130, 15.4),
    item(2, '21 Oct 2026 21:00', true, 10.5, 129, 18.004),
    item(3, '22 Oct 2026 09:00', false, 11, 127, 25.7),
    item(3, '22 Oct 2026 21:00', false, 12, 125, 33.4),
    item(0, '', true, 1, 1, 1), // unparseable time
  ];
  const pts = normalizeTimeline(items);
  assert.equal(pts.length, 4);
  const active = buildStorm({ id: 1, name: 'VANCE-26', level: 'Green' }, pts, NOW);
  assert.equal(active.status, 'active');
  assert.equal(active.forecast.length, 2);
  assert.equal(active.current.kt, 35);
  assert.equal(active.forecastPeakKt, 65);
  assert.ok(active.current.radii.windrad_nm_34kt_ne === 60);
  const ended = buildStorm({ id: 1, name: 'VANCE-26', level: 'Green' }, pts, NOW + 48 * H);
  assert.equal(ended.status, 'ended');
  assert.equal(ended.forecast.length, 0);
});

// A storm heading west towards a zone at lat 12, lon 125.
const mkStorm = (over = {}) => ({
  id: 7, name: 'Test', alertLevel: 'green', status: 'active', lastAdvisory: NOW,
  current: { t: NOW, lat: 12, lon: 135, kt: 40 },
  forecast: [
    { t: NOW + 24 * H, lat: 12, lon: 130, kt: 70 },
    { t: NOW + 48 * H, lat: 12, lon: 125, kt: 90 },
  ],
  ...over,
});
const rule = (over = {}) => ({ id: 'r1', latitude: 12, longitude: 125, radiusKm: 200, minWindKt: 50, label: 'Manila', ...over });

test('assessThreat: hit, wind too weak, too far', () => {
  assert.equal(assessThreat(mkStorm(), rule()).threat, true);
  assert.equal(assessThreat(mkStorm(), rule({ minWindKt: 120 })).threat, false);
  assert.equal(assessThreat(mkStorm(), rule({ latitude: 40 })).threat, false);
});

test('assessThreat works across the 180° meridian', () => {
  const storm = mkStorm({
    current: { t: NOW, lat: 10, lon: 178, kt: 60 },
    forecast: [{ t: NOW + 24 * H, lat: 10, lon: -178, kt: 60 }],
  });
  assert.equal(assessThreat(storm, rule({ latitude: 10, longitude: 180, radiusKm: 150, minWindKt: 50 })).threat, true);
});

test('decideNotifications: approach once, intensify on higher category, never for ended / low exposure', () => {
  const r = rule();
  const first = decideNotifications([mkStorm()], [r], {}, NOW);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, 'approach');

  const entries = Object.fromEntries(first[0].updates);
  assert.equal(decideNotifications([mkStorm()], [r], entries, NOW).length, 0); // same category: no repeat

  const stronger = mkStorm({ current: { t: NOW, lat: 12, lon: 134, kt: 70 } }); // TS -> TY
  const again = decideNotifications([stronger], [r], entries, NOW);
  assert.equal(again.length, 1);
  assert.equal(again[0].kind, 'intensify');

  assert.equal(decideNotifications([mkStorm({ status: 'ended' })], [r], {}, NOW).length, 0);
  assert.equal(decideNotifications([mkStorm()], [rule({ minAlert: 'orange' })], {}, NOW).length, 0);
  assert.equal(decideNotifications([mkStorm({ alertLevel: 'red' })], [rule({ minAlert: 'orange' })], {}, NOW).length, 1);
});

test('two matching zones produce a single push per storm', () => {
  const out = decideNotifications([mkStorm()], [rule({ id: 'a' }), rule({ id: 'b', label: 'Cebu' })], {}, NOW);
  assert.equal(out.length, 1);
  assert.equal(out[0].updates.length, 2);
});

test('message text', () => {
  const [n] = decideNotifications([mkStorm()], [rule()], {}, NOW);
  const m = formatMessage(n, NOW);
  assert.match(m.title, /Test may threaten Manila/);
  assert.match(m.body, /winds up to \d+ kt/);
  assert.equal(m.data.stormId, '7');
});
