// storm-monitor.js — ATCF a-decks -> Firestore `storms` + FCM alerts for `users` rules.
// Sources: NHC aid_public (al, ep, cp) and the UCAR/RAL open a-deck mirror (wp, io, sh = JTWC systems).
// Run:  node storm-monitor.js          (real run)
//       node storm-monitor.js --dry    (fetch + log what would be sent, write/send nothing)
//       node storm-monitor.js --test   (send one test push to TEST_DEVICE_TOKEN)
//
// Optional env GLOBAL_ADECK_SOURCES (JSON array) adds extra a-deck sources, e.g. for wp / io / sh:
//   [{"name":"mirror","basins":["wp","io","sh"],"listing":"https://host/adecks/",
//     "template":"https://host/adecks/a{basin}{nn}{year}.dat.gz"}]
// `listing` is optional (an Apache-style index page); without it every number is probed.
import axios from 'axios';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { decideNotifications, formatMessage } from './lib/logic.js';
import {
  BASINS, parseListing, parseAdeck, decodeAdeck, buildStormFromAdeck, deriveStatus, techSummary,
} from './lib/atcf.js';

const H = 3.6e6;
const NHC_DIR = 'https://ftp.nhc.noaa.gov/atcf/aid_public/';
const UCAR_DIR = 'https://hurricanes.ral.ucar.edu/repository/data/adecks_open/';
const STALE_HOURS = Number(process.env.STALE_HOURS) || 12; // no new fix for this long => ended
const LISTING_MAX_AGE_H = 72; // only fetch a-decks touched in the last 3 days
const RETENTION_DAYS = 14; // ended storms stay in Firestore this long
const CONCURRENCY = 6;
const PROBE_BYTES = 128 * 1024; // cheap first look at a file we have no active copy of
const USERS_COLLECTION = 'users'; // doc id = FCM token, field `rules`
const DRY = process.env.DRY_RUN === '1' || process.argv.includes('--dry');
const TEST = process.argv.includes('--test');

// Highest number worth probing per basin when a source has no directory listing (plus invests 90-99).
const PROBE_MAX = { al: 25, ep: 25, cp: 6, wp: 40, io: 10, sh: 30 };

const SOURCES = [
  {
    name: 'nhc',
    basins: BASINS, // the listing reveals whatever basins NHC actually mirrors
    probeBasins: ['al', 'ep', 'cp'], // listing outage fallback: probe only the basins NHC owns
    listing: NHC_DIR,
    template: `${NHC_DIR}a{basin}{nn}{year}.dat.gz`,
  },
  {
    // UCAR/RAL open a-decks: NHC + JTWC systems, plain text, files are huge (5-40 MB) and every
    // file shows the same "last modified", so: HEAD for the size, and only when it changed
    // download the last `tail` bytes (newest cycles) plus the file head (start time).
    name: 'ucar',
    basins: ['wp', 'io', 'sh'],
    listing: UCAR_DIR,
    template: `${UCAR_DIR}a{basin}{nn}{year}.dat`,
    tail: 2 * 1024 * 1024, // ~3-4 forecast cycles (one cycle is roughly 0.5 MB)
    sizeCheck: true,
    ignoreListingAge: true,
  },
  ...extraSources(),
];

function extraSources() {
  if (!process.env.GLOBAL_ADECK_SOURCES) return [];
  try {
    const arr = JSON.parse(process.env.GLOBAL_ADECK_SOURCES);
    return arr.filter((s) => s?.template && Array.isArray(s.basins));
  } catch (err) {
    console.error(`[WARN] GLOBAL_ADECK_SOURCES is not valid JSON: ${err.message}`);
    return [];
  }
}

const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_KEY)) });
const db = getFirestore();
db.settings({ ignoreUndefinedProperties: true });

// Network errors / 5xx: worth retrying, and not worth failing the workflow over.
const isTransient = (err) => err?.transient
  || (err?.isAxiosError && (['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)
    || err.response?.status >= 500));

// Returns the body as a Buffer, or null for 404 (and other 4xx): a missing file is normal, not an error.
async function getBuffer(url, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await axios.get(url, {
        timeout: 20000,
        responseType: 'arraybuffer',
        transformResponse: (x) => x,
        validateStatus: (s) => s < 500,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StormStation/2.0)' },
      });
      if (res.status === 200) return Buffer.from(res.data);
      if (res.status !== 404) log('http', `${res.status} ${url}`);
      return null;
    } catch (err) {
      if (attempt >= tries || !isTransient(err)) throw err;
      log('retry', `${err.code ?? err.message} ${url.split('/').slice(-1)[0]} (attempt ${attempt}/${tries})`);
      await sleep(1500 * attempt);
    }
  }
}

// Size of a remote file without downloading it (null if unknown).
async function headSize(url) {
  try {
    const res = await axios.head(url, { timeout: 15000, validateStatus: (s) => s < 500, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StormStation/2.0)' } });
    const n = Number(res.headers['content-length']);
    return res.status === 200 && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// Byte range of a file. Returns { buf, total, partial }; falls back to the whole file if the
// server ignores Range. null on 404.
async function getRange(url, range, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await axios.get(url, {
        timeout: 30000,
        responseType: 'arraybuffer',
        transformResponse: (x) => x,
        maxContentLength: 80 * 1024 * 1024,
        validateStatus: (s) => s < 500,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; StormStation/2.0)', Range: range },
      });
      if (res.status !== 200 && res.status !== 206) {
        if (res.status !== 404) log('http', `${res.status} ${url}`);
        return null;
      }
      const buf = Buffer.from(res.data);
      const total = Number(String(res.headers['content-range'] ?? '').split('/')[1]) || buf.length;
      return { buf, total, partial: res.status === 206 };
    } catch (err) {
      if (attempt >= tries || !isTransient(err)) throw err;
      log('retry', `${err.code ?? err.message} ${url.split('/').slice(-1)[0]} (attempt ${attempt}/${tries})`);
      await sleep(1500 * attempt);
    }
  }
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }));
  return out;
}

// ---- discovery -----------------------------------------------------------------------
// Years an ATCF id can carry right now: current year, previous year around New Year, and the
// next year for the southern hemisphere (its season numbering rolls over in July).
function candidateYears(basin, now) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const years = new Set([y]);
  if (m <= 1) years.add(y - 1);
  if (basin === 'sh' && m >= 6) years.add(y + 1);
  return years;
}
const urlFor = (src, c) => src.template
  .replaceAll('{basin}', c.basin).replaceAll('{nn}', c.nn)
  .replaceAll('{year}', c.year).replaceAll('{yy}', c.year.slice(2));

// -> { candidates: [{ id, basin, nn, year, urls: [{ source, url }] }], failures }
async function discover(now) {
  const found = new Map();
  let failures = 0;
  const add = (src, c) => {
    const id = `${c.basin}${c.nn}${c.year}`;
    const e = found.get(id) ?? { id, basin: c.basin, nn: c.nn, year: c.year, urls: [] };
    e.urls.push({ source: src.name, url: urlFor(src, c), tail: src.tail, sizeCheck: src.sizeCheck });
    found.set(id, e);
  };

  for (const src of SOURCES) {
    let listed = null;
    if (src.listing) {
      try {
        const buf = await getBuffer(src.listing);
        if (buf) listed = parseListing(buf.toString('utf8'));
        else failures++;
      } catch (err) {
        failures++;
        log('ERR', `${src.name} listing: ${err.message}`);
      }
    }
    if (listed) {
      let n = 0;
      for (const f of listed) {
        if (!src.basins.includes(f.basin) || !candidateYears(f.basin, now).has(Number(f.year))) continue;
        if (!src.ignoreListingAge && Number.isFinite(f.mtime) && (now.getTime() - f.mtime) / H > LISTING_MAX_AGE_H) continue;
        add(src, f);
        n++;
      }
      log('discover', `${src.name}: ${listed.length} a-deck(s) listed, ${n} recently updated`);
      continue;
    }
    // no listing (or it failed): probe the file names directly; misses are silent 404s
    let n = 0;
    for (const basin of src.probeBasins ?? src.basins) {
      const nums = [
        ...Array.from({ length: PROBE_MAX[basin] ?? 30 }, (_, i) => i + 1),
        ...Array.from({ length: 10 }, (_, i) => 90 + i),
      ];
      for (const year of candidateYears(basin, now)) {
        for (const num of nums) { add(src, { basin, nn: String(num).padStart(2, '0'), year: String(year) }); n++; }
      }
    }
    log('discover', `${src.name}: probing ${n} file name(s)`);
  }
  return { candidates: [...found.values()], failures };
}

// ---- storms -> Firestore ---------------------------------------------------------
// Fetches one candidate. Never throws: { storm } | { unchanged } | { missing } | { error }.
async function loadCandidate(c, nowMs, old) {
  let lastError = null;
  for (const { source, url, tail, sizeCheck } of c.urls) {
    try {
      let text;
      let total = null;
      let startedAt = old?.startedAt ?? null;
      let storm = null;
      if (tail) {
        const size = sizeCheck ? await headSize(url) : null;
        if (old && size != null && old.sourceName === source && old.sourceSize === size) return { unchanged: true };
        const grab = async (bytes) => {
          const r = await getRange(url, `bytes=-${bytes}`);
          if (!r) return null;
          total = r.total;
          let t = decodeAdeck(r.buf);
          if (r.partial) {
            t = t.slice(t.indexOf('\n') + 1); // first line is cut off
            if (startedAt == null) { // start time = first line of the file
              const head = await getRange(url, 'bytes=0-4095');
              startedAt = parseAdeck(head ? decodeAdeck(head.buf) : '')[0]?.dtg ?? null;
            }
          }
          return t;
        };
        const build = (t) => buildStormFromAdeck(parseAdeck(t), { basin: c.basin, nn: c.nn, year: c.year, source, startedAt }, nowMs, STALE_HOURS);
        // A system we don't hold as active gets a small first look: if it is long over, that is all
        // we download. Only live systems get the big tail with the full forecast cycles.
        text = null;
        if (!old || old.status !== 'active') {
          text = await grab(PROBE_BYTES);
          if (text == null) continue; // 404: try the next source
          storm = build(text);
        }
        if (!storm || storm.status === 'active') {
          text = await grab(tail);
          if (text == null) continue;
          storm = build(text);
        }
      } else {
        const b = await getBuffer(url);
        if (!b) continue;
        text = decodeAdeck(b);
        storm = buildStormFromAdeck(parseAdeck(text), { basin: c.basin, nn: c.nn, year: c.year, source }, nowMs, STALE_HOURS);
      }
      if (!storm) { log('storm', `${c.id}: no usable position in ${url}, skipped`); return { missing: true }; }
      storm.sourceName = source;
      storm.sourceSize = total;
      return { storm, techs: techSummary(parseAdeck(text)) };
    } catch (err) {
      lastError = err;
      log('ERR', `${c.id} (${source}): ${err.message}`);
    }
  }
  return lastError ? { error: lastError } : { missing: true };
}

const storedChanged = (old, s) => !old || !old.forecastTrack || old.lastAdvisory !== s.lastAdvisory
  || old.forecastCycle !== s.forecastCycle || old.status !== s.status || old.sourceSize !== s.sourceSize;

async function refreshStorms() {
  const now = new Date();
  const nowMs = now.getTime();
  const { candidates, failures } = await discover(now);
  if (!candidates.length && failures) {
    throw Object.assign(new Error('no a-deck source reachable; keeping existing data'), { transient: true });
  }

  const existing = new Map((await db.collection('storms').get()).docs.map((d) => [d.id, d.data()]));
  const results = await pool(candidates, CONCURRENCY, (c) => loadCandidate(c, nowMs, existing.get(c.id)));

  const storms = new Map();
  let errors = 0;
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const r = results[i];
    const old = existing.get(c.id);
    if (r.error) {
      errors++;
      if (old?.basin) storms.set(c.id, old); // keep the last good copy
      continue;
    }
    if (!r.storm) continue; // missing or unchanged: handled by the aging pass below
    const s = r.storm;
    storms.set(c.id, s);
    if (!DRY && storedChanged(old, s)) await db.collection('storms').doc(c.id).set(s);
    const ageH = ((nowMs - s.lastAdvisory) / H).toFixed(1);
    log('storm', `${s.name} [${s.id}] ${s.status} ${s.current.type ?? '-'} ${s.current.kt ?? '?'}kt `
      + `(${s.forecast.length} fc pts from ${s.forecastSource ?? 'none'}) age=${ageH}h`);
    if (s.status === 'active') log('diag', `${s.id}: aids in file (newest part): ${r.techs}`);
  }

  // Stored storms that weren't refreshed this run: age them by time only, so a failed
  // fetch can never end or delete a storm that is still active.
  for (const [id, old] of existing) {
    if (storms.has(id)) continue;
    const ageH = (nowMs - old.lastAdvisory) / H;
    if (!old.basin || !Number.isFinite(ageH) || ageH > RETENTION_DAYS * 24) {
      // legacy GDACS docs (no `basin` field) are purged here too
      if (!DRY) await db.collection('storms').doc(id).delete();
      log('storm', `${id}: removed (${old.basin ? 'past retention' : 'legacy GDACS doc'})`);
      continue;
    }
    if (old.status === 'active' && deriveStatus(old.lastAdvisory, nowMs, STALE_HOURS) === 'ended') {
      const ended = { ...old, status: 'ended', forecast: [], forecastTrack: [], forecastPeakKt: null, updatedAt: nowMs };
      if (!DRY) await db.collection('storms').doc(id).set(ended);
      storms.set(id, ended);
      log('storm', `${old.name} [${id}] marked ended (no fix for ${ageH.toFixed(1)}h)`);
      continue;
    }
    storms.set(id, old);
  }

  if (!DRY) {
    await db.collection('meta').doc('monitor').set({
      lastRun: nowMs, candidates: candidates.length, storms: storms.size, errors, sourceFailures: failures,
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
    const storms = await refreshStorms();
    await notifyUsers(storms);
    log('done', DRY ? 'dry run, nothing written or sent' : 'ok');
  }
} catch (err) {
  // A source being slow/down is not a bug in this repo: the next run (15 min) will retry,
  // so exit 0 and avoid a failure email every time.
  const transient = isTransient(err);
  console.error(transient ? '[WARN] a-deck source unreachable, will retry next run:' : '[FATAL]', err.message);
  process.exit(transient ? 0 : 1);
}
