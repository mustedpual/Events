import { DOMParser } from "linkedom";
import puppeteer from "puppeteer-core";
import { translateToId } from "./utils/translate.js";

// ---------------------------------------------------------------------------
// Configuration & Credentials
// ---------------------------------------------------------------------------
const TURSO_URL = Deno.env.get("TURSO_URL");
const TURSO_AUTH_TOKEN = Deno.env.get("TURSO_AUTH_TOKEN");
const BROWSERLESS_TOKEN = Deno.env.get("BROWSERLESS_TOKEN");
const BROWSERLESS_TOKENB = Deno.env.get("BROWSERLESS_TOKENB"); // backup
const ZENROWS_API_KEY = Deno.env.get("ZENROWS_API_KEY"); // third-tier backup

// Primary first, then backup. Filter out any that aren't configured so a
// missing backup token just degrades to single-token behavior.
const BROWSERLESS_TOKENS = [
  { label: "BROWSERLESS_TOKEN", value: BROWSERLESS_TOKEN },
  { label: "BROWSERLESS_TOKENB", value: BROWSERLESS_TOKENB },
].filter((t) => Boolean(t.value));

// ---------------------------------------------------------------------------
// Architecture (v3 — Browserless → ZenRows fallback)
//
//   PHASE A — Try Browserless /unblock on liveuamap.com using each configured
//     token in order. If every token is exhausted/misconfigured OR returns an
//     unusable response (no HTML / no browserWSEndpoint), fall back to ZenRows
//     for the main page. Either provider yields the same {sublinks, provider}.
//
//   PHASE B — Turso lookup: which sublinks are not yet stored. (unchanged)
//
//   PHASE C — Two paths, chosen by pool.provider:
//     • "browserless": connect Puppeteer to the live browserWSEndpoint from
//       Phase A and reuse the cleared page. Sublinks are tried as in-page
//       fetch() first, real page.goto() only as a fallback. (unchanged)
//     • "zenrows": no live session exists, so each sublink is fetched via a
//       fresh ZenRows API call. This is more expensive per sublink than
//       Browserless's session reuse — ZenRows is billed per request — so
//       expect N+1 billed requests per run (1 main page + N sublinks). It's
//       a fallback, not a peer: the cost model is intentionally worse,
//       trading units for the ability to still make progress when both
//       Browserless tokens are dead.
//
//   NOTES ON THE ZENROWS PATH:
//     • We pass js_render=true + premium_proxy=true + proxy_country=de, which
//       is ZenRows's documented anti-bot combo for Cloudflare-fronted sites.
//     • session_id is passed so sublink requests share the same sticky proxy
//       IP and cookie jar as the main-page request — the closest analogue
//       ZenRows has to Browserless's session reuse. IMPORTANT: ZenRows
//       requires session_id to be a NUMBER IN [1, 99999] (REQS004 otherwise)
//       — see the generator in initSessionAndExtractLinks. If your ZenRows
//       plan doesn't include sessions, remove the session_id param;
//       correctness doesn't depend on it, only the odds of staying
//       CF-cleared do.
//     • block_resources trims image/media/font/stylesheet bytes the same way
//       the Browserless path blocks them via request interception.
//     • There is no browserWSEndpoint equivalent, so no "reuse the cleared
//       page" optimization — every sublink is a cold ZenRows request.
//     • ZenRows failures carry an AUTH00x / REQS00x code (e.g. AUTH004 =
//       credits exhausted, AUTH006 = concurrency limit, REQS004 = bad
//       request param) which we surface into the error message so logs are
//       greppable. Run ./scripts/zenrows-status.js when you see an AUTH00x
//       code to check your plan state.
// ---------------------------------------------------------------------------

const TARGET_URL = "https://liveuamap.com";
const PROXY_NETWORK = "residential"; // datacenter IPs get pre-flagged
const PROXY_COUNTRY = "de";

const RUN_BUDGET_MS = 55_000; // total cron budget
const HEADROOM_MS = 10_000; // stop scraping when this remains
const UNBLOCK_TIMEOUT_MS = 45_000;
const UNBLOCK_TTL_MS = 65_000; // Val Town free tier hard-kills the val at 60s;
// the Browserless session should die shortly after too, not squat on one of
// your 2 concurrency slots.
const PUPPETEER_NAV_TIMEOUT = 15_000; // fallback goto() navigation timeout
const PUPPETEER_WAIT_TIMEOUT = 10_000; // fallback waitForSelector timeout
const PUPPETEER_FETCH_TIMEOUT = 8_000; // in-page fetch timeout (the cheap path)
const ZENROWS_REQUEST_TIMEOUT = 20_000; // per-sublink ZenRows request timeout

// ZenRows session_id must be in [1, 99999] per their docs. Kept as a named
// constant so the generator reads clearly.
const ZENROWS_SESSION_ID_MAX = 99_999;

let START = Date.now();
const elapsed = () => Date.now() - START;
const timeLeft = () => RUN_BUDGET_MS - elapsed();

// ---------------------------------------------------------------------------
// Turso helpers
// ---------------------------------------------------------------------------
function typedArg(value) {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    // Turso's pipeline API rejects integers sent as JSON numbers — it wants
    // them as strings (to preserve 64-bit precision). Floats are fine as-is.
    return Number.isInteger(value)
      ? { type: "integer", value: String(value) }
      : { type: "float", value };
  }
  return { type: "text", value: String(value) };
}

async function tursoPipeline(stmts) {
  const base = TURSO_URL.replace(/\/+$/, "");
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

async function ensureTable() {
  await tursoPipeline([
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
  ]);
}

async function acquireRunLock() {
  const now = Date.now();
  const out = await tursoPipeline([
    { sql: `SELECT locked_until FROM run_lock WHERE id = 1` },
  ]);
  const rows = out?.results?.[0]?.response?.result?.rows || [];
  const lockedUntil = rows[0]?.[0]?.value ? Number(rows[0][0].value) : 0;

  if (lockedUntil > now) {
    console.warn(
      `Run lock still held until ${
        new Date(lockedUntil).toISOString()
      }; skipping this tick.`,
    );
    return false;
  }

  const newLockedUntil = now + RUN_BUDGET_MS + 10_000;
  await tursoPipeline([
    {
      sql: `INSERT INTO run_lock (id, locked_until) VALUES (1, ?) ` +
        `ON CONFLICT(id) DO UPDATE SET locked_until = excluded.locked_until`,
      args: [newLockedUntil],
    },
  ]);
  return true;
}

async function pendingSublinks(sublinks) {
  if (sublinks.length === 0) return [];
  const placeholders = sublinks.map(() => "?").join(",");
  const out = await tursoPipeline([
    {
      sql: `SELECT id FROM warfare_events WHERE id IN (${placeholders})`,
      args: sublinks,
    },
  ]);
  const rows = out?.results?.[0]?.response?.result?.rows || [];
  const known = new Set(rows.map((r) => r[0]?.value));
  return sublinks.filter((l) => !known.has(l));
}

// ---------------------------------------------------------------------------
// Date extraction
// ---------------------------------------------------------------------------
const MONTHS = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function extractLiveUAMapDate(url) {
  const match = url.match(/\/(\d{4})\/(\d{1,2})-([a-z]+)-\d+-/i);
  if (!match) return null;
  const [, year, day, monthName] = match;
  const mm = MONTHS[monthName.toLowerCase()];
  return mm ? `${year}-${mm}-${String(day).padStart(2, "0")}` : null;
}

// ---------------------------------------------------------------------------
// Parse ONE sublink's HTML -> GeoJSON Feature
// ---------------------------------------------------------------------------
const dom = new DOMParser();

function parseFeatureHtml(sublink, subHtml) {
  const subdoc = dom.parseFromString(subHtml, "text/html");

  let lat = 48.8829;
  let lng = 31.181;
  let usedDefaultCoords = true;

  const eventScriptMatch = subHtml.match(
    /document\.addEventListener\(['"]DOMContentLoaded['"][\s\S]*?\);/,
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
  const status = infozone?.querySelector(".bgma")?.getAttribute("data-src") ||
    null;
  const title = infozone?.querySelector(".popup-title")?.textContent?.trim() ||
    null;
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
      references: [sublink, reference].filter(Boolean),
      title,
      status,
      location: locationText,
      thumbnail,
      date: extractLiveUAMapDate(sublink),
    },
  };
}

// ---------------------------------------------------------------------------
// Translate + upsert ONE feature into Turso
// ---------------------------------------------------------------------------
async function saveFeature(feature) {
  const { properties, geometry } = feature;
  const [lng, lat] = geometry.coordinates;
  const eventId = properties.references[0] || crypto.randomUUID();

  let translatedTitle = properties.title;
  if (translatedTitle) {
    try {
      translatedTitle = await translateToId(properties.title);
    } catch (err) {
      console.error("Translation failed for title:", properties.title, err);
    }
  }

  await tursoPipeline([
    {
      sql: `INSERT OR REPLACE INTO warfare_events
              (id, title, status, location, date, longitude, latitude, athumbnail, reference)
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
function cleanDataLink(raw) {
  if (!raw) return null;
  let v = raw.trim();
  v = v.replace(/\\(.)/g, "$1");
  v = v.replace(/^["']+|["']+$/g, "").trim();
  return v || null;
}

function extractSublinksFromHtml(html) {
  const doc = dom.parseFromString(html, "text/html");
  return [
    ...new Set(
      [...doc.querySelectorAll("[data-link]")]
        .map((e) => cleanDataLink(e.getAttribute("data-link")))
        .filter(Boolean),
    ),
  ];
}

function buildUnblockQueryParams(token) {
  return new URLSearchParams({
    token,
    proxy: PROXY_NETWORK,
    proxyCountry: PROXY_COUNTRY,
    proxySticky: "true",
    timeout: String(UNBLOCK_TIMEOUT_MS),
  }).toString();
}

// Heuristic: which responses mean "this token is out of budget" (worth
// trying the backup) vs "this request is malformed / site is down" (don't
// burn the backup token on it).
//
// 402 = payment required (out of units)
// 429 = rate limited
// 403 = sometimes Browserless uses this for token/permission problems
// Body checks catch the cases where Browserless returns 200/4xx but the
// payload text says quota/limit/units.
function isTokenExhausted(status, bodyText) {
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
// ZenRows helpers (third-tier backup)
//
// ZenRows is a request/response scraper API, not a persistent browser. Each
// call returns the target page's HTML directly in the response body. There is
// no browserWSEndpoint to hand Puppeteer, so the Phase C "reuse the cleared
// session" trick isn't available — every sublink is its own ZenRows request.
//
// Error semantics: ZenRows returns structured JSON on failure, typically
// {"code":"AUTH004","message":"..."} for credits exhausted, AUTH006 for
// concurrency limit, REQS004 for a malformed request parameter (e.g. a
// non-numeric or out-of-range session_id). We hoist that code into the
// thrown Error's message so grepping the warEvent log for "[AUTH004]" finds
// every affected run, and the matching ./scripts/zenrows-status.js invocation
// is obvious.
// ---------------------------------------------------------------------------
function buildZenRowsUrl(targetUrl, sessionId) {
  const params = new URLSearchParams({
    apikey: ZENROWS_API_KEY,
    url: targetUrl,
    // js_render + premium_proxy is ZenRows's documented anti-bot combo for
    // Cloudflare-fronted sites. proxy_country mirrors the Browserless path
    // (DE residential) so the same regional block is used either way.
    js_render: "true",
    premium_proxy: "true",
    proxy_country: PROXY_COUNTRY,
    // Trim bytes the same way the Puppeteer path blocks them via request
    // interception. ZenRows counts this against your bandwidth too.
    block_resources: "image,media,font,stylesheet",
  });
  // Shared session = sticky proxy IP + shared cookie jar across requests,
  // which is the closest ZenRows analogue to Browserless session reuse and
  // materially improves the odds of staying CF-cleared across sublinks.
  // sessionId is guaranteed to be an integer in [1, 99999] by the caller
  // (ZenRows rejects anything else with REQS004).
  if (sessionId) params.set("session_id", sessionId);
  return `https://api.zenrows.com/v1/?${params.toString()}`;
}

async function fetchViaZenRows(targetUrl, sessionId) {
  const res = await fetch(buildZenRowsUrl(targetUrl, sessionId), {
    method: "GET",
    signal: AbortSignal.timeout(ZENROWS_REQUEST_TIMEOUT),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // ZenRows returns JSON like {"code":"AUTH004","message":"..."} on
    // quota/auth failures. Pull the code out so it's greppable, and fall
    // back to raw text if it isn't JSON.
    let code = null;
    try {
      code = JSON.parse(text)?.code ?? null;
    } catch {
      // not JSON — leave code null and use the raw body in the message
    }
    const label = code ? `[${code}] ` : "";
    throw new Error(
      `ZenRows ${label}HTTP ${res.status}: ${
        text.slice(0, 200) || "(no body)"
      }`,
    );
  }

  // ZenRows sometimes flags soft failures via the X-Comment response header
  // (e.g. captcha still present) while returning 200 — surface it so a run
  // that silently produces zero sublinks leaves a trail.
  const comment = res.headers.get("x-comment");
  if (comment) {
    console.warn(`ZenRows X-Comment: ${comment}`);
  }

  return await res.text();
}

// ---------------------------------------------------------------------------
// PHASE A — get the main page + a provider handle.
//
// Tries each Browserless token first. Only if all of them fail/are exhausted
// (or none are configured) does it fall back to ZenRows. The returned shape
// carries a `provider` discriminator so run()/Phase C can pick the right
// scraping strategy.
// ---------------------------------------------------------------------------
async function initSessionAndExtractLinks() {
  if (BROWSERLESS_TOKENS.length === 0 && !ZENROWS_API_KEY) {
    console.error(
      "No scraping providers configured (need at least one of " +
        "BROWSERLESS_TOKEN / BROWSERLESS_TOKENB / ZENROWS_API_KEY).",
    );
    return null;
  }

  // ---- Browserless attempt(s) ----
  const body = {
    url: TARGET_URL,
    content: true,
    browserWSEndpoint: true,
    cookies: false,
    screenshot: false,
    ttl: UNBLOCK_TTL_MS,
    waitForSelector: {
      selector: "[data-link]",
      timeout: 15000,
    },
  };

  let lastError = null;
  let browserlessExhaustedOrFailed = false;

  for (let i = 0; i < BROWSERLESS_TOKENS.length; i++) {
    const { label, value: token } = BROWSERLESS_TOKENS[i];
    const isLastToken = i === BROWSERLESS_TOKENS.length - 1;
    const queryParams = buildUnblockQueryParams(token);
    const unblockURL =
      `https://production-sfo.browserless.io/unblock?${queryParams}`;

    console.log(
      `Requesting main page via Browserless /unblock using ${label}…`,
    );

    let res;
    try {
      res = await fetch(unblockURL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(UNBLOCK_TIMEOUT_MS + 5_000),
      });
    } catch (err) {
      console.error(`/unblock request failed on ${label} (${err.message}).`);
      lastError = err;
      if (isLastToken) browserlessExhaustedOrFailed = true;
      continue;
    }

    if (!res.ok) {
      const errText = await res.text();
      if (!isLastToken && isTokenExhausted(res.status, errText)) {
        console.warn(
          `${label} appears exhausted (HTTP ${res.status}): ` +
            `${errText.slice(0, 200)} — trying next token…`,
        );
        lastError = new Error(`HTTP ${res.status}: ${errText.slice(0, 200)}`);
        continue;
      }
      console.error(`/unblock HTTP ${res.status} on ${label}: ${errText}`);
      // Last token, or a non-exhaustion error — stop trying Browserless and
      // let the ZenRows fallback below have a shot.
      browserlessExhaustedOrFailed = true;
      break;
    }

    // ----- Success path with this token -----
    const payload = await res.json();
    const html = payload.content ?? "";
    const browserWSEndpoint = payload.browserWSEndpoint ?? null;

    console.log(
      `Unblock response (${label}): html length=${html.length} ` +
        `browserWSEndpoint=${browserWSEndpoint ? "yes" : "no"} ` +
        `(${elapsed()}ms elapsed)`,
    );

    if (!html) {
      console.error(`/unblock returned no content on ${label}.`);
      browserlessExhaustedOrFailed = true;
      break;
    }
    if (!browserWSEndpoint) {
      console.error(
        `/unblock returned no browserWSEndpoint on ${label}; ` +
          `cannot continue to Phase C via Browserless.`,
      );
      browserlessExhaustedOrFailed = true;
      break;
    }

    const sublinks = extractSublinksFromHtml(html);

    if (sublinks.length === 0) {
      const doc = dom.parseFromString(html, "text/html");
      const pageTitle = doc.querySelector("title")?.textContent?.trim() || null;
      console.warn(
        `No [data-link] matches. page title="${pageTitle}". ` +
          `If this looks like a Cloudflare or error page, the unblock ` +
          `did not clear the challenge — check the Browserless dashboard.`,
      );
    }

    console.log(
      `Extracted ${sublinks.length} sublinks from the unblocked main page ` +
        `(${elapsed()}ms elapsed) using ${label}.`,
    );

    const unblockHtmlBytes = new TextEncoder().encode(html).length;
    console.log(
      `Phase A returned HTML: ${unblockHtmlBytes} bytes ` +
        `(${(unblockHtmlBytes / 1_000_000).toFixed(2)} MB) — proxy-billed ` +
        `bandwidth for the actual page load/render is likely higher than this, ` +
        `since it excludes assets loaded but not returned.`,
    );

    return {
      provider: "browserless",
      sublinks,
      browserWSEndpoint,
      queryParams,
    };
  }

  if (!browserlessExhaustedOrFailed && BROWSERLESS_TOKENS.length > 0) {
    console.warn(
      `All Browserless tokens exhausted/failed. Last error: ${lastError?.message}`,
    );
  }

  // ---- ZenRows fallback ----
  if (!ZENROWS_API_KEY) {
    console.error(
      "Browserless unavailable and ZENROWS_API_KEY is not set; giving up.",
    );
    return null;
  }

  // ZenRows requires session_id to be a NUMBER IN [1, 99999] (see
  // docs.zenrows.com, "Other Features → Session ID"). A millisecond
  // timestamp is ~13 digits and gets rejected with
  //   REQS004 "value is too big".
  // Fold it modulo the allowed range and shift by 1 so the result lands in
  // [1, 99999]. Two runs would need to start exactly 99999ms apart to
  // collide — impossible for a cron that fires at most once per minute.
  const sessionId = String((START % ZENROWS_SESSION_ID_MAX) + 1);

  console.log(`Falling back to ZenRows for main page (session=${sessionId})…`);
  let html;
  try {
    html = await fetchViaZenRows(TARGET_URL, sessionId);
  } catch (err) {
    // AUTH00x / REQS00x codes end up inside err.message via fetchViaZenRows,
    // so this log line is greppable against the zenrows-status.js companion
    // run.
    console.error(`ZenRows main-page fetch failed: ${err.message}`);
    return null;
  }

  const sublinks = extractSublinksFromHtml(html);

  if (sublinks.length === 0) {
    const doc = dom.parseFromString(html, "text/html");
    const pageTitle = doc.querySelector("title")?.textContent?.trim() || null;
    console.warn(
      `ZenRows: no [data-link] matches. page title="${pageTitle}". ` +
        `If this looks like a Cloudflare or error page, ZenRows did not ` +
        `clear the challenge — check your ZenRows dashboard / plan.`,
    );
  }

  console.log(
    `Extracted ${sublinks.length} sublinks from main page via ZenRows ` +
      `(${elapsed()}ms elapsed).`,
  );

  const zenHtmlBytes = new TextEncoder().encode(html).length;
  console.log(
    `Phase A (ZenRows) returned HTML: ${zenHtmlBytes} bytes ` +
      `(${(zenHtmlBytes / 1_000_000).toFixed(2)} MB). ` +
      `Note: ZenRows bills this request plus every Phase C sublink request.`,
  );

  return { provider: "zenrows", sublinks, sessionId };
}

// ---------------------------------------------------------------------------
// PHASE C (Browserless path) — reuse the cleared session.
// ---------------------------------------------------------------------------
async function scrapeSublinksWithPuppeteer(
  pending,
  browserWSEndpoint,
  queryParams,
) {
  if (pending.length === 0) return { saved: 0, skipped: 0, failed: 0 };

  let browser;
  try {
    const sep = browserWSEndpoint.includes("?") ? "&" : "?";
    browser = await puppeteer.connect({
      browserWSEndpoint: `${browserWSEndpoint}${sep}${queryParams}`,
    });
  } catch (err) {
    console.error(`Puppeteer connect failed: ${err.message}`);
    return { saved: 0, skipped: pending.length, failed: 0 };
  }

  const existingPages = await browser.pages();
  const page = existingPages[0] ?? await browser.newPage();

  const extraPages = existingPages.filter((p) => p !== page);
  if (extraPages.length > 0) {
    console.log(`Closing ${extraPages.length} extra page(s) from the session.`);
    await Promise.all(
      extraPages.map((p) =>
        p.close().catch((err) =>
          console.warn(`Failed to close extra page: ${err.message}`)
        )
      ),
    );
  }

  const BLOCKED_RESOURCE_TYPES = new Set([
    "image",
    "stylesheet",
    "font",
    "media",
    "other",
  ]);
  await page.setRequestInterception(true);
  page.on("request", (req) => {
    if (BLOCKED_RESOURCE_TYPES.has(req.resourceType())) {
      req.abort().catch(() => {});
    } else {
      req.continue().catch(() => {});
    }
  });

  async function fetchInPage(url) {
    return await page.evaluate(
      async (u, timeoutMs) => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(u, {
            credentials: "include",
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await res.text();
        } finally {
          clearTimeout(t);
        }
      },
      url,
      PUPPETEER_FETCH_TIMEOUT,
    );
  }

  const FETCH_RETRY_DELAY_MS = 400;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function fetchWithRetry(url) {
    try {
      return await fetchInPage(url);
    } catch (firstErr) {
      await sleep(FETCH_RETRY_DELAY_MS);
      try {
        return await fetchInPage(url);
      } catch (secondErr) {
        throw secondErr;
      }
    }
  }

  async function navigateFallback(url) {
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: PUPPETEER_NAV_TIMEOUT,
    });
    await page.waitForSelector(".popup-text", {
      timeout: PUPPETEER_WAIT_TIMEOUT,
    });
    return await page.content();
  }

  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let fetchOnlyCount = 0;
  let fallbackCount = 0;
  let fetchBytes = 0;
  let fallbackBytes = 0;
  let consecutiveTotalFailures = 0;
  const BAIL_THRESHOLD = 3;
  let i = 0;

  for (; i < pending.length; i++) {
    if (timeLeft() < HEADROOM_MS) break;

    if (consecutiveTotalFailures >= BAIL_THRESHOLD) {
      console.warn(
        `${consecutiveTotalFailures} consecutive total failures (fetch retry ` +
          `+ goto fallback both failed) — likely session re-challenge rather ` +
          `than per-link issues. Bailing on the remaining ${
            pending.length - i
          } sublinks this run instead of paying for more navigations that ` +
          `probably won't succeed either; they'll be picked up next tick.`,
      );
      break;
    }

    const sublink = pending[i];

    try {
      let subHtml;
      let usedFallback = false;

      try {
        subHtml = await fetchWithRetry(sublink);
        fetchOnlyCount++;
        fetchBytes += new TextEncoder().encode(subHtml).length;
        consecutiveTotalFailures = 0;
      } catch (fetchErr) {
        if (i === 0) {
          console.warn(
            `ASSUMPTION CHECK: in-page fetch failed on first sublink even ` +
              `after retry (${fetchErr.message}); falling back to goto(). ` +
              `This may mean the reused page wasn't already cleared/same-origin.`,
          );
        }
        try {
          subHtml = await navigateFallback(sublink);
          usedFallback = true;
          fallbackCount++;
          fallbackBytes += new TextEncoder().encode(subHtml).length;
          consecutiveTotalFailures = 0;
        } catch (gotoErr) {
          consecutiveTotalFailures++;
          throw gotoErr;
        }
      }

      const feature = parseFeatureHtml(sublink, subHtml);
      await saveFeature(feature);
      saved++;
      console.log(
        `Saved [${saved}] ${feature.properties.title ?? sublink}` +
          (usedFallback ? " (via goto fallback)" : ""),
      );
    } catch (err) {
      if (/timeout|Timeout|abort/i.test(err.message)) {
        skipped++;
        console.warn(`Skipped (timeout) ${sublink}: ${err.message}`);
      } else {
        failed++;
        console.error(`Parse/save failed: ${sublink} — ${err.message}`);
      }
    }
  }

  const phaseCTotalBytes = fetchBytes + fallbackBytes;
  console.log(
    `Fetch-only: ${fetchOnlyCount} calls, ${fetchBytes} bytes ` +
      `(${(fetchBytes / 1_000_000).toFixed(2)} MB). ` +
      `Goto fallback: ${fallbackCount} calls, ${fallbackBytes} bytes ` +
      `(${(fallbackBytes / 1_000_000).toFixed(2)} MB). ` +
      `Phase C total returned: ${phaseCTotalBytes} bytes ` +
      `(${(phaseCTotalBytes / 1_000_000).toFixed(2)} MB).`,
  );

  try {
    await browser.close();
  } catch (err) {
    console.warn(`Puppeteer close failed (non-fatal): ${err.message}`);
  }

  return { saved, skipped, failed, processed: i };
}

// ---------------------------------------------------------------------------
// PHASE C (ZenRows path) — one ZenRows call per sublink. No session to reuse,
// so this is structurally the "cold fetch" case for every link. Cost model:
// N billed requests where N = pending.length. Mirrors the Puppeteer path's
// budget guard, bail threshold, and timeout classification.
//
// AUTH00x / REQS00x codes from fetchViaZenRows end up in err.message, so a
// credits-exhausted or concurrency-limited run will surface in the log as
// e.g.
//   Parse/save failed: https://... — ZenRows [AUTH004] HTTP 402: ...
// and the matching response is to run ./scripts/zenrows-status.js.
// ---------------------------------------------------------------------------
async function scrapeSublinksWithZenRows(pending, sessionId) {
  if (pending.length === 0) {
    return { saved: 0, skipped: 0, failed: 0, processed: 0 };
  }

  let saved = 0;
  let skipped = 0;
  let failed = 0;
  let totalBytes = 0;
  let consecutiveTotalFailures = 0;
  let lastAuthCode = null;
  const BAIL_THRESHOLD = 3;
  let i = 0;

  for (; i < pending.length; i++) {
    if (timeLeft() < HEADROOM_MS) break;

    if (consecutiveTotalFailures >= BAIL_THRESHOLD) {
      const authSuffix = lastAuthCode ? ` (last code: ${lastAuthCode})` : "";
      console.warn(
        `${consecutiveTotalFailures} consecutive ZenRows failures${authSuffix} ` +
          `— likely session re-challenge or ZenRows quota/plan issue rather ` +
          `than per-link problems. Bailing on the remaining ${
            pending.length - i
          } sublinks this run instead of burning more ZenRows units; they'll ` +
          `be picked up next tick.` +
          (lastAuthCode
            ? ` Run ./scripts/zenrows-status.js to check plan state.`
            : ""),
      );
      break;
    }

    const sublink = pending[i];

    try {
      const subHtml = await fetchViaZenRows(sublink, sessionId);
      totalBytes += new TextEncoder().encode(subHtml).length;

      const feature = parseFeatureHtml(sublink, subHtml);
      await saveFeature(feature);
      saved++;
      consecutiveTotalFailures = 0;
      lastAuthCode = null;
      console.log(
        `Saved [${saved}] ${feature.properties.title ?? sublink} (via ZenRows)`,
      );
    } catch (err) {
      consecutiveTotalFailures++;
      // Remember the most recent AUTH00x / REQS00x code so the bail message
      // can point at the right companion script invocation.
      const codeMatch = err.message.match(/\[((?:AUTH|REQS)\d+)\]/);
      if (codeMatch) lastAuthCode = codeMatch[1];

      if (/timeout|Timeout|abort/i.test(err.message)) {
        skipped++;
        console.warn(`Skipped (timeout) ${sublink}: ${err.message}`);
      } else {
        failed++;
        console.error(`Parse/save failed: ${sublink} — ${err.message}`);
      }
    }
  }

  console.log(
    `ZenRows Phase C: ${saved + skipped + failed} sublink request(s), ` +
      `${totalBytes} bytes (${(totalBytes / 1_000_000).toFixed(2)} MB) ` +
      `returned. Each of these is a separately billed ZenRows request; ` +
      `ZenRows is a fallback, not a peer to Browserless session reuse.`,
  );

  return { saved, skipped, failed, processed: i };
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------
async function run() {
  await ensureTable();

  const gotLock = await acquireRunLock();
  if (!gotLock) return;

  const pool = await initSessionAndExtractLinks();
  if (!pool || pool.sublinks.length === 0) {
    console.warn("No sublinks extracted from Phase A; nothing to do.");
    return;
  }

  const pending = await pendingSublinks(pool.sublinks);
  console.log(
    `Main page (${pool.provider}): ${pool.sublinks.length} sublinks, ` +
      `${pool.sublinks.length - pending.length} already stored, ` +
      `${pending.length} pending (${elapsed()}ms elapsed)`,
  );

  const { saved, skipped, failed, processed } = pool.provider === "zenrows"
    ? await scrapeSublinksWithZenRows(pending, pool.sessionId)
    : await scrapeSublinksWithPuppeteer(
      pending,
      pool.browserWSEndpoint,
      pool.queryParams,
    );

  const deferred = pending.length - (processed ?? 0);

  console.log(
    `Done in ${elapsed()}ms [${pool.provider}]: ${saved} saved, ` +
      `${skipped} skipped (timeout), ${failed} parse/save failed, ` +
      `${deferred} deferred to next run.`,
  );
}

// ---------------------------------------------------------------------------
// Cron entrypoint
// ---------------------------------------------------------------------------
export default async function () {
  START = Date.now();
  if (!TURSO_URL || !TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }
  if (BROWSERLESS_TOKENS.length === 0 && !ZENROWS_API_KEY) {
    throw new Error(
      "Need at least one scraping provider: BROWSERLESS_TOKEN, " +
        "BROWSERLESS_TOKENB, or ZENROWS_API_KEY",
    );
  }

  try {
    await run();
  } catch (error) {
    console.error("Pipeline failed:", error);
    throw error;
  }
}
