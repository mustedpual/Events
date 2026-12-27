// src/index.ts
//
// Entry point for the `events` Cloudflare Worker.
//
// Two handlers:
//   * scheduled() — fires on every Cloudflare Cron Trigger. Routes to the
//     correct job based on controller.cron (must match wrangler.jsonc
//     triggers.crons byte-for-byte).
//   * fetch()     — manual trigger via POST /trigger?job=<NAME>, gated by
//     the TRIGGER_SECRET bearer token. Used when you want to run a job on
//     demand (replaces the old GitHub Actions workflow_dispatch button).

import type { Env } from "./env.d";

import { runCommon } from "./jobs/common";
import { runEasa } from "./jobs/easa";
import { runIndoDomestic } from "./jobs/indo-domestic";
import { runIndoGlobal } from "./jobs/indo-global";
import { runIraWar } from "./jobs/ira-war";
import { runRusWar } from "./jobs/rus-war";
import { runUKMTO } from "./jobs/ukmto";

// ---------------------------------------------------------------------------
// Shared job function signature — every job module exports a function of
// this shape. Env is threaded in from the handler; nothing reads env from
// module scope.
// ---------------------------------------------------------------------------
type JobFn = (env: Env) => Promise<void>;

// ---------------------------------------------------------------------------
// CRON_MAP — controller.cron string → job function.
//
// The keys MUST be byte-identical to the entries in wrangler.jsonc
// `triggers.crons`. If they don't match, the job silently won't run — the
// handler logs "Unrecognized cron" instead.
//
// Order here matches wrangler.jsonc for easy eyeballing:
//   "0 0 1 * *"    Common       — day 1, 00:00 UTC
//   "15 17 * * *"  IraWar       — 00:15 WIB (previous day UTC)
//   "15 20 * * *"  Easa         — 03:15 WIB (previous day UTC)
//   "15 5 * * *"   RusWar       — 12:15 WIB
//   "15 8 * * *"   UKMTO        — 15:15 WIB
//   "15 11 * * *"  IndoDomestic — 18:15 WIB
//   "15 14 * * *"  IndoGlobal   — 21:15 WIB
// ---------------------------------------------------------------------------
const CRON_MAP: Record<string, JobFn> = {
  "0 0 1 * *":   runCommon,
  "15 17 * * *": runIraWar,
  "15 20 * * *": runEasa,
  "15 5 * * *":  runRusWar,
  "15 8 * * *":  runUKMTO,
  "15 11 * * *": runIndoDomestic,
  "15 14 * * *": runIndoGlobal,
};

// ---------------------------------------------------------------------------
// JOB_MAP — case-sensitive job name → job function.
//
// Used by the /trigger HTTP endpoint. Names match the historical names from
// the old GitHub Actions workflow_dispatch dropdown so the same names work
// in curl calls and in any future tooling.
// ---------------------------------------------------------------------------
const JOB_MAP: Record<string, JobFn> = {
  Common:       runCommon,
  IraWar:       runIraWar,
  Easa:         runEasa,
  RusWar:       runRusWar,
  UKMTO:        runUKMTO,
  IndoDomestic: runIndoDomestic,
  IndoGlobal:   runIndoGlobal,
};

// ---------------------------------------------------------------------------
// scheduled() — Cloudflare Cron Trigger entry point.
//
// controller.cron is the exact string from wrangler.jsonc that fired. We
// look it up in CRON_MAP and hand off to the matching job. ctx.waitUntil
// lets the job finish after the response (there isn't one) is returned —
// the cron invocation is "done" from Cloudflare's perspective as soon as we
// return, but waitUntil ensures the runtime keeps the isolate alive until
// the promise settles.
// ---------------------------------------------------------------------------
export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const handler = CRON_MAP[controller.cron];

    if (!handler) {
      // The cron fired but we have no job mapped to it. Most likely cause:
      // wrangler.jsonc has a cron that isn't listed in CRON_MAP above.
      // Check both sides are byte-identical (including any extra spaces).
      console.warn(`[cron] Unrecognized cron trigger: "${controller.cron}"`);
      return;
    }

    console.log(
      `[cron] "${controller.cron}" fired at ${new Date(
        controller.scheduledTime
      ).toISOString()}`
    );

    // waitUntil so the job keeps running after this handler returns. If the
    // job throws, waitUntil surfaces the rejection in the Workers log
    // (visible via `wrangler tail`) — it does NOT crash the invocation.
    ctx.waitUntil(handler(env));
  },

  // -------------------------------------------------------------------------
  // fetch() — manual trigger via HTTP.
  //
  //   POST /trigger?job=<NAME>
  //   Authorization: Bearer <TRIGGER_SECRET>
  //
  // Returns:
  //   200 { ok: true, job }            — job ran and resolved
  //   400 { error: "Unknown job: ..." } — bad job name
  //   401 "Unauthorized"                — missing/bad bearer token
  //   404 "Not found"                   — wrong path or method
  //   500 { ok: false, error: "..." }   — job threw
  //
  // Note: the job's own console.log output still goes to Workers logs, not
  // the HTTP response body. Use `wrangler tail` in parallel to see the full
  // pipeline output.
  // -------------------------------------------------------------------------
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Only POST /trigger is handled. Everything else is a 404 — this Worker
    // has no other HTTP surface, so we keep it strict.
    if (request.method !== "POST" || url.pathname !== "/trigger") {
      return new Response("Not found", { status: 404 });
    }

    // Bearer auth check. Constant-time comparison isn't strictly necessary
    // here (this is not a user-facing login endpoint and TRIGGER_SECRET is
    // long and random), but the equality check is cheap.
    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${env.TRIGGER_SECRET}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    // ?job= must match a key in JOB_MAP exactly (case-sensitive).
    const job = url.searchParams.get("job");
    if (!job || !JOB_MAP[job]) {
      return Response.json(
        {
          error: job ? `Unknown job: ${job}` : "Missing ?job= parameter",
          valid: Object.keys(JOB_MAP),
        },
        { status: 400 }
      );
    }

    // Run the job. Errors are caught and surfaced in the response body so
    // the curl caller sees what went wrong without needing to tail logs.
    // The job's own logs (console.log/warn/error) still go to Workers log
    // stream regardless.
    try {
      console.log(`[trigger] manual run: ${job}`);
      await JOB_MAP[job](env);
      console.log(`[trigger] manual run complete: ${job}`);
      return Response.json({ ok: true, job });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      console.error(`[trigger] job ${job} failed:`, message);
      return Response.json(
        {
          ok: false,
          job,
          error: message,
          ...(stack ? { stack: stack.split("\n").slice(0, 5) } : {}),
        },
        { status: 500 }
      );
    }
  },
};
