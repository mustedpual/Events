// src/index.ts
//
// Entry point for the `events` Cloudflare Worker.
//
// Cloudflare cron config: a single "* * * * *" trigger (fires every minute).
// The scheduled() handler below checks the current UTC time and dispatches
// whichever job is due at that minute. This keeps us at 1 cron trigger —
// under the Workers Free plan's 5-trigger cap — while still running all 7
// jobs on their original schedules.
//
// All schedules are in UTC. The original WIB → UTC conversions still hold:
//   WIB 00:15 = UTC 17:15 (previous day)
//   WIB 03:15 = UTC 20:15 (previous day)
//   WIB 12:15 = UTC 05:15
//   WIB 15:15 = UTC 08:15
//   WIB 18:15 = UTC 11:15
//   WIB 21:15 = UTC 14:15

import type { Env } from "./env.d";

import { runCommon } from "./jobs/common";
import { runEasa } from "./jobs/easa";
import { runIndoDomestic } from "./jobs/indo-domestic";
import { runIndoGlobal } from "./jobs/indo-global";
import { runIraWar } from "./jobs/ira-war";
import { runRusWar } from "./jobs/rus-war";
import { runUKMTO } from "./jobs/ukmto";

// ---------------------------------------------------------------------------
// Shared job signature
// ---------------------------------------------------------------------------
type JobFn = (env: Env) => Promise<void>;

// ---------------------------------------------------------------------------
// JOB_MAP — job name → function. Used by both the scheduled() dispatcher
// and the /trigger HTTP endpoint.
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
// JOB_SCHEDULES — when each job should run (UTC).
//
// hour + minute are required. `day` is optional:
//   undefined = every day
//   1         = 1st of the month (used for Common)
//
// A job fires when the tick's UTC clock matches ALL specified fields.
// ---------------------------------------------------------------------------
interface Schedule {
  hour: number;
  minute: number;
  day?: number;
}

const JOB_SCHEDULES: Record<string, Schedule> = {
  Common:       { hour: 0,  minute: 0,  day: 1 },  // day 1, 00:00 UTC
  IraWar:       { hour: 17, minute: 15 },          // 00:15 WIB (prev day UTC)
  Easa:         { hour: 20, minute: 15 },          // 03:15 WIB (prev day UTC)
  RusWar:       { hour: 5,  minute: 15 },          // 12:15 WIB
  UKMTO:        { hour: 8,  minute: 15 },          // 15:15 WIB
  IndoDomestic: { hour: 11, minute: 15 },          // 18:15 WIB
  IndoGlobal:   { hour: 14, minute: 15 },          // 21:15 WIB
};

// ---------------------------------------------------------------------------
// scheduled() — fires every minute. Checks which job (if any) is due at the
// current UTC time and runs it.
//
// Any job with a matching hour+minute (and day, if specified) is dispatched
// via ctx.waitUntil so it keeps running after this handler returns.
// ---------------------------------------------------------------------------
export default {
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    // Use the tick's scheduled time, not Date.now() — Cloudflare gives us
    // the exact cron tick timestamp, which is more precise than "now" (the
    // invocation may run a few ms after the tick).
    const tickTime = new Date(controller.scheduledTime);
    const utcHour = tickTime.getUTCHours();
    const utcMinute = tickTime.getUTCMinutes();
    const utcDay = tickTime.getUTCDate();

    const matched: string[] = [];

    for (const [jobName, sched] of Object.entries(JOB_SCHEDULES)) {
      const dayMatch = sched.day === undefined || sched.day === utcDay;
      if (
        utcHour === sched.hour &&
        utcMinute === sched.minute &&
        dayMatch
      ) {
        const handler = JOB_MAP[jobName];
        if (handler) {
          matched.push(jobName);
          console.log(
            `[tick] ${tickTime.toISOString()} → running ${jobName}`
          );
          ctx.waitUntil(handler(env));
        }
      }
    }

    if (matched.length === 0) {
      // Fast-path idle tick — nothing to do. Kept silent to avoid 1,440
      // log lines/day. If you want to confirm the ticks are arriving at all,
      // temporarily uncomment the line below for a few minutes.
      // console.log(`[tick] idle at ${tickTime.toISOString()}`);
      return;
    }

    console.log(`[tick] dispatched ${matched.length} job(s): ${matched.join(", ")}`);
  },

  // -------------------------------------------------------------------------
  // fetch() — manual trigger, unchanged from previous version.
  // -------------------------------------------------------------------------
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method !== "POST" || url.pathname !== "/trigger") {
      return new Response("Not found", { status: 404 });
    }

    const auth = request.headers.get("Authorization");
    if (auth !== `Bearer ${env.TRIGGER_SECRET}`) {
      return new Response("Unauthorized", { status: 401 });
    }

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
