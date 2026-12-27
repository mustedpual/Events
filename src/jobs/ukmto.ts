// src/jobs/ukmto.ts
// UKMTO incident feed -> Indonesian-translated events -> Turso.
// Fetches https://sccd.royalnavy.mod.uk/api/ukmto/all (array of incidents),
// compares against existing records in Turso to skip unchanged items,
// translates new/changed incidentTypeName + otherDetails into Indonesian,
// then upserts into Turso in safe chunks.

import type { Env } from "../env.d";
import { makeTranslateToId } from "./utils/translate";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const Url = "https://sccd.royalnavy.mod.uk/api/ukmto/all";

const HeaderS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  Accept: "application/json",
};

const UkmtoData = {
  type: "ukmto",
  parent: null,
  temp: null,
};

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

interface RawIncident {
  incidentTypeName?: string;
  incidentNumber: number;
  incidentIssuer?: string;
  place?: string;
  sitecoreId?: string;
  pinColour?: string;
  locationLatitudeDDDMMSS?: string;
  locationLongitudeDDDMMSS?: string;
  utcDateOfIncident?: string;
  utcDateCreated?: string;
  locationLongitude?: number;
  locationLatitude?: number;
  otherDetails?: string;
}

interface MappedIncident {
  incidentTypeName: string | undefined;
  incidentNumber: number;
  incidentIssuer: string | undefined;
  place: string | undefined;
  sitecoreId: string | undefined;
  pinColour: string | undefined;
  locationLatitudeDDDMMSS: string | undefined;
  locationLongitudeDDDMMSS: string | undefined;
  utcDateOfIncident: string | undefined;
  utcDateCreated: string | undefined;
  dataLng: number | undefined;
  dataLat: number | undefined;
  otherDetails: string | undefined;
}

interface ExistingRow {
  incidentTypeName: string | null;
  otherDetails: string | null;
  incidentTypeNameId: string | null;
  otherDetailsId: string | null;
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

// ---------------------------------------------------------------------------
// Translation cache factory — env-scoped, matches IraWar/RusWar pattern.
// ---------------------------------------------------------------------------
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
// Map a raw UKMTO incident to the fields the map consumes.
// Kept as a named export for compatibility — same signature as original.
// ---------------------------------------------------------------------------
export function mapIncident(inc: RawIncident): MappedIncident {
  return {
    incidentTypeName: inc.incidentTypeName,
    incidentNumber: inc.incidentNumber,
    incidentIssuer: inc.incidentIssuer,
    place: inc.place,
    sitecoreId: inc.sitecoreId,
    pinColour: inc.pinColour,
    locationLatitudeDDDMMSS: inc.locationLatitudeDDDMMSS,
    locationLongitudeDDDMMSS: inc.locationLongitudeDDDMMSS,
    utcDateOfIncident: inc.utcDateOfIncident,
    utcDateCreated: inc.utcDateCreated,
    dataLng: inc.locationLongitude,
    dataLat: inc.locationLatitude,
    otherDetails: inc.otherDetails,
  };
}

// ---------------------------------------------------------------------------
// Save to DB
// ---------------------------------------------------------------------------
async function saveToDb(
  env: Env,
  translateToId: (text: string, cache: TranslationCache) => Promise<string>,
  cache: TranslationCache,
  incidents: MappedIncident[]
): Promise<void> {
  // 1. Ensure tables exist
  await tursoPipeline(env, [
    {
      sql: `CREATE TABLE IF NOT EXISTS ukmto_events (
              incidentNumber INTEGER PRIMARY KEY,
              incidentTypeName TEXT,
              incidentTypeNameId TEXT,
              incidentIssuer TEXT,
              place TEXT,
              sitecoreId TEXT,
              pinColour TEXT,
              locationLatitudeDDDMMSS TEXT,
              locationLongitudeDDDMMSS TEXT,
              utcDateOfIncident TEXT,
              utcDateCreated TEXT,
              longitude REAL,
              latitude REAL,
              otherDetails TEXT,
              otherDetailsId TEXT
            )`,
    },
  ]);
  // translation_cache is created here too so UKMTO is self-sufficient even if
  // it runs before IraWar/RusWar on a fresh DB.
  await tursoPipeline(env, [
    {
      sql: `CREATE TABLE IF NOT EXISTS translation_cache (
              en TEXT PRIMARY KEY,
              id TEXT NOT NULL,
              updated INTEGER NOT NULL
            )`,
    },
  ]);

  // 2. Fetch existing records for compare-and-skip
  const existingMap = new Map<number, ExistingRow>();
  try {
    const res = await tursoPipeline(env, [
      {
        sql:
          `SELECT incidentNumber, incidentTypeName, otherDetails, ` +
          `incidentTypeNameId, otherDetailsId FROM ukmto_events`,
      },
    ]);
    const rows = res.results?.[0]?.response?.result?.rows || [];
    for (const row of rows) {
      const incNum = row[0]?.value;
      if (incNum !== undefined && incNum !== null) {
        existingMap.set(Number(incNum), {
          incidentTypeName: (row[1]?.value as string) ?? null,
          otherDetails: (row[2]?.value as string) ?? null,
          incidentTypeNameId: (row[3]?.value as string) ?? null,
          otherDetailsId: (row[4]?.value as string) ?? null,
        });
      }
    }
  } catch (err) {
    console.log(
      "Could not fetch existing rows, proceeding with full sync:",
      err instanceof Error ? err.message : err
    );
  }

  const insertStmts: Array<{ sql: string; args: unknown[] }> = [];
  let translatedCount = 0;
  let skippedCount = 0;

  for (const inc of incidents) {
    const existing = existingMap.get(inc.incidentNumber);

    let nameId: string | null | undefined;
    let detailsId: string | null | undefined;

    // Content unchanged → reuse stored translations, skip this row entirely.
    if (
      existing &&
      existing.incidentTypeName === (inc.incidentTypeName ?? null) &&
      existing.otherDetails === (inc.otherDetails ?? null)
    ) {
      skippedCount++;
      continue;
    }

    // New or changed → translate
    try {
      nameId = inc.incidentTypeName
        ? await translateToId(inc.incidentTypeName, cache)
        : inc.incidentTypeName ?? null;
      detailsId = inc.otherDetails
        ? await translateToId(inc.otherDetails, cache)
        : inc.otherDetails ?? null;
      translatedCount++;
    } catch (err) {
      console.error(
        "Translation failed for incident",
        inc.incidentNumber,
        err instanceof Error ? err.message : err
      );
      nameId = inc.incidentTypeName;
      detailsId = inc.otherDetails;
    }

    insertStmts.push({
      sql: `INSERT OR REPLACE INTO ukmto_events
            (incidentNumber, incidentTypeName, incidentTypeNameId, incidentIssuer,
             place, sitecoreId, pinColour, locationLatitudeDDDMMSS,
             locationLongitudeDDDMMSS, utcDateOfIncident, utcDateCreated,
             longitude, latitude, otherDetails, otherDetailsId)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        inc.incidentNumber,
        inc.incidentTypeName,
        nameId,
        inc.incidentIssuer,
        inc.place,
        inc.sitecoreId,
        inc.pinColour,
        inc.locationLatitudeDDDMMSS,
        inc.locationLongitudeDDDMMSS,
        inc.utcDateOfIncident,
        inc.utcDateCreated,
        inc.dataLng,
        inc.dataLat,
        inc.otherDetails,
        detailsId,
      ],
    });
  }

  // 3. Send inserts in chunks of 10
  if (insertStmts.length > 0) {
    const CHUNK_SIZE = 10;
    for (let i = 0; i < insertStmts.length; i += CHUNK_SIZE) {
      const chunk = insertStmts.slice(i, i + CHUNK_SIZE);
      await tursoPipeline(env, chunk);
    }
  }

  console.log(
    `Sync complete. Total incoming: ${incidents.length} | ` +
      `Skipped (unchanged): ${skippedCount} | Translated & Updated: ${translatedCount}`
  );
}

// ---------------------------------------------------------------------------
// Public entry — called by src/index.ts (cron and /trigger)
// ---------------------------------------------------------------------------
export async function runUKMTO(env: Env): Promise<void> {
  if (!env.TURSO_URL || !env.TURSO_AUTH_TOKEN) {
    throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
  }

  const response = await fetch(Url, { headers: HeaderS });
  if (!response.ok) throw new Error("UKMTO HTTP " + response.status);
  const raw = (await response.json()) as RawIncident[];
  if (!Array.isArray(raw)) throw new Error("UKMTO response is not a list");

  const cache = makeTranslationCache(env);
  const translateToId = makeTranslateToId(env);

  await saveToDb(env, translateToId, cache, raw.map(mapIncident));
}

// Kept for compatibility if anything imports this config object.
export { UkmtoData };
