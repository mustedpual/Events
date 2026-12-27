// src/jobs/utils/translate.ts
// Shared EN -> ID translator for Cloudflare Workers.
//
// Primary:   NVIDIA Riva "nvidia/riva-translate-4b-instruct-v2"
// Fallback:  TranslateAPI.ai
// Final:     the original English text.
//
// Callers use the factory pattern:
//   const translateToId = makeTranslateToId(env);
//   const translated = await translateToId(text, cache);
//
// env must contain NVIDIA_API_KEY and TRANSLATE_API_KEY (both optional;
// a missing key just disables that tier).

import type { Env } from "../../env.d";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const RIVA_API_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const RIVA_MODEL = "nvidia/riva-translate-4b-instruct-v2";
const RIVA_SYSTEM_PROMPT = "You are a translation engine.";
const RIVA_USER_TEMPLATE =
  "Translate the following from English to Indonesian:\n";
const RIVA_MAX_TOKENS = 2048;

const TRANSLATE_API_URL = "https://api.translateapi.ai/api/v1/translate/";
const TRANSLATE_SOURCE_LANG = "en";
const TRANSLATE_TARGET_LANG = "id";

const RIVA_TIMEOUT_MS = 3000;
const TRANSLATE_API_TIMEOUT_MS = 4000;
export const TRANSLATE_WORST_CASE_MS =
  RIVA_TIMEOUT_MS + TRANSLATE_API_TIMEOUT_MS;

const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 2 * 60 * 1000;

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export interface TranslationCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Breaker + pacing state (module-level, persists per isolate)
//
// NOTE on Workers: this state is per-isolate, not globally shared. A cron
// invocation that lands on a fresh isolate starts with the breaker closed.
// For a low-frequency cron (~4 runs/hour) the isolate typically persists
// between runs, so the breaker is effectively continuous — same behavior as
// Val Town. If an isolate does recycle mid-outage, the next run pays one
// extra timeout per provider before tripping again. Acceptable.
// ---------------------------------------------------------------------------
let rivaConsecutiveFailures = 0;
let rivaBreakerOpenUntil = 0;
let rivaProbeInFlight = false;

let tapConsecutiveFailures = 0;
let tapBreakerOpenUntil = 0;
let tapProbeInFlight = false;

let lastRiva = 0;
let lastTap = 0;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min + 1));

const CHUNK_MAX = 1600;
function splitChunks(text: string): string[] {
  const chunks: string[] = [];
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

async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if ((err as Error).name === "AbortError") {
      throw new Error(`fetch timed out after ${timeoutMs}ms: ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Breakers
// ---------------------------------------------------------------------------
function rivaBreakerIsOpen(): boolean {
  if (Date.now() < rivaBreakerOpenUntil) return true;
  if (rivaProbeInFlight) return true;
  if (rivaBreakerOpenUntil !== 0) {
    rivaProbeInFlight = true;
    return false;
  }
  return false;
}
function rivaRecordSuccess(): void {
  rivaConsecutiveFailures = 0;
  rivaBreakerOpenUntil = 0;
  rivaProbeInFlight = false;
}
function rivaRecordFailure(): void {
  rivaProbeInFlight = false;
  rivaConsecutiveFailures += 1;
  if (
    rivaConsecutiveFailures >= BREAKER_THRESHOLD &&
    Date.now() >= rivaBreakerOpenUntil
  ) {
    rivaBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.error(
      `Riva circuit breaker OPEN after ${rivaConsecutiveFailures} consecutive failures; ` +
        `skipping Riva for ${BREAKER_COOLDOWN_MS / 1000}s`
    );
  }
}

function tapBreakerIsOpen(): boolean {
  if (Date.now() < tapBreakerOpenUntil) return true;
  if (tapProbeInFlight) return true;
  if (tapBreakerOpenUntil !== 0) {
    tapProbeInFlight = true;
    return false;
  }
  return false;
}
function tapRecordSuccess(): void {
  tapConsecutiveFailures = 0;
  tapBreakerOpenUntil = 0;
  tapProbeInFlight = false;
}
function tapRecordFailure(): void {
  tapProbeInFlight = false;
  tapConsecutiveFailures += 1;
  if (
    tapConsecutiveFailures >= BREAKER_THRESHOLD &&
    Date.now() >= tapBreakerOpenUntil
  ) {
    tapBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
    console.error(
      `TranslateAPI circuit breaker OPEN after ${tapConsecutiveFailures} consecutive failures; ` +
        `skipping TranslateAPI for ${BREAKER_COOLDOWN_MS / 1000}s (returning English)`
    );
  }
}

// ---------------------------------------------------------------------------
// Factory — captures API keys, returns the 2-arg translateToId
// ---------------------------------------------------------------------------
export function makeTranslateToId(
  env: Env
): (text: string, cache?: TranslationCache) => Promise<string> {
  const nvidiaKey = env.NVIDIA_API_KEY;
  const translateKey = env.TRANSLATE_API_KEY;

  // ---- Riva single request ----
  async function rivaOnce(text: string): Promise<string> {
    if (!nvidiaKey) throw new Error("NVIDIA_API_KEY not set");

    // Jittered pacing
    const gap = jitter(120, 300);
    const since = Date.now() - lastRiva;
    if (since < gap) await sleep(gap - since);
    lastRiva = Date.now();

    const res = await fetchWithTimeout(
      RIVA_API_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${nvidiaKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          ...BROWSER_HEADERS,
        },
        body: JSON.stringify({
          model: RIVA_MODEL,
          messages: [
            { role: "system", content: RIVA_SYSTEM_PROMPT },
            { role: "user", content: RIVA_USER_TEMPLATE + text },
          ],
          max_tokens: RIVA_MAX_TOKENS,
          temperature: 0,
        }),
      },
      RIVA_TIMEOUT_MS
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
        `[riva] HTTP ${res.status} — check NVIDIA_API_KEY secret`
      );
      rivaBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
      throw new Error(`Riva HTTP ${res.status} (auth)`);
    }
    if (res.status === 400 || res.status === 422) {
      console.warn(
        `[riva] HTTP ${res.status} on one string (not tripping breaker)`
      );
      return text;
    }
    if (!res.ok) throw new Error(`Riva HTTP ${res.status}`);

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const out = data?.choices?.[0]?.message?.content?.trim();
    if (!out) throw new Error("bad Riva output");
    return out;
  }

  // ---- TranslateAPI single request ----
  async function tapOnce(text: string): Promise<string> {
    if (!translateKey) throw new Error("TRANSLATE_API_KEY not set");

    // Jittered pacing with occasional longer pause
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
          Authorization: `Bearer ${translateKey}`,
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
      TRANSLATE_API_TIMEOUT_MS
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
        `[translateapi] HTTP ${res.status} — check TRANSLATE_API_KEY. Body: ${rawBody.slice(0, 200)}`
      );
      tapBreakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
      throw new Error(`TranslateAPI HTTP ${res.status} (auth)`);
    }
    if (res.status === 400 || res.status === 422) {
      console.warn(
        `[translateapi] HTTP ${res.status} on one string (not tripping breaker). Body: ${rawBody.slice(0, 200)}`
      );
      return text;
    }
    if (!res.ok) {
      throw new Error(
        `TranslateAPI HTTP ${res.status} ${res.statusText} — ${rawBody.slice(0, 200)}`
      );
    }

    let data: { translated_text?: string };
    try {
      data = JSON.parse(rawBody);
    } catch {
      throw new Error(
        `TranslateAPI returned non-JSON: ${rawBody.slice(0, 200)}`
      );
    }

    const out = data?.translated_text?.trim();
    if (!out) {
      throw new Error(
        `TranslateAPI response missing translated_text: ${rawBody.slice(0, 200)}`
      );
    }
    return out;
  }

  // ---- Fallback chain ----
  async function translateOnce(text: string): Promise<string> {
    if (rivaBreakerIsOpen() && tapBreakerIsOpen()) return text;

    if (rivaBreakerIsOpen()) {
      try {
        const out = await tapOnce(text);
        tapRecordSuccess();
        return out;
      } catch (err) {
        console.error(
          "TranslateAPI failed (Riva breaker open):",
          (err as Error).message
        );
        tapRecordFailure();
        return text;
      }
    }

    try {
      const out = await rivaOnce(text);
      rivaRecordSuccess();
      return out;
    } catch (err) {
      console.error(
        "Riva failed, falling back to TranslateAPI:",
        (err as Error).message
      );
      rivaRecordFailure();

      if (tapBreakerIsOpen()) return text;

      try {
        const out = await tapOnce(text);
        tapRecordSuccess();
        return out;
      } catch (err2) {
        console.error(
          "TranslateAPI fallback failed, keeping original:",
          (err2 as Error).message
        );
        tapRecordFailure();
        return text;
      }
    }
  }

  // ---- Public 2-arg function ----
  return async function translateToId(
    text: string,
    cache?: TranslationCache
  ): Promise<string> {
    if (!text) return text;
    const key = String(text).trim();
    if (!key) return text;

    if (cache) {
      try {
        const hit = await cache.get(key);
        if (hit) return hit;
      } catch (err) {
        console.error(
          "[translate] cache.get failed, continuing:",
          (err as Error).message
        );
      }
    }

    const chunks = splitChunks(key);
    let result: string;
    if (chunks.length === 1) {
      result = await translateOnce(chunks[0]);
    } else {
      const parts: string[] = [];
      for (const c of chunks) parts.push(await translateOnce(c));
      result = parts.join(" ");
    }

    if (cache && result && result !== key) {
      try {
        await cache.set(key, result);
      } catch (err) {
        console.error(
          "[translate] cache.set failed, continuing:",
          (err as Error).message
        );
      }
    }
    return result;
  };
}
