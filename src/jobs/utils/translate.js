// ---------------------------------------------------------------------------
// scripts/translate.js — Val Town version
// Shared EN -> ID translator.
//
// Primary:   NVIDIA Riva "nvidia/riva-translate-4b-instruct-v2"
//            OpenAI-compatible chat completions endpoint.
// Fallback:  TranslateAPI.ai
// Final:     the original English text.
//
// Requires:
//   NVIDIA_API_KEY     — for Riva (primary)
//   TRANSLATE_API_KEY  — for TranslateAPI.ai (fallback)
// If either is missing, that tier is skipped and the next one is tried.
//
// Behavior notes:
//   * Two independent circuit breakers (half-open). If Riva goes down,
//     every item falls through to TranslateAPI without waiting on Riva's
//     timeout first. If TranslateAPI also goes down, items return English.
//   * Jittered pacing on both providers. A perfectly periodic request
//     stream is the loudest bot signal there is.
//   * Browser-shaped headers on both calls.
//   * Retry-After honoured on 429 from either provider.
//   * 401/403 on either provider trips that provider's breaker hard —
//     bad keys are not transient.
//   * 400/422 on either provider is a per-string failure, not a provider
//     health failure, so it does NOT trip the breaker.
//   * Chunking at 1600 chars, same as before.
//   * Optional cache: pass { get, set } to translateToId() and identical
//     English strings are translated at most once, ever.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------
const NVIDIA_API_KEY = Deno.env.get("NVIDIA_API_KEY");
const TRANSLATE_API_KEY = Deno.env.get("TRANSLATE_API_KEY");

// ---------------------------------------------------------------------------
// Riva (primary)
// ---------------------------------------------------------------------------
const RIVA_API_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const RIVA_MODEL = "nvidia/riva-translate-4b-instruct-v2";
const RIVA_SYSTEM_PROMPT = "You are a translation engine.";
const RIVA_USER_TEMPLATE =
  "Translate the following from English to Indonesian:\n";
const RIVA_MAX_TOKENS = 2048;

// ---------------------------------------------------------------------------
// TranslateAPI.ai (fallback)
// Docs: POST /api/v1/translate/  (trailing slash required)
// Body: { text, target_language, source_language? }
// Response: { translated_text, source_language, target_language, ... }
// ---------------------------------------------------------------------------
const TRANSLATE_API_URL = "https://api.translateapi.ai/api/v1/translate/";
const TRANSLATE_SOURCE_LANG = "en";
const TRANSLATE_TARGET_LANG = "id";

// ---------------------------------------------------------------------------
// Timeouts
//
// Worst case for one item = RIVA + TRANSLATE_API.
// Callers MUST give translateToId at least TRANSLATE_WORST_CASE_MS + headroom.
// ---------------------------------------------------------------------------
const RIVA_TIMEOUT_MS = 3000;
const TRANSLATE_API_TIMEOUT_MS = 4000;
export const TRANSLATE_WORST_CASE_MS = RIVA_TIMEOUT_MS +
  TRANSLATE_API_TIMEOUT_MS;

// ---------------------------------------------------------------------------
// Breaker settings
// ---------------------------------------------------------------------------
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 2 * 60 * 1000;

// ---------------------------------------------------------------------------
// Shared browser-like headers
// ---------------------------------------------------------------------------
const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

// ---------------------------------------------------------------------------
// Breaker state — Riva
// ---------------------------------------------------------------------------
let rivaConsecutiveFailures = 0;
let rivaBreakerOpenUntil = 0;
let rivaProbeInFlight = false;

// ---------------------------------------------------------------------------
// Breaker state — TranslateAPI
// ---------------------------------------------------------------------------
let tapConsecutiveFailures = 0;
let tapBreakerOpenUntil = 0;
let tapProbeInFlight = false;

// ---------------------------------------------------------------------------
// Pacing state
// ---------------------------------------------------------------------------
let lastRiva = 0;
let lastTap = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min + 1));

const CHUNK_MAX = 1600;
function splitChunks(text) {
  const chunks = [];
  let rest = text.trim();
  while (rest.length > CHUNK_MAX) {
    let cut = rest.lastIndexOf(". ", CHUNK_MAX);
    if (cut < CHUNK_MAX * 0.5) cut = rest.lastIndexOf(" ", CHUNK_MAX);
    if (cut < CHUNK_MAX * 0.5) cut = CHUNK_MAX;
    chunks.push(rest.slice(0, cut + (rest[cut] === " " ? 0 : 1)));
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`fetch timed out after ${timeoutMs}ms: ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Circuit breakers (half-open)
//
// State machine:
//   closed      -> normal operation
//   open        -> all requests short-circuit to the next tier
//   half-open   -> cooldown expired; exactly ONE probe may run
// ---------------------------------------------------------------------------

// --- Riva breaker ---
function rivaBreakerIsOpen() {
  if (Date.now() < rivaBreakerOpenUntil) return true;
  if (rivaProbeInFlight) return true;
  if (rivaBreakerOpenUntil !== 0) {
    rivaProbeInFlight = true;
    return false;
  }
  return false;
}
function rivaRecordSuccess() {
  rivaConsecutiveFailures = 0;
  rivaBreakerOpenUntil = 0;
  rivaProbeInFlight = false;
}
function rivaRecordFailure() {
  rivaProbeInFlight = false;
  rivaConsecutiveFailures += 1;
  if (
    rivaConsecutiveFailures >= BREAKER_THRESHOLD &&
    Date.now() >= rivaBreakerOpenUntil
  ) {
    rivaBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.error(
      `Riva circuit breaker OPEN after ${rivaConsecutiveFailures} consecutive failures; ` +
        `skipping Riva for ${BREAKER_COOLDOWN_MS / 1000}s`,
    );
  }
}

// --- TranslateAPI breaker ---
function tapBreakerIsOpen() {
  if (Date.now() < tapBreakerOpenUntil) return true;
  if (tapProbeInFlight) return true;
  if (tapBreakerOpenUntil !== 0) {
    tapProbeInFlight = true;
    return false;
  }
  return false;
}
function tapRecordSuccess() {
  tapConsecutiveFailures = 0;
  tapBreakerOpenUntil = 0;
  tapProbeInFlight = false;
}
function tapRecordFailure() {
  tapProbeInFlight = false;
  tapConsecutiveFailures += 1;
  if (
    tapConsecutiveFailures >= BREAKER_THRESHOLD &&
    Date.now() >= tapBreakerOpenUntil
  ) {
    tapBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.error(
      `TranslateAPI circuit breaker OPEN after ${tapConsecutiveFailures} consecutive failures; ` +
        `skipping TranslateAPI for ${
          BREAKER_COOLDOWN_MS / 1000
        }s (returning English)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Riva — single request
//
// OpenAI-compatible chat completions. The model is instruct-tuned for
// translation, so the user message carries the direction and the text.
// ---------------------------------------------------------------------------
async function rivaOnce(text) {
  const key = NVIDIA_API_KEY;
  if (!key) throw new Error("NVIDIA_API_KEY not set");

  // Jittered pacing so we don't fire a perfectly periodic stream.
  const gap = jitter(120, 300);
  const since = Date.now() - lastRiva;
  if (since < gap) await sleep(gap - since);
  lastRiva = Date.now();

  const res = await fetchWithTimeout(
    RIVA_API_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...BROWSER_HEADERS,
      },
      body: JSON.stringify({
        model: RIVA_MODEL,
        messages: [
          { role: "system", content: RIVA_SYSTEM_PROMPT },
          {
            role: "user",
            content: RIVA_USER_TEMPLATE + text,
          },
        ],
        max_tokens: RIVA_MAX_TOKENS,
        temperature: 0,
      }),
    },
    RIVA_TIMEOUT_MS,
  );

  if (res.status === 429) {
    const ra = Number(res.headers.get("Retry-After") ?? "0");
    const waitMs = ra > 0 ? ra * 1000 : jitter(2000, 5000);
    console.warn(`[riva] HTTP 429; backing off ${waitMs}ms`);
    await sleep(waitMs);
    throw new Error("Riva HTTP 429");
  }

  if (res.status === 401 || res.status === 403) {
    console.error(
      `[riva] HTTP ${res.status} — check NVIDIA_API_KEY in Val Town Env Variables`,
    );
    rivaBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    throw new Error(`Riva HTTP ${res.status} (auth)`);
  }

  if (res.status === 400 || res.status === 422) {
    console.warn(
      `[riva] HTTP ${res.status} on one string (not tripping breaker)`,
    );
    return text;
  }

  if (!res.ok) throw new Error(`Riva HTTP ${res.status}`);

  const data = await res.json();
  const out = data?.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error("bad Riva output");
  return out;
}

// ---------------------------------------------------------------------------
// TranslateAPI.ai — single request
// ---------------------------------------------------------------------------
async function tapOnce(text) {
  const key = TRANSLATE_API_KEY;
  if (!key) throw new Error("TRANSLATE_API_KEY not set");

  // Jittered pacing: base 250-750ms, plus a 1-in-8 chance of a longer pause.
  let target = jitter(250, 750);
  if (Math.random() < 0.125) target += jitter(800, 2300);
  const elapsed = Date.now() - lastTap;
  if (elapsed < target) await sleep(target - elapsed);
  lastTap = Date.now();

  const res = await fetchWithTimeout(
    TRANSLATE_API_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...BROWSER_HEADERS,
      },
      body: JSON.stringify({
        text,
        target_language: TRANSLATE_TARGET_LANG,
        source_language: TRANSLATE_SOURCE_LANG,
      }),
    },
    TRANSLATE_API_TIMEOUT_MS,
  );

  const rawBody = await res.text().catch(() => "");

  if (res.status === 429) {
    const ra = Number(res.headers.get("Retry-After") ?? "0");
    const waitMs = ra > 0 ? ra * 1000 : jitter(2000, 5000);
    console.warn(`[translateapi] HTTP 429; backing off ${waitMs}ms`);
    await sleep(waitMs);
    throw new Error("TranslateAPI HTTP 429");
  }

  if (res.status === 401 || res.status === 403) {
    console.error(
      `[translateapi] HTTP ${res.status} — check TRANSLATE_API_KEY in Val Town Env Variables. Body: ${
        rawBody.slice(0, 200)
      }`,
    );
    tapBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    throw new Error(`TranslateAPI HTTP ${res.status} (auth)`);
  }

  if (res.status === 400 || res.status === 422) {
    console.warn(
      `[translateapi] HTTP ${res.status} on one string (not tripping breaker). Body: ${
        rawBody.slice(0, 200)
      }`,
    );
    return text;
  }

  if (!res.ok) {
    throw new Error(
      `TranslateAPI HTTP ${res.status} ${res.statusText} — ${
        rawBody.slice(0, 200)
      }`,
    );
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw new Error(
      `TranslateAPI returned non-JSON: ${rawBody.slice(0, 200)}`,
    );
  }

  const out = data?.translated_text?.trim();
  if (!out) {
    throw new Error(
      `TranslateAPI response missing translated_text: ${rawBody.slice(0, 200)}`,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fallback chain: Riva -> TranslateAPI.ai -> original English
//
// Fast paths:
//   * Both breakers open -> return English immediately. This is what lets
//     a 200-item run finish when both providers are unreachable.
//   * Riva breaker open  -> go straight to TranslateAPI (no Riva timeout).
//   * TranslateAPI open  -> after Riva fails, return English (no timeout).
// ---------------------------------------------------------------------------
async function translateOnce(text) {
  // Fast path: both tiers known-down.
  if (rivaBreakerIsOpen() && tapBreakerIsOpen()) return text;

  // Riva is down — try TranslateAPI directly.
  if (rivaBreakerIsOpen()) {
    try {
      const out = await tapOnce(text);
      tapRecordSuccess();
      return out;
    } catch (err) {
      console.error("TranslateAPI failed (Riva breaker open):", err.message);
      tapRecordFailure();
      return text;
    }
  }

  // Primary: Riva
  try {
    const out = await rivaOnce(text);
    rivaRecordSuccess();
    return out;
  } catch (err) {
    console.error("Riva failed, falling back to TranslateAPI:", err.message);
    rivaRecordFailure();

    // TranslateAPI known-down — don't pay its timeout.
    if (tapBreakerIsOpen()) return text;

    // Fallback: TranslateAPI
    try {
      const out = await tapOnce(text);
      tapRecordSuccess();
      return out;
    } catch (err2) {
      console.error(
        "TranslateAPI fallback failed, keeping original:",
        err2.message,
      );
      tapRecordFailure();
      return text;
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
//
// `cache` is optional and must expose:
//   get(key: string): Promise<string | null>
//   set(key: string, value: string): Promise<void>
//
// Only successful translations are cached — the "fell back to English"
// case is NOT cached, so a later run with healthy providers can still
// translate the string.
// ---------------------------------------------------------------------------
export async function translateToId(text, cache) {
  if (!text) return text;
  const key = String(text).trim();
  if (!key) return text;

  if (cache) {
    try {
      const hit = await cache.get(key);
      if (hit) return hit;
    } catch (err) {
      console.error("[translate] cache.get failed, continuing:", err.message);
    }
  }

  const chunks = splitChunks(key);
  let result;
  if (chunks.length === 1) {
    result = await translateOnce(chunks[0]);
  } else {
    const parts = [];
    for (const c of chunks) parts.push(await translateOnce(c));
    result = parts.join(" ");
  }

  if (cache && result && result !== key) {
    try {
      await cache.set(key, result);
    } catch (err) {
      console.error("[translate] cache.set failed, continuing:", err.message);
    }
  }
  return result;
}
