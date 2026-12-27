import type { Env } from "../env.d";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
type TypedValue =
  | { type: "null"; value: null }
  | { type: "integer"; value: number }
  | { type: "float"; value: number }
  | { type: "text"; value: string };

type PipelineStmt = { sql: string; args?: TypedValue[] };

interface EventRecord {
  id: string;
  title: string;
  crime: string;
  date: string;
  location: string;
  paragraph: string;
  thumbnail: string | null;
  latitude: number | null;
  longitude: number | null;
  channel: string | null;
  reference: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function clean(s: unknown): string {
  return String(s ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function hashId(title: unknown, date: unknown, location: unknown): string {
  const s = `${title || ""}|${date || ""}|${location || ""}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function typedArg(value: unknown): TypedValue {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    return { type: Number.isInteger(value) ? "integer" : "float", value };
  }
  return { type: "text", value: String(value) };
}

function typedFloat(value: unknown): TypedValue {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return { type: "null", value: null };
  }
  return { type: "float", value: Number(value) };
}

// ---------------------------------------------------------------------------
// Turso pipeline (now takes env)
// ---------------------------------------------------------------------------
async function tursoPipeline(env: Env, stmts: PipelineStmt[]): Promise<unknown> {
  const base = env.TURSO_URL.replace(/\/+$/, "");
  const requests = [
    ...stmts.map(({ sql, args }) => ({
      type: "execute",
      stmt: { sql, args: args || [] },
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
    const errText = await res.text();
    throw new Error(`Turso HTTP ${res.status}: ${errText}`);
  }

  const data = (await res.json()) as {
    results?: Array<{ type: string; error?: string }>;
  };

  // Abort on any statement-level failure so we don't clear Upstash after a
  // partial write.
  if (data && Array.isArray(data.results)) {
    const errs = data.results
      .map((result, idx) =>
        result.type === "error" ? { idx, result } : null
      )
      .filter((x): x is { idx: number; result: { error?: string } } => x !== null);

    if (errs.length > 0) {
      throw new Error(
        `Turso statement error(s): ${errs
          .map(({ idx, result }) => `[${idx}] ${result.error}`)
          .join("; ")}`
      );
    }
  }

  return data;
}

// ---------------------------------------------------------------------------
// Fetch + parse from Upstash
// ---------------------------------------------------------------------------
async function fetchAndParseEvents(env: Env): Promise<EventRecord[]> {
  const res = await fetch(env.UPSTASH_RUN_URL, {
    headers: { Authorization: env.UPSTASH_AUTH },
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}: ${await res.text()}`);
  }

  const body = (await res.json()) as { result: unknown };
  const rawData = body.result;
  const parsed: any = typeof rawData === "string" ? JSON.parse(rawData) : rawData;

  // ⚠️ Original code referenced undefined `features`. GeoJSON FeatureCollection
  //    lives at `parsed.features`.
  const features: any[] = Array.isArray(parsed?.features) ? parsed.features : [];

  return features.map((f) => {
    const p = f?.properties ?? {};
    const coords = Array.isArray(f?.geometry?.coordinates)
      ? f.geometry.coordinates
      : [null, null];

    const lng = coords[0] != null ? Number(coords[0]) : null;
    const lat = coords[1] != null ? Number(coords[1]) : null;

    return {
      id: hashId(p.title, p.date, p.location),
      title: clean(p.title),
      crime: clean(p.crime),
      date: clean(p.date),
      location: clean(p.location),
      paragraph: clean(p.paragraph),
      thumbnail: p.thumbnail || null,
      latitude: !Number.isNaN(lat as number) ? (lat as number) : null,
      longitude: !Number.isNaN(lng as number) ? (lng as number) : null,
      channel: p.channel ? JSON.stringify(p.channel) : null,
      reference: p.references ? JSON.stringify(p.references) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Save records to Turso
// ---------------------------------------------------------------------------
async function saveToDb(env: Env, records: EventRecord[]): Promise<void> {
  console.log("Ensuring table 'commonevents' exists...");
  await tursoPipeline(env, [
    {
      sql: `CREATE TABLE IF NOT EXISTS commonevents (
        id TEXT PRIMARY KEY,
        title TEXT,
        crime TEXT,
        date TEXT,
        location TEXT,
        paragraph TEXT,
        thumbnail TEXT,
        latitude REAL,
        longitude REAL,
        channel TEXT,
        reference TEXT,
        synced_at TEXT
      )`,
    },
  ]);

  const now = new Date().toISOString();
  const insertStmts: PipelineStmt[] = records.map((r) => ({
    sql: `INSERT OR REPLACE INTO commonevents
          (id, title, crime, date, location, paragraph, thumbnail, latitude, longitude, channel, reference, synced_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      typedArg(r.id),
      typedArg(r.title),
      typedArg(r.crime),
      typedArg(r.date),
      typedArg(r.location),
      typedArg(r.paragraph),
      typedArg(r.thumbnail),
      typedFloat(r.latitude),
      typedFloat(r.longitude),
      typedArg(r.channel),
      typedArg(r.reference),
      typedArg(now),
    ],
  }));

  console.log(`Inserting ${insertStmts.length} records into Turso...`);
  const BATCH_SIZE = 10;
  for (let i = 0; i < insertStmts.length; i += BATCH_SIZE) {
    await tursoPipeline(env, insertStmts.slice(i, i + BATCH_SIZE));
  }
}

// ---------------------------------------------------------------------------
// Clear Upstash mapEvent.features after a successful Turso write
// ---------------------------------------------------------------------------
async function clearUpstash(env: Env): Promise<void> {
  const base = env.UPSTASH_BASE_URL.replace(/\/+$/, "");
  const res = await fetch(`${base}/json.set/mapEvent/$.features`, {
    method: "POST",
    headers: {
      Authorization: env.UPSTASH_AUTH,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([]),
  });
  if (!res.ok) {
    throw new Error(`Upstash SET HTTP ${res.status}: ${await res.text()}`);
  }
  await res.json();
}

// ---------------------------------------------------------------------------
// Public entry — called by src/index.ts (both via cron and /trigger)
// ---------------------------------------------------------------------------
export async function runCommon(env: Env): Promise<void> {
  // Env validation moved out of module top-level (Workers env isn't available
  // at module load time — it's only passed to handlers).
  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }

  const records = await fetchAndParseEvents(env);
  console.log(`Parsed ${records.length} event(s) from Upstash.`);

  await saveToDb(env, records);
  console.log(`Synced ${records.length} record(s) to Turso (table: commonevents).`);

  await clearUpstash(env);
  console.log("Cleared mapEvent from Upstash.");
}
