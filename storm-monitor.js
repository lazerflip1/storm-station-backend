// storm-monitor.js — GDACS tropical cyclones -> Firestore `storms` + FCM alerts for `users` rules.
// Run:  node storm-monitor.js          (real run)
//       node storm-monitor.js --dry    (fetch + log what would be sent, write/send nothing)
//       node storm-monitor.js --test   (send one test push to TEST_DEVICE_TOKEN)
import axios from 'axios';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import {
  buildStorm, normalizeTimeline, parseGdacsTime, decideNotifications, formatMessage, STATUS_GRACE_HOURS,
} from './lib/logic.js';

const BASE = 'https://www.gdacs.org/gdacsapi/api';
const LEVELS = ['Green', 'Orange', 'Red']; // queried one at a time: the combined filter is unreliable
const WINDOW_DAYS = 30;
const PAGE_SIZE = 100;
const DRY = process.env.DRY_RUN === '1' || process.argv.includes('--dry');
const TEST = process.argv.includes('--test');

const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
const iso = (d) => d.toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_KEY)) });
const db = getFirestore();
db.settings({ ignoreUndefinedProperties: true });

// Network errors / 5xx from GDACS: worth retrying, and not worth failing the workflow over.
const isTransient = (err) => err?.transient
  || (err?.isAxiosError && (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)
    || err.response?.status >= 500));

async function getJson(url, params, tries = 4) {
  for (let attempt = 1; ; attempt++) {
    try {
      const { data } = await axios.get(url, {
        params,
        timeout: 20000,
        responseType: 'text',
        transformResponse: (x) => x,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StormStation/1.0)', Accept: 'application/json' },
      });
      return data && String(data).trim() ? JSON.parse(data) : null; // GDACS answers an empty body past the last page
    } catch (err) {
      if (attempt >= tries || !isTransient(err)) throw err;
      log('retry', `${err.code ?? err.message} on ${url.split('/').slice(-2).join('/')} (attempt ${attempt}/${tries})`);
      await sleep(2000 * attempt);
    }
  }
}

// ---- GDACS ---------------------------------------------------------------------
// Returns { events, complete }. complete=false means at least one level failed, so the
// list may be missing storms and must not be used to delete anything.
async function fetchEvents() {
  const seen = new Map();
  let complete = true;
  const from = iso(new Date(Date.now() - WINDOW_DAYS * 864e5));
  const to = iso(new Date());
  for (const level of LEVELS) {
    try {
      for (let page = 1; ; page++) {
        const data = await getJson(`${BASE}/events/geteventlist/SEARCH`, {
          eventlist: 'TC', alertlevel: level, fromdate: from, todate: to, pageSize: PAGE_SIZE, pageNumber: page,
        });
        const feats = data?.features ?? [];
        for (const f of feats) {
          const p = f.properties;
          const id = Number(p.eventid);
          if (seen.has(id)) continue;
          seen.set(id, {
            id, name: p.eventname, level: p.alertlevel, from: p.fromdate, to: p.todate,
            source: p.source ?? null, country: p.country ?? null,
            // GDACS flag: lags (stays true for days after a storm is over), so it is only
            // used as a grace period on top of advisory age, never on its own.
            current: String(p.iscurrent).toLowerCase() === 'true',
          });
        }
        if (feats.length < PAGE_SIZE) break;
      }
    } catch (err) {
      complete = false;
      log('ERR', `level ${level}: ${err.message}`);
    }
  }
  return { events: [...seen.values()], complete };
}

async function fetchTimelineItems(eventId) {
  const detail = await getJson(`${BASE}/events/geteventdata`, { eventtype: 'TC', eventid: eventId });
  const url = (detail?.properties?.impacts ?? []).map((i) => i?.resource?.timeline).find(Boolean);
  if (!url) throw new Error('no timeline url');
  return (await getJson(url))?.channel?.item ?? [];
}

// ---- storms -> Firestore ---------------------------------------------------------
async function refreshStorms() {
  const { events, complete } = await fetchEvents();
  log('gdacs', `${events.length} event(s) in the last ${WINDOW_DAYS} days${complete ? '' : ' (INCOMPLETE fetch)'}`);
  if (!events.length) {
    throw Object.assign(new Error('GDACS returned no events; keeping existing data'), { transient: !complete });
  }

  const existing = new Map((await db.collection('storms').get()).docs.map((d) => [d.id, d.data()]));
  const storms = [];
  for (const ev of events) {
    const old = existing.get(String(ev.id));
    const evEnd = parseGdacsTime(ev.to);
    // Ended storms with no newer advisory don't need another timeline request, unless GDACS
    // still flags them current and they are recent: a storm wrongly stored as ended must be
    // re-evaluated, otherwise it stays stuck as ended even after the status rule is fixed.
    const settled = old && old.status === 'ended' && Number.isFinite(evEnd) && evEnd <= old.lastAdvisory
      && (!ev.current || (Date.now() - old.lastAdvisory) / 3.6e6 > STATUS_GRACE_HOURS);
    if (settled) {
      storms.push(old);
      continue;
    }
    try {
      const nowMs = Date.now();
      const storm = buildStorm(ev, normalizeTimeline(await fetchTimelineItems(ev.id)), nowMs);
      if (!storm) { log('storm', `${ev.name}: no observed points, skipped`); continue; }
      storms.push(storm);
      if (!DRY) await db.collection('storms').doc(String(ev.id)).set(storm);
      const ageH = ((nowMs - storm.lastAdvisory) / 3.6e6).toFixed(1);
      log('storm', `${storm.name} ${storm.status} ${storm.current.kt}kt (${storm.forecast.length} forecast pts) lastAdvisory=${new Date(storm.lastAdvisory).toISOString()} age=${ageH}h iscurrent=${ev.current}`);
    } catch (err) {
      log('ERR', `${ev.name}: ${err.message}`);
      if (old) storms.push(old); // keep the last good copy
    }
  }
  if (!DRY) {
    // Only delete stored storms when every level was fetched, otherwise a failed
    // query would wipe storms that are still active.
    if (complete) {
      const ids = new Set(events.map((e) => String(e.id)));
      for (const id of existing.keys()) if (!ids.has(id)) await db.collection('storms').doc(id).delete();
    }
    await db.collection('meta').doc('monitor').set({ lastRun: Date.now(), events: events.length, complete });
  }
  return { storms, complete };
}

// ---- alerts -----------------------------------------------------------------------
async function notifyUsers(storms, complete) {
  const active = storms.filter((s) => s.status === 'active');
  log('notify', `${active.length} active storm(s): ${active.map((s) => s.name).join(', ') || '-'}`);
  if (!active.length) return;
  const stormIds = new Set(storms.map((s) => String(s.id)));
  const users = await db.collection('users').get();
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
    // Prune only after a complete fetch: with a partial list, entries of storms we just
    // failed to fetch would be dropped and the user re-notified on the next good run.
    if (complete) {
      for (const k of Object.keys(entries)) if (!stormIds.has(k.split(':')[0])) delete entries[k];
    }
    await nref.set({ entries, updatedAt: Date.now() });
  }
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
  } else {
    const { storms, complete } = await refreshStorms();
    await notifyUsers(storms, complete);
    log('done', DRY ? 'dry run, nothing written or sent' : 'ok');
  }
} catch (err) {
  // GDACS being slow/down is not a bug in this repo: the next run (15 min) will retry,
  // so exit 0 and avoid a failure email every time.
  const transient = isTransient(err);
  console.error(transient ? '[WARN] GDACS unreachable, will retry next run:' : '[FATAL]', err.message);
  process.exit(transient ? 0 : 1);
}