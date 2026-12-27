// src/jobs/rus-war.ts
// LiveUAMap scraper — Browserless /unblock per page + ZenRows fallback.
// NOTE: puppeteer-core is not used — Workers cannot run Puppeteer.
// Session reuse from the original Puppeteer path is replaced by per-sublink
// /unblock requests. See conversation notes for Option B (Cloudflare
// Browser Rendering) if you need session reuse back.

import { DOMParser } from "linkedom";
import type { Env } from "../env.d";
import { makeTranslateToId } from "./utils/translate";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const TARGET_URL = "https://liveuamap.com";
const PROXY_NETWORK = "residential";
const PROXY_COUNTRY = "de";

const RUN_BUDGET_MS = 55_000;
const HEADROOM_MS = 10_000;
const UNBLOCK_TIMEOUT_MS = 45_000;
const UNBLOCK_TTL_MS = 65_000;
const ZENROWS_REQUEST_TIMEOUT = 20_000;
const ZENROWS_SESSION_ID_MAX = 99_999;

let START = Date.now();
const elapsed = () => Date.now() - START;
const timeLeft = () => RUN_BUDGET_MS - elapsed();

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type TypedValue =
  | { type: "null"; value: null }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string };

interface TranslationCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

interface Feature {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: {
    references: string[];
    title: string | null;
    status: string | null;
    location: string | null;
    thumbnail: string | null;
    date: string | null;
  };
}

interface BrowserlessToken {
  label: string;
  value: string;
}

interface ProviderResult {
  provider: "browserless" | "zenrows";
  sublinks: string[];
  token: string | null; // browserless: winning token; zenrows: null
  sessionId: string | null;
}

// ---------------------------------------------------------------------------
// Turso helpers
// ---------------------------------------------------------------------------
function typedArg(value: unknown): TypedValue {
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

async function tursoPipeline(
  env: Env,
  stmts: Array<{ sql: string; args?: unknown[] }>
): Promise<{
  results?: Array<{
    type: string;
    response?: { result?: { rows?: Array<Array<{ value?: unknown }>> } };
    error?: { message?: string };
  }>;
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
  const data = (await res.json()) as {
    results?: Array<{ type: string; error?: { message?: string } }>;
  };
  const bad = data.results?.find((r) => r.type === "error");
  if (bad) throw new Error("Turso SQL: " + (bad.error?.message ?? "unknown"));
  return data;
}

async function ensureTable(env: Env): Promise<void> {
  await tursoPipeline(env, [
    {
      sql: `CREATE TABLE IF NOT EXISTS warfare_events (
              id TEXT PRIMARY KEY,
              title TEXT,
              status TEXT,
              location TEXT,
              date TEXT,
              longitude REAL,
              latitude REAL,
              athumbnail TEXT,
              reference TEXT
            )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS run_lock (
              id INTEGER PRIMARY KEY CHECK (id = 1),
              locked_until INTEGER
            )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS translation_cache (
              en TEXT PRIMARY KEY,
              id TEXT NOT NULL,
              updated INTEGER NOT NULL
            )`,
    },
  ]);
}

async function acquireRunLock(env: Env): Promise<boolean> {
  const now = Date.now();
  const out = await tursoPipeline(env, [
    { sql: `SELECT locked_until FROM run_lock WHERE id = 1` },
  ]);
  const rows = out?.results?.[0]?.response?.result?.rows || [];
  const lockedUntil = rows[0]?.[0]?.value ? Number(rows[0][0].value) : 0;

  if (lockedUntil > now) {
    console.warn(
      `Run lock still held until ${new Date(
        lockedUntil
      ).toISOString()}; skipping this tick.`
    );
    return false;
  }

  const newLockedUntil = now + RUN_BUDGET_MS + 10_000;
  await tursoPipeline(env, [
    {
      sql: `INSERT INTO run_lock (id, locked_until) VALUES (1, ?)
            ON CONFLICT(id) DO UPDATE SET locked_until = excluded.locked_until`,
      args: [newLockedUntil],
    },
  ]);
  return true;
}

async function pendingSublinks(
  env: Env,
  sublinks: string[]
): Promise<string[]> {
  if (sublinks.length === 0) return [];
  const placeholders = sublinks.map(() => "?").join(",");
  const out = await tursoPipeline(env, [
    {
      sql: `SELECT id FROM warfare_events WHERE id IN (${placeholders})`,
      args: sublinks,
    },
  ]);
  const rows = out?.results?.[0]?.response?.result?.rows || [];
  const known = new Set(rows.map((r) => String(r[0]?.value ?? "")));
  return sublinks.filter((l) => !known.has(l));
}

// Translation cache factory — env-scoped.
function makeTranslationCache(env: Env): TranslationCache {
  return {
    async get(key: string): Promise<string | null> {
      const out = await tursoPipeline(env, [
        { sql: `SELECT id FROM translation_cache WHERE en = ?`, args: [key] },
      ]);
      const row = out?.results?.[0]?.response?.result?.rows?.[0];
      return row?.[0]?.value != null ? String(row[0].value) : null;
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
// Date extraction
// ---------------------------------------------------------------------------
const MONTHS: Record<string, string> = {
  january: "01", february: "02", march: "03", april: "04",
  may: "05", june: "06", july: "07", august: "08",
  september: "09", october: "10", november: "11", december: "12",
};

function extractLiveUAMapDate(url: string): string | null {
  const match = url.match(/\/(\d{4})\/(\d{1,2})-([a-z]+)-\d+-/i);
  if (!match) return null;
  const [, year, day, monthName] = match;
  const mm = MONTHS[monthName.toLowerCase()];
  return mm ? `${year}-${mm}-${String(day).padStart(2, "0")}` : null;
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------
const dom = new DOMParser();

function parseFeatureHtml(sublink: string, subHtml: string): Feature {
  const subdoc = dom.parseFromString(subHtml, "text/html");

  let lat = 48.8829;
  let lng = 31.181;
  let usedDefaultCoords = true;

  const eventScriptMatch = subHtml.match(
    /document\.addEventListener\(['"]DOMContentLoaded['"][\s\S]*?\);/
  );
  if (eventScriptMatch) {
    const latMatch = eventScriptMatch[0].match(/lat\s*=\s*([0-9.-]+)/);
    const lngMatch = eventScriptMatch[0].match(/lng\s*=\s*([0-9.-]+)/);
    if (latMatch) {
      lat = parseFloat(latMatch[1]);
      usedDefaultCoords = false;
    }
    if (lngMatch) {
      lng = parseFloat(lngMatch[1]);
      usedDefaultCoords = false;
    }
  }
  if (usedDefaultCoords) {
    console.warn(`No lat/lng found for ${sublink}; using default coordinates.`);
  }

  const infozone = subdoc.querySelector(".popup-text");
  const status =
    infozone?.querySelector(".bgma")?.getAttribute("data-src") || null;
  const title =
    infozone?.querySelector(".popup-title")?.textContent?.trim() || null;
  const locationText =
    infozone?.querySelector(".tagas strong")?.textContent?.trim() || null;
  const thumbnail =
    infozone?.querySelector(".popup_video + * img")?.getAttribute("src") ||
    null;
  const reference =
    subdoc.querySelector(".source-link")?.getAttribute("href") || null;

  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [lng, lat] },
    properties: {
      references: [sublink, reference].filter((x): x is string => Boolean(x)),
      title,
      status,
      location: locationText,
      thumbnail,
      date: extractLiveUAMapDate(sublink),
    },
  };
}

// ---------------------------------------------------------------------------
// Save feature
// ---------------------------------------------------------------------------
async function saveFeature(
  env: Env,
  translateToId: (text: string, cache: TranslationCache) => Promise<string>,
  cache: TranslationCache,
  feature: Feature
): Promise<void> {
  const { properties, geometry } = feature;
  const [lng, lat] = geometry.coordinates;
  const eventId = properties.references[0] || crypto.randomUUID();

  let translatedTitle = properties.title;
  if (translatedTitle) {
    try {
      translatedTitle = await translateToId(translatedTitle, cache);
    } catch (err) {
      console.error(
        "Translation failed for title:",
        properties.title,
        err instanceof Error ? err.message : err
      );
    }
  }

  await tursoPipeline(env, [
    {
      sql: `INSERT OR REPLACE INTO warfare_events
              (id, title, status, location, date, longitude, latitude,
               athumbnail, reference)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        eventId,
        translatedTitle,
        properties.status,
        properties.location,
        properties.date,
        lng,
        lat,
        null,
        properties.references[1] || properties.references[0] || null,
      ],
    },
  ]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function cleanDataLink(raw: string | null): string | null {
  if (!raw) return null;
  let v = raw.trim();
  v = v.replace(/\\(.)/g, "$1");
  v = v.replace(/^["']+|["']+$/g, "").trim();
  return v || null;
}

function extractSublinksFromHtml(html: string): string[] {
  const doc = dom.parseFromString(html, "text/html");
  const raw = [...doc.querySelectorAll("[data-link]")]
    .map((e) => cleanDataLink(e.getAttribute("data-link")))
    .filter((x): x is string => Boolean(x));
  return [...new Set(raw)];
}

function buildUnblockQueryParams(token: string): string {
  return new URLSearchParams({
    token,
    proxy: PROXY_NETWORK,
    proxyCountry: PROXY_COUNTRY,
    proxySticky: "true",
    timeout: String(UNBLOCK_TIMEOUT_MS),
  }).toString();
}

function isTokenExhausted(status: number, bodyText: string): boolean {
  if (status === 401 || status === 402 || status === 403 || status === 429) {
    return true;
  }
  const t = (bodyText || "").toLowerCase();
  return (
    t.includes("units usage limit") ||
    t.includes("usage limit") ||
    t.includes("out of units") ||
    t.includes("quota") ||
    t.includes("upgrade to a paid") ||
    t.includes("rate limit") ||
    t.includes("rate-limit") ||
    t.includes("exceeded") ||
    t.includes("no remaining")
  );
}

// ---------------------------------------------------------------------------
// ZenRows helpers
// ---------------------------------------------------------------------------
function buildZenRowsUrl(targetUrl: string, sessionId: string | null): string {
  const params = new URLSearchParams({
    apikey: "", // set below
    url: targetUrl,
    js_render: "true",
    premium_proxy: "true",
    proxy_country: PROXY_COUNTRY,
    block_resources: "image,media,font,stylesheet",
  });
  if (sessionId) params.set("session_id", sessionId);
  return params;
}

async function fetchViaZenRows(
  env: Env,
  targetUrl: string,
  sessionId: string | null
): Promise<string> {
  const params = new URLSearchParams({
    apikey: env.ZENROWS_API_KEY,
    url: targetUrl,
    js_render: "true",
    premium_proxy: "true",
    proxy_country: PROXY_COUNTRY,
    block_resources: "image,media,font,stylesheet",
  });
  if (sessionId) params.set("session_id", sessionId);

  const res = await fetch(
    `https://api.zenrows.com/v1/?${params.toString()}`,
    {
      method: "GET",
      signal: AbortSignal.timeout(ZENROWS_REQUEST_TIMEOUT),
    }
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let code: string | null = null;
    try {
      code = (JSON.parse(text)?.code as string) ?? null;
    } catch {
      // not JSON
    }
    const label = code ? `[${code}] ` : "";
    throw new Error(
      `ZenRows ${label}HTTP ${res.status}: ${text.slice(0, 200) || "(no body)"}`
    );
  }

  const comment = res.headers.get("x-comment");
  if (comment) console.warn(`ZenRows X-Comment: ${comment}`);

  return await res.text();
}

// ---------------------------------------------------------------------------
// Browserless /unblock — one call per URL (main page OR a sublink)
// ---------------------------------------------------------------------------
async function browserlessUnblock(
  token: string,
  url: string
): Promise<string> {
  const queryParams = buildUnblockQueryParams(token);
  const body = {
    url,
    content: true,
    browserWSEndpoint: false, // we don't reuse the session on Workers
    cookies: false,
    screenshot: false,
    ttl: UNBLOCK_TTL_MS,
    waitForSelector: {
      selector: "[data-link]",
      timeout: 15000,
    },
  };
  const res = await fetch(
    `https://production-sfo.browserless.io/unblock?${queryParams}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(UNBLOCK_TIMEOUT_MS + 5_000),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(
      `Browserless /unblock HTTP ${res.status}: ${errText.slice(0, 300)}`
    ) as Error & { status?: number; body?: string };
    err.status = res.status;
    err.body = errText;
    throw err;
  }

  const payload = (await res.json()) as {
    content?: string;
    browserWSEndpoint?: string;
  };
  const html = payload.content ?? "";
  if (!html) {
    throw new Error("Browserless /unblock returned no content");
  }
  return html;
}

// ---------------------------------------------------------------------------
// Phase A — try each Browserless token, fall back to ZenRows
// ---------------------------------------------------------------------------
async function initSessionAndExtractLinks(
  env: Env
): Promise<ProviderResult | null> {
  const tokens: BrowserlessToken[] = [
    { label: "BROWSERLESS_TOKEN", value: env.BROWSERLESS_TOKEN },
    { label: "BROWSERLESS_TOKENB", value: env.BROWSERLESS_TOKENB },
  ].filter((t): t is BrowserlessToken => Boolean(t.value));

  if (tokens.length === 0 && !env.ZENROWS_API_KEY) {
    console.error(
      "No scraping providers configured (need at least one of " +
        "BROWSERLESS_TOKEN / BROWSERLESS_TOKENB / ZENROWS_API_KEY)."
    );
    return null;
  }

  let lastError: Error | null = null;

  for (const { label, value: token } of tokens) {
    console.log(`Requesting main page via Browserless /unblock using ${label}…`);
    try {
      const html = await browserlessUnblock(token, TARGET_URL);
      const sublinks = extractSublinksFromHtml(html);
      console.log(
        `Extracted ${sublinks.length} sublinks from main page via ${label} ` +
          `(${elapsed()}ms elapsed).`
      );
      return {
        provider: "browserless",
        sublinks,
        token,
        sessionId: null,
      };
    } catch (err) {
      const e = err as Error & { status?: number; body?: string };
      const exhausted =
        e.status != null ? isTokenExhausted(e.status, e.body ?? "") : false;
      console.warn(
        `${label} failed${exhausted ? " (exhausted)" : ""}: ${e.message}`
      );
      lastError = e;
      // Continue to next token regardless — a broken token shouldn't block.
    }
  }

  // ---- ZenRows fallback ----
  if (!env.ZENROWS_API_KEY) {
    console.error(
      "Browserless unavailable and ZENROWS_API_KEY is not set; giving up."
    );
    return null;
  }

  const sessionId = String((START % ZENROWS_SESSION_ID_MAX) + 1);
  console.log(`Falling back to ZenRows for main page (session=${sessionId})…`);
  try {
    const html = await fetchViaZenRows(env, TARGET_URL, sessionId);
    const sublinks = extractSublinksFromHtml(html);
    console.log(
      `Extracted ${sublinks.length} sublinks from main page via ZenRows ` +
        `(${elapsed()}ms elapsed).`
    );
    return {
      provider: "zenrows",
      sublinks,
      token: null,
      sessionId,
    };
  } catch (err) {
    console.error(
      `ZenRows main-page fetch failed: ${
        err instanceof Error ? err.message : err
      }`
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Phase C — Browserless path: one /unblock per pending sublink
//
// Session reuse is NOT possible on Workers (no Puppeteer). Each sublink pays
// its own /unblock (browser startup). Compared to the original Puppeteer path,
// expect ~2-4× Browserless credits per run. The upside: this is the only
// shape that works on Workers today without adding Cloudflare Browser
// Rendering as a second platform.
// ---------------------------------------------------------------------------
async function scrapeSublinksWithBrowserless(
  env: Env,
  pending: string[],
  token: string,
  translateToId: (text: string, cache: TranslationCache) => Promise<string>,
  cache: TranslationCache
): Promise<{ saved: number; skipped: number; failed: number; processed: number }> {
  if (pending.length === 0) {
    return { saved: 0, skipped: 0, failed: 0, processed: 0 };
  }

  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  const BAIL_THRESHOLD = 3;
  let i = 0;

  for (; i < pending.length; i++) {
    if (timeLeft() < HEADROOM_MS) break;

    if (consecutiveFailures >= BAIL_THRESHOLD) {
      console.warn(
        `${consecutiveFailures} consecutive Browserless failures — likely ` +
          `token exhaustion or site-wide block. Bailing on remaining ` +
          `${pending.length - i} sublinks this run; they'll be picked up ` +
          `next tick.`
      );
      break;
    }

    const sublink = pending[i];
    try {
      const subHtml = await browserlessUnblock(token, sublink);
      const feature = parseFeatureHtml(sublink, subHtml);
      await saveFeature(env, translateToId, cache, feature);
      saved++;
      consecutiveFailures = 0;
      console.log(
        `Saved [${saved}] ${feature.properties.title ?? sublink} (via Browserless)`
      );
    } catch (err) {
      consecutiveFailures++;
      const e = err as Error & { status?: number; body?: string };
      if (e.status != null && isTokenExhausted(e.status, e.body ?? "")) {
        console.error(
          `Browserless token exhausted mid-run at sublink ${i + 1}; bailing.`
        );
        break;
      }
      if (/timeout|Timeout|abort/i.test(e.message)) {
        skipped++;
        console.warn(`Skipped (timeout) ${sublink}: ${e.message}`);
      } else {
        failed++;
        console.error(`Parse/save failed: ${sublink} — ${e.message}`);
      }
    }
  }

  return { saved, skipped, failed, processed: i };
}

// ---------------------------------------------------------------------------
// Phase C — ZenRows path (unchanged behavior; env-scoped)
// ---------------------------------------------------------------------------
async function scrapeSublinksWithZenRows(
  env: Env,
  pending: string[],
  sessionId: string,
  translateToId: (text: string, cache: TranslationCache) => Promise<string>,
  cache: TranslationCache
): Promise<{ saved: number; skipped: number; failed: number; processed: number }> {
  if (pending.length === 0) {
    return { saved: 0, skipped: 0, failed: 0, processed: 0 };
  }

  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let consecutiveFailures = 0;
  let lastAuthCode: string | null = null;
  const BAIL_THRESHOLD = 3;
  let i = 0;

  for (; i < pending.length; i++) {
    if (timeLeft() < HEADROOM_MS) break;

    if (consecutiveFailures >= BAIL_THRESHOLD) {
      const authSuffix = lastAuthCode ? ` (last code: ${lastAuthCode})` : "";
      console.warn(
        `${consecutiveFailures} consecutive ZenRows failures${authSuffix} — ` +
          `bailing on remaining ${pending.length - i} sublinks this run.` +
          (lastAuthCode
            ? ` Run ./scripts/zenrows-status.js to check plan state.`
            : "")
      );
      break;
    }

    const sublink = pending[i];
    try {
      const subHtml = await fetchViaZenRows(env, sublink, sessionId);
      const feature = parseFeatureHtml(sublink, subHtml);
      await saveFeature(env, translateToId, cache, feature);
      saved++;
      consecutiveFailures = 0;
      lastAuthCode = null;
      console.log(
        `Saved [${saved}] ${feature.properties.title ?? sublink} (via ZenRows)`
      );
    } catch (err) {
      consecutiveFailures++;
      const e = err as Error;
      const codeMatch = e.message.match(/\[((?:AUTH|REQS)\d+)\]/);
      if (codeMatch) lastAuthCode = codeMatch[1];

      if (/timeout|Timeout|abort/i.test(e.message)) {
        skipped++;
        console.warn(`Skipped (timeout) ${sublink}: ${e.message}`);
      } else {
        failed++;
        console.error(`Parse/save failed: ${sublink} — ${e.message}`);
      }
    }
  }

  return { saved, skipped, failed, processed: i };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
async function run(env: Env): Promise<void> {
  await ensureTable(env);

  const gotLock = await acquireRunLock(env);
  if (!gotLock) return;

  const pool = await initSessionAndExtractLinks(env);
  if (!pool || pool.sublinks.length === 0) {
    console.warn("No sublinks extracted from Phase A; nothing to do.");
    return;
  }

  const pending = await pendingSublinks(env, pool.sublinks);
  console.log(
    `Main page (${pool.provider}): ${pool.sublinks.length} sublinks, ` +
      `${pool.sublinks.length - pending.length} already stored, ` +
      `${pending.length} pending (${elapsed()}ms elapsed)`
  );

  const cache = makeTranslationCache(env);
  const translateToId = makeTranslateToId(env);

  const { saved, skipped, failed, processed } =
    pool.provider === "zenrows" && pool.sessionId
      ? await scrapeSublinksWithZenRows(
          env,
          pending,
          pool.sessionId,
          translateToId,
          cache
        )
      : pool.provider === "browserless" && pool.token
        ? await scrapeSublinksWithBrowserless(
            env,
            pending,
            pool.token,
            translateToId,
            cache
          )
        : { saved: 0, skipped: 0, failed: 0, processed: 0 };

  const deferred = pending.length - processed;

  console.log(
    `Done in ${elapsed()}ms [${pool.provider}]: ${saved} saved, ` +
      `${skipped} skipped (timeout), ${failed} parse/save failed, ` +
      `${deferred} deferred to next run.`
  );
}

// ---------------------------------------------------------------------------
// Public entry — called by src/index.ts (cron and /trigger)
// ---------------------------------------------------------------------------
export async function runRusWar(env: Env): Promise<void> {
  START = Date.now();

  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }
  const hasBrowserless = Boolean(env.BROWSERLESS_TOKEN || env.BROWSERLESS_TOKENB);
  const hasZenRows = Boolean(env.ZENROWS_API_KEY);
  if (!hasBrowserless && !hasZenRows) {
    throw new Error(
      "Need at least one scraping provider: BROWSERLESS_TOKEN, " +
        "BROWSERLESS_TOKENB, or ZENROWS_API_KEY"
    );
  }

  try {
    await run(env);
  } catch (error) {
    console.error("Pipeline failed:", error);
    throw error;
  }
}
