// src/jobs/ira-war.ts
// Fetch iranwarmap.com -> parse initialEvents -> dedupe -> translate (cached) -> Turso.

import type { Env } from "../env.d";
import {
  makeTranslateToId,
  TRANSLATE_WORST_CASE_MS,
} from "./utils/translate";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const TARGET_URL = "https://iranwarmap.com";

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

const _PER_ITEM_WORST_CASE_MS = TRANSLATE_WORST_CASE_MS;

// Run-scoped timer. Reset at the top of runIraWar.
let START = Date.now();
const elapsed = () => Date.now() - START;
const timeLeft = () => RUN_BUDGET_MS - elapsed();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min + 1));

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
interface TranslationCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

interface RawEvent {
  id?: string;
  title?: string;
  type?: string;
  locationName?: string;
  timestamp?: string;
  lng?: number;
  lat?: number;
  sourceUrl?: string;
}

interface MappedEvent {
  id: string;
  title: string | null;
  status: string;
  location: string | null;
  date: string | null;
  longitude: number | null;
  latitude: number | null;
  athumbnail: null;
  reference: string | null;
}

// ---------------------------------------------------------------------------
// Cookie jar (per-invocation, not persisted across invocations)
// ---------------------------------------------------------------------------
const cookieJar = new Map<string, string>();

function absorbCookies(res: Response): void {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const list = headers.getSetCookie?.() ?? [];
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
// browserFetch
// ---------------------------------------------------------------------------
async function browserFetch(
  url: string,
  init: RequestInit = {},
  attempts = 3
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
            `retry in ${waitMs}ms`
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
          `${(e as Error).message}; retry in ${waitMs}ms`
      );
      await sleep(waitMs);
    }
  }
  if (lastErr) throw lastErr;
  throw new Error("browserFetch: exhausted retries");
}

// ---------------------------------------------------------------------------
// Turso helpers
// ---------------------------------------------------------------------------
type TypedValue =
  | { type: "null"; value: null }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string };

function typedArg(value: unknown): TypedValue {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) } // preserves your original behavior
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

async function tursoPipeline(
  env: Env,
  stmts: Array<{ sql: string; args?: unknown[] }>
): Promise<{
  results?: Array<{ type: string; response?: any; error?: { message?: string } }>;
}> {
  const base = env.TURSO_URL.replace(/\/+$/, "");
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
      Authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests }),
  });
  if (!res.ok) {
    throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const bad = data?.results?.find((r: any) => r.type === "error");
  if (bad) throw new Error("Turso SQL: " + (bad.error?.message ?? "unknown"));
  return data;
}

async function ensureTable(env: Env): Promise<void> {
  await tursoPipeline(env, [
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
  await tursoPipeline(env, [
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
// Translation cache factory — env-scoped
// ---------------------------------------------------------------------------
function makeTranslationCache(env: Env): TranslationCache {
  return {
    async get(key: string): Promise<string | null> {
      const out = await tursoPipeline(env, [
        { sql: `SELECT id FROM translation_cache WHERE en = ?`, args: [key] },
      ]);
      const row = out?.results?.[0]?.response?.result?.rows?.[0];
      return row?.[0]?.value ?? null;
    },
    async set(key: string, value: string): Promise<void> {
      await tursoPipeline(env, [
        {
          sql: `INSERT OR REPLACE INTO translation_cache (en, id, updated)
                VALUES (?, ?, ?)`,
          args: [key, value, Date.now()],
        },
      ]);
    },
  };
}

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

const recategorize = (type: string | undefined): string =>
  TYPE_MAP[type ?? ""] ?? "phone-2";

// ---------------------------------------------------------------------------
// Step 1 — fetch page
// ---------------------------------------------------------------------------
async function fetchMainHtml(): Promise<string> {
  await sleep(jitter(0, 4000));
  console.log(`[1] GET ${TARGET_URL}`);
  const res = await browserFetch(TARGET_URL, {
    method: "GET",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  console.log(
    `[1] got ${html.length} chars (${elapsed()}ms, cookies=${cookieJar.size})`
  );
  return html;
}

// ---------------------------------------------------------------------------
// Step 2 — parse initialEvents from the Next.js RSC payload
// ---------------------------------------------------------------------------
function extractInitialEvents(html: string): RawEvent[] {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/gs;
  let payload = "";
  let m: RegExpExecArray | null;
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
  let depth = 0;
  let inStr = false;
  let esc = false;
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
          const arr = JSON.parse(payload.slice(i, j + 1)) as RawEvent[];
          console.log(`[2] parsed ${arr.length} events (${elapsed()}ms)`);
          return arr;
        }
      }
    }
  }
  throw new Error("Unbalanced initialEvents array");
}

// ---------------------------------------------------------------------------
// Step 3 — dedupe by id
// ---------------------------------------------------------------------------
function dedupeById(rawEvents: RawEvent[]): RawEvent[] {
  const seen = new Set<string>();
  const out: RawEvent[] = [];
  for (const e of rawEvents) {
    if (!e?.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  console.log(`[3] deduped ids: ${out.length} unique (${elapsed()}ms)`);
  return out;
}

// ---------------------------------------------------------------------------
// Step 4 — filter already-stored IDs
// ---------------------------------------------------------------------------
async function filterAlreadyStored(
  env: Env,
  rawEvents: RawEvent[]
): Promise<RawEvent[]> {
  if (rawEvents.length === 0) return [];

  const CHUNK = 200;
  const known = new Set<string>();

  for (let i = 0; i < rawEvents.length; i += CHUNK) {
    const ids = rawEvents
      .slice(i, i + CHUNK)
      .map((e) => e.id)
      .filter((x): x is string => typeof x === "string");
    if (ids.length === 0) continue;
    const placeholders = ids.map(() => "?").join(",");
    const out = await tursoPipeline(env, [
      {
        sql: `SELECT id FROM warfare_events WHERE id IN (${placeholders})`,
        args: ids,
      },
    ]);
    const rows = out?.results?.[0]?.response?.result?.rows ?? [];
    for (const r of rows) if (r[0]?.value) known.add(String(r[0].value));
  }

  const pending = rawEvents.filter(
    (e) => e.id != null && !known.has(e.id)
  );
  console.log(
    `[4] already stored: ${rawEvents.length - pending.length}, ` +
      `pending (unparsed): ${pending.length} (${elapsed()}ms)`
  );
  return pending;
}

// ---------------------------------------------------------------------------
// Step 5 — normalize event shape
// ---------------------------------------------------------------------------
function mapEvent(e: RawEvent): MappedEvent {
  return {
    id: e.id ?? "",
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
// Step 6+7 — translate (cached) and upsert, strictly sequential
// ---------------------------------------------------------------------------
async function translateAndStoreOneByOne(
  env: Env,
  cache: TranslationCache,
  translateToId: (text: string, cache: TranslationCache) => Promise<string>,
  pendingRaw: RawEvent[]
): Promise<{ saved: number; skipped: number; deferred: number; cacheHits: number }> {
  let saved = 0;
  let skipped = 0;
  let cacheHits = 0;
  let i = 0;

  for (; i < pendingRaw.length; i++) {
    if (timeLeft() < HEADROOM_MS) {
      console.warn(
        `[6/7] time budget out at ${i}/${pendingRaw.length}; deferring rest`
      );
      break;
    }

    const ev = mapEvent(pendingRaw[i]);

    if (!ev.title) {
      console.warn(`[6/7] skip ${ev.id}: empty source title`);
      skipped++;
      continue;
    }

    let wasCached = false;
    try {
      const probe = await cache.get(String(ev.title).trim());
      wasCached = probe !== null;
    } catch {
      /* ignore — translateToId will re-attempt its own cache read */
    }

    let translated: string;
    try {
      translated = await translateToId(ev.title, cache);
    } catch (err) {
      console.warn(
        `[6/7] skip ${ev.id}: translate failed (${
          (err as Error).message
        }) | title="${ev.title}"`
      );
      skipped++;
      continue;
    }

    if (!translated || !String(translated).trim()) {
      console.warn(
        `[6/7] skip ${ev.id}: empty translation | title="${ev.title}"`
      );
      skipped++;
      continue;
    }
    if (wasCached) cacheHits++;

    try {
      await tursoPipeline(env, [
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
        `[6/7] upsert failed for ${ev.id}: ${(err as Error).message}`
      );
      skipped++;
    }

    if ((i + 1) % 25 === 0) {
      console.log(
        `[6/7] processed ${i + 1}/${pendingRaw.length} ` +
          `(cacheHits=${cacheHits}, ${elapsed()}ms)`
      );
    }

    if (!wasCached && i + 1 < pendingRaw.length) {
      await sleep(jitter(80, 260));
    }
  }

  console.log(
    `[6/7] saved ${saved}, skipped ${skipped}, ` +
      `deferred ${pendingRaw.length - i} (cacheHits=${cacheHits}, ${elapsed()}ms)`
  );
  return { saved, skipped, deferred: pendingRaw.length - i, cacheHits };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
async function run(env: Env): Promise<void> {
  await ensureTable(env);

  const html = await fetchMainHtml();
  const raw = extractInitialEvents(html);
  const dedupedIds = dedupeById(raw);
  const pendingRaw = await filterAlreadyStored(env, dedupedIds);

  if (pendingRaw.length === 0) {
    console.log(`[done] nothing new (${elapsed()}ms)`);
    return;
  }

  const cache = makeTranslationCache(env);
  const translateToId = makeTranslateToId(env);

  const { saved, skipped, deferred, cacheHits } =
    await translateAndStoreOneByOne(env, cache, translateToId, pendingRaw);

  console.log(
    `[done] total=${dedupedIds.length} pending=${pendingRaw.length} ` +
      `saved=${saved} skipped=${skipped} deferred=${deferred} ` +
      `cacheHits=${cacheHits} in ${elapsed()}ms`
  );

  if (saved === 0 && skipped > 0) {
    console.warn(
      `[warn] nothing saved but ${skipped} events were skipped this run — ` +
        `translator or DB may be unhealthy`
    );
  }
}

// ---------------------------------------------------------------------------
// Public entry — called by src/index.ts (cron and /trigger)
// ---------------------------------------------------------------------------
export async function runIraWar(env: Env): Promise<void> {
  START = Date.now();

  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }
  // Firecrawl isn't used here — only Turso + translation key (checked
  // inside makeTranslateToId).
  try {
    await run(env);
  } catch (err) {
    console.error("Pipeline failed:", err);
    throw err;
  }
}
