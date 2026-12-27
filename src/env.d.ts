// src/env.d.ts
//
// Cloudflare Worker environment bindings for the `events` Worker.
// Every key here must be set either via `wrangler secret put <NAME>` (for
// secrets) or in wrangler.jsonc `[vars]` (for non-secrets).
//
// Convention in this repo: everything is a secret because all of them are
// credentials or endpoints we don't want in git.

export interface Env {
  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------
  // Shared secret checked by the fetch() handler on /trigger.
  // Set via: wrangler secret put TRIGGER_SECRET
  TRIGGER_SECRET: string;

  // -------------------------------------------------------------------------
  // Turso — SQLite-compatible edge DB (used by Common, Easa, IraWar, RusWar,
  // UKMTO, and the translation cache shared by all three of the last ones)
  // -------------------------------------------------------------------------
  // e.g. "libsql://your-db-yourname.turso.io"
  // Set via: wrangler secret put TURSO_URL
  TURSO_URL: string;

  // Set via: wrangler secret put TURSO_AUTH_TOKEN
  TURSO_AUTH_TOKEN: string;

  // -------------------------------------------------------------------------
  // Upstash Redis — interim event buffer (used by Common, IndoDomestic,
  // IndoGlobal). Common reads + clears; IndoDomestic/IndoGlobal append.
  // -------------------------------------------------------------------------
  // Endpoint for fetching the raw event payload (Common's UPSTASH_RUN_URL).
  // Set via: wrangler secret put UPSTASH_RUN_URL
  UPSTASH_RUN_URL: string;

  // Base URL for issuing Redis commands (JSON.GET / JSON.SET / JSON.ARRAPPEND).
  // e.g. "https://eu1-xxxx.upstash.io"
  // Set via: wrangler secret put UPSTASH_BASE_URL
  UPSTASH_BASE_URL: string;

  // Full Authorization header value, e.g. "Bearer AXXX..." — note the "Bearer "
  // prefix is included; callers pass it straight to the Authorization header.
  // Set via: wrangler secret put UPSTASH_AUTH
  UPSTASH_AUTH: string;

  // -------------------------------------------------------------------------
  // Firecrawl — web scraping/search API (used by IndoDomestic, IndoGlobal)
  // -------------------------------------------------------------------------
  // Set via: wrangler secret put FIRECRAWL_API_KEY
  FIRECRAWL_API_KEY: string;

  // -------------------------------------------------------------------------
  // Groq — LLM API for ranking + extraction (used by IndoDomestic, IndoGlobal)
  // -------------------------------------------------------------------------
  // Set via: wrangler secret put GROQ_API_KEY
  GROQ_API_KEY: string;

  // -------------------------------------------------------------------------
  // Translation providers — used by translate.ts (invoked by IraWar,
  // RusWar, UKMTO). Both are optional at runtime: a missing key just
  // disables that tier and the fallback chain skips past it.
  // -------------------------------------------------------------------------
  // NVIDIA Riva — primary tier.
  // Set via: wrangler secret put NVIDIA_API_KEY
  NVIDIA_API_KEY: string;

  // TranslateAPI.ai — fallback tier.
  // Set via: wrangler secret put TRANSLATE_API_KEY
  TRANSLATE_API_KEY: string;

  // -------------------------------------------------------------------------
  // RusWar scraping providers — at least ONE must be set for RusWar to run.
  // The others are optional backups. See rus-war.ts for the failover chain:
  //   BROWSERLESS_TOKEN -> BROWSERLESS_TOKENB -> ZENROWS_API_KEY
  // -------------------------------------------------------------------------
  // Primary Browserless token.
  // Set via: wrangler secret put BROWSERLESS_TOKEN
  BROWSERLESS_TOKEN: string;

  // Backup Browserless token (optional).
  // Set via: wrangler secret put BROWSERLESS_TOKENB
  BROWSERLESS_TOKENB: string;

  // ZenRows API key — third-tier fallback (optional).
  // Set via: wrangler secret put ZENROWS_API_KEY
  ZENROWS_API_KEY: string;
}
