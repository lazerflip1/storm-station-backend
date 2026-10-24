// storm-monitor.js — Xweather /tropicalcyclones -> Firestore `storms` + FCM alerts for `users` rules.
// Single data source: the Xweather Weather API (NHC + CPHC + JTWC, global).
// Run:  node storm-monitor.js          (real run)
//       node storm-monitor.js --dry    (fetch + log what would be sent, write/send nothing)
//       node storm-monitor.js --test   (send one test push to TEST_DEVICE_TOKEN)
//       node storm-monitor.js --backfill [--dry]   (one-off: load storms that ended in the last BACKFILL_DAYS days, default 10)
//
// Env: FIREBASE_KEY, XWEATHER_CLIENT_ID, XWEATHER_CLIENT_SECRET, (TEST_DEVICE_TOKEN, STALE_HOURS optional)
import axios from 'axios';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { decideNotifications, formatMessage } from './lib/logic.js';
import { buildStormFromXweather, deriveStatus } from './lib/xweather.js';

const H = 3.6e6;
const API = 'https://data.api.xweather.com/tropicalcyclones';
const PAGE = 50; // the endpoint returns at most 50 per query
const STALE_HOURS = Number(process.env.STALE_HOURS) || 24; // Xweather refreshes every ~6 h
const MISS_LIMIT = 2; // runs in a row a stored active storm may be absent from the API before it is ended
const RETENTION_DAYS = 14; // ended storms stay in Firestore this long
const USERS_COLLECTION = 'users'; // doc id = FCM token, field `rules`
const DRY = process.env.DRY_RUN === '1' || process.argv.includes('--dry');
const TEST = process.argv.includes('--test');
const BACKFILL = process.argv.includes('--backfill');
const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS) || 10;

const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_KEY)) });
const db = getFirestore();
db.settings({ ignoreUndefinedProperties: true });

// Network errors / 5xx / rate limit: worth retrying, and not worth failing the workflow over.
const isTransient = (err) => err?.transient
  || (err?.isAxiosError && (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)
    || err.response?.status >= 500));

// ---- Xweather -------------------------------------------------------------------------
// One page of /tropicalcyclones. Never log the URL or params: they carry the client secret.
async function getPage(skip, { path = '', ...extra } = {}, tries = 3) {
  const params = {
    ...extra,
    client_id: process.env.XWEATHER_CLIENT_ID,
    client_secret: process.env.XWEATHER_CLIENT_SECRET,
    limit: PAGE,
    skip,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await axios.get(`${API}${path}`, {
        params,
        timeout: 25000,
        validateStatus: (s) => s < 500,
        headers: { 'User-Agent': 'StormStation/3.0' },
      });
      const body = res.data;
      if (body?.success === true) return Array.isArray(body.response) ? body.response : [];
      if (body?.error?.code === 'warn_no_data') return []; // no active cyclones anywhere: normal
      const err = new Error(`Xweather HTTP ${res.status}: ${body?.error?.code ?? 'error'} — ${body?.error?.description ?? 'no description'}`);
      if (res.status === 429) err.transient = true;
      throw err;
    } catch (err) {
      if (attempt >= tries || !isTransient(err)) throw err;
      log('retry', `${err.code ?? err.message} (attempt ${attempt}/${tries})`);
      await sleep(1500 * attempt);
    }
  }
}

async function fetchAll(opts = {}) {
  if (!process.env.XWEATHER_CLIENT_ID || !process.env.XWEATHER_CLIENT_SECRET) {
    throw new Error('XWEATHER_CLIENT_ID / XWEATHER_CLIENT_SECRET are not set');
  }
  const all = [];
  for (let skip = 0; skip < 10 * PAGE; skip += PAGE) {
    const page = await getPage(skip, opts);
    all.push(...page);
    if (page.length < PAGE) break;
  }
  return all;
}

const fetchActive = () => fetchAll();

const storedChanged = (old, s) => !old || !old.forecastTrack || old.lastAdvisory !== s.lastAdvisory
  || old.advisoryNumber !== s.advisoryNumber || old.status !== s.status || old.source !== s.source
  || old.errorCone == null !== (s.errorCone == null);

async function refreshStorms() {
  const nowMs = Date.now();
  const raw = await fetchActive(); // throws on any failure: existing data stays untouched

  const fetched = new Map();
  for (const r of raw) {
    const s = buildStormFromXweather(r, nowMs, STALE_HOURS);
    if (!s) { log('storm', `${r?.id ?? '?'}: no usable position, skipped`); continue; }
    fetched.set(s.id, s);
  }
  log('fetch', `${raw.length} cyclone(s) from Xweather`);

  const existing = new Map((await db.collection('storms').get()).docs.map((d) => [d.id, d.data()]));
  const storms = new Map();

  for (const [id, s] of fetched) {
    storms.set(id, s);
    if (!DRY && storedChanged(existing.get(id), s)) await db.collection('storms').doc(id).set(s);
    const ageH = ((nowMs - s.lastAdvisory) / H).toFixed(1);
    log('storm', `${s.name} [${s.id} / ${s.xweatherId}] ${s.status} ${s.current.type ?? '-'} ${s.current.kt ?? '?'}kt `
      + `(${s.forecast.length} fc pts${s.forecastSource ? ` ${s.forecastSource}` : ''}${s.errorCone ? ', cone' : ''}) age=${ageH}h`);
  }

  // Stored storms Xweather did not return this run. The call succeeded and was paged to the end, so a
  // missing active storm has really left the active list; MISS_LIMIT runs in a row guards against a glitch.
  for (const [id, old] of existing) {
    if (storms.has(id)) continue;
    const ageH = (nowMs - old.lastAdvisory) / H;
    if (!old.basin || !Number.isFinite(ageH) || ageH > RETENTION_DAYS * 24) {
      // legacy GDACS docs (no `basin` field) are purged here too
      if (!DRY) await db.collection('storms').doc(id).delete();
      log('storm', `${id}: removed (${old.basin ? 'past retention' : 'legacy GDACS doc'})`);
      continue;
    }
    if (old.status === 'active') {
      const missed = (old.missed ?? 0) + 1;
      if (missed >= MISS_LIMIT || deriveStatus(old.lastAdvisory, nowMs, STALE_HOURS) === 'ended') {
        const { missed: _m, ...rest } = old;
        const ended = {
          ...rest, status: 'ended', endedAt: nowMs, forecast: [], forecastTrack: [],
          forecastPeakKt: null, errorCone: null, breakPointAlerts: null, updatedAt: nowMs,
        };
        if (!DRY) await db.collection('storms').doc(id).set(ended);
        storms.set(id, ended);
        log('storm', `${old.name} [${id}] marked ended (no longer in Xweather's active list)`);
      } else {
        const held = { ...old, missed };
        if (!DRY) await db.collection('storms').doc(id).set(held);
        storms.set(id, held);
        log('storm', `${old.name} [${id}] missing from Xweather (${missed}/${MISS_LIMIT}), keeping it for now`);
      }
      continue;
    }
    storms.set(id, old);
  }

  if (!DRY) {
    await db.collection('meta').doc('monitor').set({
      lastRun: nowMs, source: 'xweather', candidates: fetched.size, storms: storms.size,
    });
  }
  return [...storms.values()];
}

// ---- alerts -----------------------------------------------------------------------
async function notifyUsers(storms) {
  const active = storms.filter((s) => s.status === 'active');
  log('notify', `${active.length} active system(s): ${active.map((s) => s.name).join(', ') || '-'}`);
  if (!active.length) return;
  const stormIds = new Set(storms.map((s) => String(s.id)));
  const users = await db.collection(USERS_COLLECTION).get();
  log('notify', `${users.size} user(s) loaded`);

  for (const doc of users.docs) {
    const token = doc.id;
    const tag = `user ${token.slice(0, 8)}`;
    const u = doc.data();
    const rules = Array.isArray(u.rules) ? u.rules : [];
    if (u.globalEnabled === false) { log(tag, 'alerts disabled, skipped'); continue; }
    if (!rules.length) { log(tag, 'no rules, skipped'); continue; }

    const nref = db.collection('notified_storms').doc(token);
    const entries = { ...((await nref.get()).data()?.entries ?? {}) };
    const decisions = decideNotifications(active, rules, entries);
    if (!decisions.length) log(tag, 'nothing new to notify');

    let dead = false;
    for (const d of decisions) {
      const msg = formatMessage(d);
      if (DRY) { log(tag, `DRY would send "${msg.title}" — ${msg.body}`); continue; }
      try {
        await getMessaging().send({
          token,
          notification: { title: msg.title, body: msg.body }, // title/body block needed or Android shows it empty
          data: msg.data,
          android: { priority: 'high' },
        });
        for (const [k, v] of d.updates) entries[k] = v; // remember only after a successful send
        log(tag, `NOTIFIED ${d.kind}: ${msg.title}`);
      } catch (err) {
        if (err.code === 'messaging/registration-token-not-registered') {
          log(tag, 'token no longer valid, deleting user');
          await doc.ref.delete();
          await nref.delete();
          dead = true;
          break;
        }
        log(tag, `send failed: ${err.code ?? err.message}`);
      }
    }
    if (dead || DRY) continue;
    // `storms` always contains every stored storm (refreshed or kept), so a partial fetch
    // can't drop entries of storms that are still around; only deleted storms are pruned.
    for (const k of Object.keys(entries)) if (!stormIds.has(k.split(':')[0])) delete entries[k];
    await nref.set({ entries, updatedAt: Date.now() });
  }
}

// ---- one-off backfill ---------------------------------------------------------------
// Xweather's live endpoint only lists active storms, so storms that ended before the first run
// are not in Firestore. This loads them from /tropicalcyclones/archive as `ended` docs.
// Existing docs are never overwritten, and storms that are still active are left to the normal run.
async function backfillEnded() {
  const nowMs = Date.now();
  const cutoff = nowMs - BACKFILL_DAYS * 24 * H;

  let raw;
  try {
    raw = await fetchAll({ path: '/archive/search', from: `-${BACKFILL_DAYS}days`, to: 'now' });
    log('backfill', `${raw.length} storm(s) from archive (time range query)`);
  } catch (err) {
    if (isTransient(err)) throw err;
    // the archive's `search` action may insist on a query: fall back to whole seasons, filtered below
    log('backfill', `time range query failed (${err.message}); trying season queries`);
    raw = [];
    const y = new Date(nowMs).getUTCFullYear();
    for (const year of new Set([y, new Date(cutoff).getUTCFullYear()])) {
      raw.push(...await fetchAll({ path: '/archive/search', query: `year:${year}` }));
    }
    log('backfill', `${raw.length} storm(s) from archive (season queries)`);
  }

  const existing = new Set((await db.collection('storms').get()).docs.map((d) => d.id));
  let added = 0;
  for (const r of raw) {
    if (r?.profile?.isActive) continue; // live run's job
    const s = buildStormFromXweather(r, nowMs, STALE_HOURS);
    if (!s || s.status !== 'ended') continue;
    if (s.lastAdvisory < cutoff) continue; // older than the window
    if (existing.has(s.id)) { log('backfill', `${s.name} [${s.id}] already stored, skipped`); continue; }
    if (!DRY) await db.collection('storms').doc(s.id).set(s);
    added++;
    const daysAgo = ((nowMs - s.lastAdvisory) / (24 * H)).toFixed(1);
    log('backfill', `${DRY ? 'DRY would add' : 'added'} ${s.name} [${s.id} / ${s.xweatherId}] ended ${daysAgo} d ago, peak ${s.peakKt ?? '?'}kt, ${s.observed.length} track pts`);
  }
  log('backfill', `${added} ended storm(s) ${DRY ? 'found' : 'written'} for the last ${BACKFILL_DAYS} days`);
}

// ---- main ---------------------------------------------------------------------------
try {
  if (TEST) {
    await getMessaging().send({
      token: process.env.TEST_DEVICE_TOKEN,
      notification: { title: 'StormStation test', body: 'If you can read this, FCM works.' },
      data: { kind: 'test' },
    });
    log('test', 'sent');
  } else if (BACKFILL) {
    await backfillEnded();
    log('done', DRY ? 'dry run, nothing written' : 'ok');
  } else {
    const storms = await refreshStorms();
    await notifyUsers(storms);
    log('done', DRY ? 'dry run, nothing written or sent' : 'ok');
  }
} catch (err) {
  // Xweather being slow/down is not a bug in this repo: the next run (15 min) will retry,
  // so exit 0 and avoid a failure email every time.
  const transient = isTransient(err);
  console.error(transient ? '[WARN] Xweather unreachable, will retry next run:' : '[FATAL]', err.message);
  process.exit(transient ? 0 : 1);
}
