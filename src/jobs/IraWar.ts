// iranwarmap-sync.ts
// Fetch iranwarmap.com -> parse initialEvents -> dedupe -> translate (cached) -> Turso.
// Chunked so a large feed doesn't hit Val Town's 60s timeout.
//
// Shape of the run: ONE fetch of the page, then a strict sequential queue
// over the pending events — item[0] fully finishes (cache read, translate,
// upsert, jitter) before item[1] starts. No item ever overlaps another.
//
// Bot-mitigation notes:
//   * Full Chrome 138 / Win10 header set. Missing sec-ch-ua / Sec-Fetch-*
//     is the loudest "script pretending to be a browser" tell.
//   * Cookie jar. Deno fetch() does not persist cookies between calls;
//     a real browser does. Keep them.
//   * Cron stagger: 0-4s of random delay before the first request so we
//     don't hit the site at exactly :00 / :15 / :30 / :45 every time.
//   * browserFetch(): retry + backoff on 403/429/503, honouring Retry-After.
//   * Turso-backed translation cache. Identical English strings are
//     translated at most once, ever. Biggest single reduction in outbound
//     API volume.
//   * Small jitter between events so the request cadence has natural
//     variance instead of looking like a metronome.
//
// Sequential-only notes:
//   * No Promise.race, no Promise.all, no fire-and-forget timers.
//   * translateToId() is awaited directly; translate.js time-boxes each
//     network request internally via AbortController, so the caller does
//     not need a second deadline.
//   * ensureTable() issues its two CREATE TABLE statements as two separate
//     awaited Turso requests, not one batched pipeline.

import { translateToId, TRANSLATE_WORST_CASE_MS } from "./utils/translate.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const TURSO_URL = Deno.env.get("TURSO_URL");
const TURSO_AUTH_TOKEN = Deno.env.get("TURSO_AUTH_TOKEN");

const TARGET_URL = "https://iranwarmap.com";

// Full Chrome 138 on Windows 10. sec-ch-ua and Sec-Fetch-* are the headers
// whose absence most often marks a request as scripted.
// Deliberately NOT setting Accept-Encoding: Deno adds it and decompresses
// for us; setting it manually disables auto-decompress.
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
  "Accept":
    "text/html,application/xhtml+xml,application/xml;q=0.9," +
    "image/avif,image/webp,image/apng,*/*;q=0.8," +
    "application/signed-exchange;v=b3;q=0.7",
  "Accept-Language": "en-US,en;q=0.9",
  "sec-ch-ua":
    '"Not)A;Brand";v="8", "Chromium";v="138", "Google Chrome";v="138"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-User": "?1",
  "Sec-Fetch-Dest": "document",
  "Upgrade-Insecure-Requests": "1",
  "Priority": "u=0, i",
};

const RUN_BUDGET_MS = 300_000;
const HEADROOM_MS = 8_000;
const FETCH_TIMEOUT_MS = 20_000;

// Documented for readers: worst-case single-item translation latency.
// Not used as a caller-side deadline — translate.js enforces its own.
const _PER_ITEM_WORST_CASE_MS = TRANSLATE_WORST_CASE_MS;

let START = Date.now();
const elapsed = () => Date.now() - START;
const timeLeft = () => RUN_BUDGET_MS - elapsed();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min + 1));

// ---------------------------------------------------------------------------
// Cookie jar
// ---------------------------------------------------------------------------
const cookieJar = new Map<string, string>();

function absorbCookies(res: Response) {
  const list =
    (res.headers as unknown as { getSetCookie?: () => string[] })
      .getSetCookie?.() ?? [];
  for (const raw of list) {
    const [pair] = String(raw).split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) {
      cookieJar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}

function cookieHeader(): string | undefined {
  if (cookieJar.size === 0) return undefined;
  return [...cookieJar].map(([k, v]) => `${k}=${v}`).join("; ");
}

// ---------------------------------------------------------------------------
// browserFetch: headers + cookies + retry/backoff on 403/429/503.
// Retries are sequential: sleep, then try again.
// ---------------------------------------------------------------------------
async function browserFetch(
  url: string,
  init: RequestInit = {},
  attempts = 3,
): Promise<Response> {
  const headers: Record<string, string> = {
    ...BROWSER_HEADERS,
    ...((init.headers as Record<string, string>) ?? {}),
  };
  const cookies = cookieHeader();
  if (cookies) headers["Cookie"] = cookies;

  let lastErr: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, { ...init, headers, redirect: "follow" });
      absorbCookies(res);

      if (res.status === 403 || res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get("Retry-After") ?? "0");
        const waitMs = ra > 0 ? ra * 1000 : jitter(2000, 4000) * (attempt + 1);
        console.warn(
          `[fetch] HTTP ${res.status} (attempt ${attempt + 1}/${attempts}); ` +
            `retry in ${waitMs}ms`,
        );
        await sleep(waitMs);
        continue;
      }
      return res;
    } catch (e) {
      lastErr = e;
      const waitMs = jitter(800, 1800) * (attempt + 1);
      console.warn(
        `[fetch] network error (attempt ${attempt + 1}/${attempts}): ` +
          `${(e as Error).message}; retry in ${waitMs}ms`,
      );
      await sleep(waitMs);
    }
  }
  if (lastErr) throw lastErr;
  throw new Error("browserFetch: exhausted retries");
}

// ---------------------------------------------------------------------------
// Turso pipeline helpers
// ---------------------------------------------------------------------------
function typedArg(value: unknown) {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

async function tursoPipeline(stmts: Array<{ sql: string; args?: unknown[] }>) {
  const base = TURSO_URL!.replace(/\/+$/, "");
  const requests = [
    ...stmts.map(({ sql, args }) => ({
      type: "execute",
      stmt: { sql, args: (args || []).map(typedArg) },
    })),
    { type: "close" },
  ];

  const res = await fetch(`${base}/v2/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) {
    throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
  }
    const data = await res.json();
  const bad = data.results.find((r) => r.type === "error");
  if (bad) throw new Error("Turso SQL: " + bad.error.message);
  return data;
}

// Two separate, awaited CREATE TABLE calls — no batching.
async function ensureTable() {
  await tursoPipeline([
    {
      sql: `CREATE TABLE IF NOT EXISTS warfare_events (
              id          TEXT PRIMARY KEY,
              title       TEXT,
              status      TEXT,
              location    TEXT,
              date        TEXT,
              longitude   REAL,
              latitude    REAL,
              athumbnail  TEXT,
              reference   TEXT
            )`,
    },
  ]);
  await tursoPipeline([
    {
      sql: `CREATE TABLE IF NOT EXISTS translation_cache (
              en       TEXT PRIMARY KEY,
              id       TEXT NOT NULL,
              updated  INTEGER NOT NULL
            )`,
    },
  ]);
}

// ---------------------------------------------------------------------------
// Translation cache (Turso-backed). get/set are each a single awaited
// Turso request; no overlap with the translate call because translateToId
// is awaited before any set is issued.
// ---------------------------------------------------------------------------
const translationCache = {
  async get(key: string): Promise<string | null> {
    const out = await tursoPipeline([
      { sql: `SELECT id FROM translation_cache WHERE en = ?`, args: [key] },
    ]);
    const row = out?.results?.[0]?.response?.result?.rows?.[0];
    return row?.[0]?.value ?? null;
  },
  async set(key: string, value: string): Promise<void> {
    await tursoPipeline([
      {
        sql: `INSERT OR REPLACE INTO translation_cache (en, id, updated)
              VALUES (?, ?, ?)`,
        args: [key, value, Date.now()],
      },
    ]);
  },
};

// ---------------------------------------------------------------------------
// Recategorization
// ---------------------------------------------------------------------------
const TYPE_MAP: Record<string, string> = {
  airstrike: "bomb-1",
  artillery_strike: "bomb-1",
  missile_launch: "bomb-1",
  naval_incident: "bomb-1",

  nuclear: "elect-1",
  sanctions: "elect-1",

  diplomatic: "speech-10",
  other: "phone-2",
  casualty_report: "dead-2",
  "missile_launch|drone_strike": "shahed-1",
  explosion: "fires-1",
  ground_operation: "ak-1",
  mobilization: "ak-1",
  drone_strike: "drone-2",
  air_defense: "aa-2",
};

const recategorize = (type: string) => TYPE_MAP[type] ?? "phone-2";

// ---------------------------------------------------------------------------
// STEP 1 - fetch the page (once)
// ---------------------------------------------------------------------------
async function fetchMainHtml(): Promise<string> {
  // Cron stagger: 0-4s random so the request doesn't land on a perfect tick.
  await sleep(jitter(0, 4000));
  console.log(`[1] GET ${TARGET_URL}`);
  const res = await browserFetch(TARGET_URL, {
    method: "GET",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  console.log(
    `[1] got ${html.length} chars (${elapsed()}ms, ` +
      `cookies=${cookieJar.size})`,
  );
  return html;
}

// ---------------------------------------------------------------------------
// STEP 2 - parse initialEvents from the Next.js RSC payload
// ---------------------------------------------------------------------------
function extractInitialEvents(html: string): any[] {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/gs;
  let payload = "";
  let m;
  while ((m = re.exec(html)) !== null) {
    try {
      payload += JSON.parse(m[1]);
    } catch {
      /* skip bad chunk */
    }
  }
  if (!payload) throw new Error("No RSC payload found");

  const key = '"initialEvents":';
  const start = payload.indexOf(key);
  if (start === -1) throw new Error("initialEvents not found");

  const i = start + key.length;
  let depth = 0,
    inStr = false,
    esc = false;
  for (let j = i; j < payload.length; j++) {
    const c = payload[j];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else {
      if (c === '"') inStr = true;
      else if (c === "[") depth++;
      else if (c === "]") {
        depth--;
        if (depth === 0) {
          const arr = JSON.parse(payload.slice(i, j + 1));
          console.log(`[2] parsed ${arr.length} events (${elapsed()}ms)`);
          return arr;
        }
      }
    }
  }
  throw new Error("Unbalanced initialEvents array");
}

// ---------------------------------------------------------------------------
// STEP 3 - dedupe by id only (keep first occurrence)
// ---------------------------------------------------------------------------
function dedupeById(rawEvents: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const e of rawEvents) {
    if (!e?.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  console.log(`[3] deduped ids: ${out.length} unique (${elapsed()}ms)`);
  return out;
}

// ---------------------------------------------------------------------------
// STEP 4 - ask Turso which of those ids already exist.
// Chunks are looked up one at a time; no Promise.all over chunk queries.
// ---------------------------------------------------------------------------
async function filterAlreadyStored(rawEvents: any[]): Promise<any[]> {
  if (rawEvents.length === 0) return [];

  const CHUNK = 200;
  const known = new Set<string>();

  for (let i = 0; i < rawEvents.length; i += CHUNK) {
    const ids = rawEvents.slice(i, i + CHUNK).map((e) => e.id);
    const placeholders = ids.map(() => "?").join(",");
    const out = await tursoPipeline([
      {
        sql: `SELECT id FROM warfare_events WHERE id IN (${placeholders})`,
        args: ids,
      },
    ]);
    const rows = out?.results?.[0]?.response?.result?.rows || [];
    for (const r of rows) if (r[0]?.value) known.add(r[0].value);
  }

  const pending = rawEvents.filter((e) => !known.has(e.id));
  console.log(
    `[4] already stored: ${rawEvents.length - pending.length}, ` +
      `pending (unparsed): ${pending.length} (${elapsed()}ms)`,
  );
  return pending;
}

// ---------------------------------------------------------------------------
// STEP 5 - map a raw event into the normalized record shape
// ---------------------------------------------------------------------------
function mapEvent(e: any) {
  return {
    id: e.id,
    title: e.title ?? null,
    status: recategorize(e.type),
    location: e.locationName ?? null,
    date: e.timestamp ?? null,
    longitude: typeof e.lng === "number" ? e.lng : null,
    latitude: typeof e.lat === "number" ? e.lat : null,
    athumbnail: null,
    reference: e.sourceUrl ?? null,
  };
}

// ---------------------------------------------------------------------------
// STEP 6+7 - map, translate (cached), store one by one
//
// Fully sequential. For each item, in order:
//   1. await cache probe (read-only, one Turso request)
//   2. await translateToId (which internally awaits its own cache read,
//      then its own provider request, then its own cache write)
//   3. await upsert into warfare_events
//   4. await jitter sleep (only when the item wasn't a cache hit)
//
// No Promise.race, no Promise.all, no fire-and-forget timers. If the item's
// translation is slow, the loop simply waits.
// ---------------------------------------------------------------------------
async function translateAndStoreOneByOne(pendingRaw: any[]) {
  let saved = 0;
  let skipped = 0;
  let cacheHits = 0;
  let i = 0;

  for (; i < pendingRaw.length; i++) {
    if (timeLeft() < HEADROOM_MS) {
      console.warn(
        `[6/7] time budget out at ${i}/${pendingRaw.length}; deferring rest`,
      );
      break;
    }

    const ev = mapEvent(pendingRaw[i]);

    if (!ev.title) {
      console.warn(`[6/7] skip ${ev.id}: empty source title`);
      skipped++;
      continue;
    }

    // Was this a cache hit? Visibility only — translateToId will do its
    // own cache read internally. This probe is a single sequential Turso
    // request that finishes before the translate call begins.
    let wasCached = false;
    try {
      const probe = await translationCache.get(String(ev.title).trim());
      wasCached = probe !== null;
    } catch {
      /* ignore — translateToId will re-attempt its own cache read */
    }

    let translated: string;
    try {
      // Single awaited call. translate.js time-boxes each network request
      // internally, so no caller-side deadline is needed.
      translated = await translateToId(ev.title, translationCache);
    } catch (err) {
      console.warn(
        `[6/7] skip ${ev.id}: translate failed (${(err as Error).message}) | ` +
          `title="${ev.title}"`,
      );
      skipped++;
      continue;
    }

    if (!translated || !String(translated).trim()) {
      console.warn(
        `[6/7] skip ${ev.id}: empty translation | title="${ev.title}"`,
      );
      skipped++;
      continue;
    }
    if (wasCached) cacheHits++;

    try {
      await tursoPipeline([
        {
          sql: `INSERT OR REPLACE INTO warfare_events
                  (id, title, status, location, date,
                   longitude, latitude, athumbnail, reference)
                VALUES (?,?,?,?,?,?,?,?,?)`,
          args: [
            ev.id,
            translated,
            ev.status,
            ev.location,
            ev.date,
            ev.longitude,
            ev.latitude,
            ev.athumbnail,
            ev.reference,
          ],
        },
      ]);
      saved++;
    } catch (err) {
      console.error(
        `[6/7] upsert failed for ${ev.id}: ${(err as Error).message}`,
      );
      skipped++;
    }

    if ((i + 1) % 25 === 0) {
      console.log(
        `[6/7] processed ${i + 1}/${pendingRaw.length} ` +
          `(cacheHits=${cacheHits}, ${elapsed()}ms)`,
      );
    }

    // Small jitter between events so the outbound cadence has variance.
    // Skipped entirely when the item was a cache hit, so we don't waste
    // budget being slow for no reason.
    if (!wasCached && i + 1 < pendingRaw.length) {
      await sleep(jitter(80, 260));
    }
  }

  console.log(
    `[6/7] saved ${saved}, skipped ${skipped}, ` +
      `deferred ${pendingRaw.length - i} (cacheHits=${cacheHits}, ${elapsed()}ms)`,
  );
  return { saved, skipped, deferred: pendingRaw.length - i, cacheHits };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
async function run() {
  await ensureTable();

  const html = await fetchMainHtml();
  const raw = extractInitialEvents(html);
  const dedupedIds = dedupeById(raw);
  const pendingRaw = await filterAlreadyStored(dedupedIds);

  if (pendingRaw.length === 0) {
    console.log(`[done] nothing new (${elapsed()}ms)`);
    return;
  }

  const { saved, skipped, deferred, cacheHits } =
    await translateAndStoreOneByOne(pendingRaw);

  console.log(
    `[done] total=${dedupedIds.length} pending=${pendingRaw.length} ` +
      `saved=${saved} skipped=${skipped} deferred=${deferred} ` +
      `cacheHits=${cacheHits} in ${elapsed()}ms`,
  );

  if (saved === 0 && skipped > 0) {
    console.warn(
      `[warn] nothing saved but ${skipped} events were skipped this run — ` +
        `translator or DB may be unhealthy`,
    );
  }
}

// ---------------------------------------------------------------------------
// Cron entrypoint (Val Town)
// ---------------------------------------------------------------------------
export default async function () {
  START = Date.now();
  if (!TURSO_URL || !TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }
  try {
    await run();
  } catch (err) {
    console.error("Pipeline failed:", err);
    throw err;
  }
}

if (import.meta.main) {
  await run();
}
