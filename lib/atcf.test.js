import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import {
  parseLatLon, parseAdeck, parseListing, decodeAdeck, buildStormFromAdeck, displayName, techSummary,
} from '../lib/atcf.js';
import { decideNotifications, formatMessage, assessThreat, haversineKm } from '../lib/logic.js';

const H = 3.6e6;
const T0 = Date.UTC(2026, 9, 23, 18); // 2026-10-23 18Z

// builds one a-deck line with the real column layout
function row({ basin = 'AL', cy = '05', dtg, tech, tau, lat, lon, vmax, mslp = 1000, ty = 'TS', rad = 0, q = [0, 0, 0, 0], name = '' }) {
  const c = Array(28).fill('');
  Object.assign(c, [basin, cy, dtg, ' 03', tech.padStart(4), tau, lat, lon, vmax, mslp, ty, rad, ' NEQ', ...q]);
  c[27] = name;
  return c.join(', ');
}

const STORM = [
  row({ dtg: '2026102306', tech: 'CARQ', tau: 0, lat: '140N', lon: '0440W', vmax: 40, name: 'MARIA' }),
  row({ dtg: '2026102318', tech: 'CARQ', tau: 0, lat: '150N', lon: '0450W', vmax: 50, name: 'MARIA' }),
  row({ dtg: '2026102318', tech: 'CARQ', tau: -12, lat: '145N', lon: '0445W', vmax: 45, name: 'MARIA' }),
  // older official cycle, must be ignored
  row({ dtg: '2026102312', tech: 'OFCL', tau: 12, lat: '160N', lon: '0470W', vmax: 55 }),
  // current official cycle; 34 kt radii repeated on a second line for tau 0
  row({ dtg: '2026102318', tech: 'OFCL', tau: 0, lat: '150N', lon: '0450W', vmax: 50, rad: 34, q: [60, 50, 40, 50] }),
  row({ dtg: '2026102318', tech: 'OFCL', tau: 0, lat: '150N', lon: '0450W', vmax: 50, rad: 50, q: [20, 15, 10, 15] }),
  row({ dtg: '2026102318', tech: 'OFCL', tau: 12, lat: '160N', lon: '0470W', vmax: 60, ty: 'TS' }),
  row({ dtg: '2026102318', tech: 'OFCL', tau: 24, lat: '170N', lon: '0490W', vmax: 70, ty: 'HU' }),
  row({ dtg: '2026102318', tech: 'OFCL', tau: 48, lat: '190N', lon: '0530W', vmax: 90, ty: 'HU' }),
  'garbage line without commas',
  '',
].join('\n');

const INVEST = [
  row({ basin: 'AL', cy: '90', dtg: '2026102318', tech: 'CARQ', tau: 0, lat: '120N', lon: '0400W', vmax: 20, ty: 'DB', name: 'INVEST' }),
  row({ basin: 'AL', cy: '90', dtg: '2026102318', tech: 'TVCN', tau: 24, lat: '140N', lon: '0450W', vmax: 25, ty: 'DB' }),
  row({ basin: 'AL', cy: '90', dtg: '2026102318', tech: 'TVCN', tau: 48, lat: '160N', lon: '0500W', vmax: 30, ty: 'DB' }),
  row({ basin: 'AL', cy: '90', dtg: '2026102318', tech: 'AVNO', tau: 24, lat: '135N', lon: '0440W', vmax: 25, ty: 'DB' }),
].join('\n');

const META = { basin: 'al', nn: '05', year: '2026', source: 'nhc' };

test('lat/lon parsing', () => {
  assert.equal(parseLatLon('123N', 'N', 'S'), 12.3);
  assert.equal(parseLatLon(' 85S', 'N', 'S'), -8.5);
  assert.equal(parseLatLon('0456W', 'E', 'W'), -45.6);
  assert.equal(parseLatLon('1734E', 'E', 'W'), 173.4);
  assert.equal(parseLatLon('12X', 'N', 'S'), null);
  assert.equal(parseLatLon('123E', 'N', 'S'), null);
});

test('named storm: OFCL track, VMAX, type, radii, name', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 2 * H);
  assert.equal(s.id, 'al052026');
  assert.equal(s.name, 'Maria');
  assert.equal(s.isInvest, false);
  assert.equal(s.status, 'active');
  assert.equal(s.current.kt, 50);
  assert.equal(s.current.category, 'TS');
  assert.equal(s.current.lat, 15);
  assert.equal(s.current.lon, -45);
  assert.deepEqual(s.current.radii.r34, undefined); // CARQ line carries none; radii live on OFCL tau 0
  assert.equal(s.forecastSource, 'OFCL');
  assert.equal(s.forecastCycle, T0);
  assert.deepEqual(s.forecast.map((p) => p.t), [T0 + 12 * H, T0 + 24 * H, T0 + 48 * H]);
  assert.deepEqual(s.forecast.map((p) => p.kt), [60, 70, 90]);
  assert.deepEqual(s.forecast.map((p) => p.type), ['TS', 'HU', 'HU']);
  assert.equal(s.forecastPeakKt, 90);
  assert.equal(s.peakKt, 50);
  assert.equal(s.forecastTrack, s.forecast);
  // observed: tau-0 fixes plus the tau -12 fix (same instant as the 06Z fix), in time order
  assert.deepEqual(s.observed.map((p) => p.t), [T0 - 12 * H, T0]);
  assert.equal(s.observed.at(-1).t, T0);
});

test('radii are merged per threshold from repeated lines', () => {
  const e = parseAdeck(STORM).find((x) => x.tech === 'OFCL' && x.tau === 0);
  assert.deepEqual(e.radii.r34, { ne: 60, se: 50, sw: 40, nw: 50 });
  assert.deepEqual(e.radii.r50, { ne: 20, se: 15, sw: 10, nw: 15 });
});

test('invest 90-99: model consensus track, DB type, no official forecast', () => {
  const s = buildStormFromAdeck(parseAdeck(INVEST), { basin: 'al', nn: '90', year: '2026' }, T0 + H);
  assert.equal(s.isInvest, true);
  assert.equal(s.name, 'Invest 90L');
  assert.equal(s.current.category, 'DB');
  assert.equal(s.current.type, 'DB');
  assert.equal(s.forecastSource, 'TVCN');
  assert.equal(s.forecast.length, 2);
});

test('storm goes ended after 12h without a new fix and drops its forecast', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 13 * H);
  assert.equal(s.status, 'ended');
  assert.deepEqual(s.forecast, []);
});

test('file without CARQ falls back to the newest tau-0 line', () => {
  const only = row({ dtg: '2026102318', tech: 'OFCL', tau: 0, lat: '150N', lon: '0450W', vmax: 50, name: 'MARIA' });
  const s = buildStormFromAdeck(parseAdeck(only), META, T0 + H);
  assert.equal(s.current.lat, 15);
});

test('empty / junk file -> null storm, no throw', () => {
  assert.equal(buildStormFromAdeck(parseAdeck('nothing here\n,,,'), META, T0), null);
});

test('gzip and plain bytes both decode', () => {
  assert.equal(decodeAdeck(gzipSync(Buffer.from(STORM))), STORM);
  assert.equal(decodeAdeck(Buffer.from(STORM)), STORM);
});

test('names: numbered depressions, invests, real names', () => {
  assert.equal(displayName({ rawName: 'TWENTYTWO', basin: 'ep', nn: '22' }), 'Tropical Depression 22E');
  assert.equal(displayName({ rawName: 'ONE', basin: 'wp', nn: '01' }), 'Tropical Depression 1W');
  assert.equal(displayName({ rawName: '', basin: 'sh', nn: '07' }), 'Tropical Depression 7S');
  assert.equal(displayName({ rawName: 'CHOI-WAN', basin: 'wp', nn: '12' }), 'Choi-Wan');
  assert.equal(displayName({ rawName: 'INVEST', basin: 'cp', nn: '91', isInvest: true }), 'Invest 91C');
});

test('directory listing parser', () => {
  const html = `<tr><td><a href="aal052026.dat.gz">aal052026.dat.gz</a></td><td>2026-10-23 21:05</td><td>12K</td></tr>
<tr><td><a href="aep902026.dat.gz">aep902026.dat.gz</a></td><td align="right">2026-10-20 03:10  </td></tr>
<tr><td><a href="awp012026.dat.gz">x</a></td><td>2026-10-23 21:05</td></tr>
<tr><td><a href="README">README</a></td></tr>`;
  const l = parseListing(html);
  assert.deepEqual(l.map((x) => `${x.basin}${x.nn}${x.year}`), ['al052026', 'ep902026', 'wp012026']);
  assert.equal(l[0].mtime, Date.UTC(2026, 9, 23, 21, 5));
});

// ---- proximity / notifications ------------------------------------------------------
const rule = { id: 'home', latitude: 17, longitude: -49, radiusKm: 150, minWindKt: 34, label: 'Home' };

test('forecast track passing within the alert radius triggers an approach alert', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 2 * H);
  const t = assessThreat(s, rule);
  assert.equal(t.threat, true);
  assert.ok(haversineKm(17, -49, 17, -49) === 0);
  const d = decideNotifications([s], [rule], {}, T0 + 2 * H);
  assert.equal(d.length, 1);
  assert.equal(d[0].kind, 'approach');
  const msg = formatMessage(d[0], T0 + 2 * H);
  assert.match(msg.title, /Maria may threaten Home/);
  // same system again -> nothing new
  const entries = Object.fromEntries(d[0].updates);
  assert.equal(decideNotifications([s], [rule], entries, T0 + 3 * H).length, 0);
});

test('zone outside the track, or wind threshold above the track, does not alert', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 2 * H);
  assert.equal(decideNotifications([s], [{ ...rule, latitude: -30 }], {}).length, 0);
  assert.equal(decideNotifications([s], [{ ...rule, minWindKt: 120 }], {}).length, 0);
});

test('minCategory filter uses the current category', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 2 * H); // TS now
  assert.equal(decideNotifications([s], [{ ...rule, minCategory: 'TY' }], {}).length, 0);
  assert.equal(decideNotifications([s], [{ ...rule, minCategory: 'TS' }], {}).length, 1);
});

test('intensify alert when the category rises for the same system', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 2 * H);
  const entries = { [`${s.id}:home`]: { cat: 1, at: 0, start: s.startedAt } };
  assert.equal(decideNotifications([s], [rule], entries)[0].kind, 'intensify');
});

test('invests only alert users who opted in, ignoring the wind threshold', () => {
  const inv = buildStormFromAdeck(parseAdeck(INVEST), { basin: 'al', nn: '90', year: '2026' }, T0 + H);
  const near = { id: 'r', latitude: 15, longitude: -47.5, radiusKm: 120, minWindKt: 34 };
  assert.equal(decideNotifications([inv], [near], {}).length, 0);
  const d = decideNotifications([inv], [{ ...near, includeInvests: true }], {});
  assert.equal(d.length, 1);
  assert.match(formatMessage(d[0], T0 + H).title, /Invest 90L \(disturbance\)/);
});

test('re-used invest number counts as a new system', () => {
  const inv = buildStormFromAdeck(parseAdeck(INVEST), { basin: 'al', nn: '90', year: '2026' }, T0 + H);
  const r = { id: 'r', latitude: 15, longitude: -47.5, radiusKm: 120, minWindKt: 0, includeInvests: true };
  const stale = { [`${inv.id}:r`]: { cat: 0, at: 0, start: inv.startedAt - 30 * 24 * H } };
  assert.equal(decideNotifications([inv], [r], stale)[0].kind, 'approach');
});

test('ended storms never alert', () => {
  const s = buildStormFromAdeck(parseAdeck(STORM), META, T0 + 30 * H);
  assert.equal(decideNotifications([s], [rule], {}).length, 0);
});

// ---- real lines from the UCAR mirror (awp232026, JTWC numbered depression, TY = XX) -------
const REAL = `WP, 23, 2026090500, 01, CARQ, -12, 224N, 1378E,  40,  996, XX,  34, NEQ,   45,   45,    0,    0, 1004,  110,  25,   0,   0,   W,   0,   X, 355,  13,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
WP, 23, 2026090500, 01, CARQ,  -6, 240N, 1371E,  30,  996, XX,  34, NEQ,    0,    0,    0,    0, 1001,  130,  25,   0,   0,   W,   0,   X, 350,  15,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
WP, 23, 2026090500, 01, CARQ,   0, 263N, 1363E,  25,  999, XX,  34, NEQ,    0,    0,    0,    0, 1001,  115,  25,   0,   0,   W,   0,   X, 345,  20,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
WP, 23, 2026090512, 01, CARQ, -12, 263N, 1363E,  25,  999, XX,  34, NEQ,    0,    0,    0,    0, 1001,  115,  25,   0,   0,   W,   0,   X, 345,  20,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
WP, 23, 2026090512, 01, CARQ,  -6, 276N, 1352E,  25,  998, XX,  34, NEQ,    0,    0,    0,    0, 1000,  100,  30,   0,   0,   W,   0,   X, 335,  19,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
WP, 23, 2026090512, 01, CARQ,   0, 285N, 1338E,  25,  998, XX,  34, NEQ,    0,    0,    0,    0, 1000,   80,  30,   0,   0,   W,   0,   X, 320,  18,  TWENTY-TH, S,   ,    ,    ,    ,    ,    ,      TCGP EXTRA DATA, WP232026, JTWC, NCEP_TCVITALS,
`;
const WP = { basin: 'wp', nn: '23', year: '2026', source: 'ucar' };
const D = Date.UTC(2026, 8, 5, 12);

test('real JTWC lines: truncated name, XX type derived from wind, longitude east', () => {
  const s = buildStormFromAdeck(parseAdeck(REAL), WP, D + H);
  assert.equal(s.name, 'Tropical Depression 23W');
  assert.equal(s.current.lat, 28.5);
  assert.equal(s.current.lon, 133.8);
  assert.equal(s.current.kt, 25);
  assert.equal(s.current.type, 'TD'); // not "XX"
  assert.equal(s.status, 'active');
  assert.deepEqual(s.observed.map((p) => p.t), [D - 24 * H, D - 18 * H, D - 12 * H, D - 6 * H, D]);
  assert.deepEqual(s.forecast, []); // CARQ-only file: no forecast lines, must not crash
});

test('startedAt from the file head wins over the (sliding) tail window', () => {
  const head = Date.UTC(2026, 8, 1, 6);
  assert.equal(buildStormFromAdeck(parseAdeck(REAL), { ...WP, startedAt: head }, D).startedAt, head);
});

test('wind-only radii line (34 kt with zero quadrants) is ignored', () => {
  const e = parseAdeck(REAL).find((x) => x.dtg === D && x.tau === 0);
  assert.deepEqual(e.radii, {});
});

test('number-word names: prefixes recognised, real names untouched', () => {
  assert.equal(displayName({ rawName: 'TWENTY-TH', basin: 'wp', nn: '23' }), 'Tropical Depression 23W');
  assert.equal(displayName({ rawName: 'THIRTY-FI', basin: 'sh', nn: '35' }), 'Tropical Depression 35S');
  assert.equal(displayName({ rawName: 'TWENTY-ONE', basin: 'ep', nn: '21' }), 'Tropical Depression 21E');
  assert.equal(displayName({ rawName: 'HAGIBIS', basin: 'wp', nn: '19' }), 'Hagibis');
});

test('names like 23W / 01B / 05S are numbered depressions', () => {
  assert.equal(displayName({ rawName: '23W', basin: 'wp', nn: '23' }), 'Tropical Depression 23W');
  assert.equal(displayName({ rawName: '01B', basin: 'io', nn: '01' }), 'Tropical Depression 1');
  assert.equal(displayName({ rawName: '05S', basin: 'sh', nn: '05' }), 'Tropical Depression 5S');
});

test('unknown aid names: longest forecast is used as a fallback and named in forecastSource', () => {
  const lines = [
    row({ basin: 'WP', cy: '29', dtg: '2026102412', tech: 'CARQ', tau: 0, lat: '200N', lon: '1300E', vmax: 70, ty: 'XX', name: 'CHAMPI' }),
    ...[12, 24, 36, 48].map((tau, i) => row({ basin: 'WP', cy: '29', dtg: '2026102412', tech: 'ZZZA', tau, lat: `${210 + i * 10}N`, lon: '1290E', vmax: 70 })),
    row({ basin: 'WP', cy: '29', dtg: '2026102412', tech: 'ZZZB', tau: 12, lat: '210N', lon: '1290E', vmax: 70 }),
  ].join('\n');
  const now = Date.UTC(2026, 9, 24, 14);
  const s = buildStormFromAdeck(parseAdeck(lines), { basin: 'wp', nn: '29', year: '2026' }, now);
  assert.equal(s.forecastSource, 'ZZZA');
  assert.equal(s.forecast.length, 4);
  assert.match(techSummary(parseAdeck(lines)), /ZZZA:4/);
});

test('single ensemble members are never used as the forecast; the ensemble mean is', () => {
  const car = row({ basin: 'WP', cy: '29', dtg: '2026102412', tech: 'CARQ', tau: 0, lat: '200N', lon: '1300E', vmax: 70, ty: 'XX', name: 'CHAMPI' });
  const mk = (tech, n) => [12, 24, 36, 48, 60, 72].slice(0, n).map((tau) => row({ basin: 'WP', cy: '29', dtg: '2026102412', tech, tau, lat: `${200 + tau}N`, lon: '1290E', vmax: 60 }));
  const now = Date.UTC(2026, 9, 24, 14);
  const meta = { basin: 'wp', nn: '29', year: '2026' };
  const onlyMembers = [car, ...mk('AP07', 6), ...mk('NP15', 6)].join('\n');
  const a = buildStormFromAdeck(parseAdeck(onlyMembers), meta, now);
  assert.equal(a.forecastSource, null);
  assert.deepEqual(a.forecast, []);
  const withMean = [car, ...mk('AP07', 6), ...mk('AEMN', 4)].join('\n');
  const b = buildStormFromAdeck(parseAdeck(withMean), meta, now);
  assert.equal(b.forecastSource, 'AEMN');
  assert.match(techSummary(parseAdeck(withMean)), /AEMN:4.*ensemble members: 1/);
});
