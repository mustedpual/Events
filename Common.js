// ---------------------------------------------------------------------------
// Upstash Redis GeoJSON -> Turso (Table: commonevents)
// Column updated to use 'reference' (singular) to avoid SQL reserved words.
// ---------------------------------------------------------------------------

const UPSTASH_URL =
  Deno.env.get("UPSTASH_RUN_URL");
const UPSTASH_BASE = Deno.env.get("UPSTASH_BASE_URL");
const UPSTASH_AUTH = Deno.env.get("UPSTASH_AUTH");

const TURSO_BASE = (Deno.env.get("TURSO_URL") || "").replace(/\/+$/, "");
const TURSO_AUTH_TOKEN = Deno.env.get("TURSO_AUTH_TOKEN");

if (!TURSO_BASE || !TURSO_AUTH_TOKEN) {
  throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
}

function clean(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function hashId(title, date, location) {
  const s = `${title || ""}|${date || ""}|${location || ""}`;
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

function typedArg(value) {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    return { type: Number.isInteger(value) ? "integer" : "float", value };
  }
  return { type: "text", value: String(value) };
}

function typedFloat(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return { type: "null", value: null };
  }
  return { type: "float", value: Number(value) };
}

async function tursoPipeline(stmts) {
  const requests = [
    ...stmts.map(({ sql, args }) => ({
      type: "execute",
      stmt: { sql, args: args || [] },
    })),
    { type: "close" },
  ];

  const res = await fetch(`${TURSO_BASE}/v2/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TURSO_AUTH_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Turso HTTP ${res.status}: ${errText}`);
  }

  const data = await res.json();

  // Statement-level failures must abort the run — otherwise a partial/failed
  // Turso write could still trigger the Upstash clear.
  if (data && Array.isArray(data.results)) {
    const errs = data.results
      .map((result, idx) => (result.type === "error" ? { idx, result } : null))
      .filter(Boolean);
    if (errs.length > 0) {
      throw new Error(
        `Turso statement error(s): ${errs
          .map(({ idx, result }) => `[${idx}] ${result.error}`)
          .join("; ")}`,
      );
    }
  }

  return data;
}

// ---------------------------------------------------------------------------
// Fetch, Clean, and Handle Malformed/Truncated JSON Gracefully
// ---------------------------------------------------------------------------
async function fetchAndParseEvents() {
  const res = await fetch(UPSTASH_URL, {
    headers: { Authorization: UPSTASH_AUTH },
  });
  if (!res.ok) {
    throw new Error(`Upstash HTTP ${res.status}: ${await res.text()}`);
  }

  const body = await res.json();
  let rawData = body.result;

  let parsed;
  try {
    parsed = typeof rawData === "string" ? JSON.parse(rawData) : rawData;
  } catch (e) {
    console.warn(
      "JSON parse failed (possibly truncated). Attempting safe recovery...",
    );
    try {
      const lastValidIdx = rawData.lastIndexOf("}");
      if (lastValidIdx > 0) {
        const fixedJson = rawData.substring(0, lastValidIdx + 1) + "]}";
        parsed = JSON.parse(fixedJson);
      } else {
        throw e;
      }
    } catch (innerErr) {
      throw new Error(
        `Failed to parse or repair Upstash payload: ${innerErr.message}`,
      );
    }
  }

  const features = Array.isArray(parsed?.features) ? parsed.features : [];

  return features.map((f) => {
    const p = f?.properties || {};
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
      latitude: !isNaN(lat) ? lat : null,
      longitude: !isNaN(lng) ? lng : null,
      channel: p.channel ? JSON.stringify(p.channel) : null,
      reference: p.references ? JSON.stringify(p.references) : null,
    };
  });
}

// ---------------------------------------------------------------------------
// Save records to Turso
// ---------------------------------------------------------------------------
async function saveToDb(records) {
  // 1. Create table using 'reference' column name
  console.log("Ensuring table 'commonevents' exists...");
  await tursoPipeline([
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

  // 2. Prepare insert statements using 'reference'
  const now = new Date().toISOString();
  const insertStmts = records.map((r) => ({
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

  // 3. Execute inserts in batches of 10
  console.log(`Inserting ${insertStmts.length} records into Turso...`);
  const BATCH_SIZE = 10;
  for (let i = 0; i < insertStmts.length; i += BATCH_SIZE) {
    const batch = insertStmts.slice(i, i + BATCH_SIZE);
    await tursoPipeline(batch);
  }
}

// ---------------------------------------------------------------------------
// Empty the Upstash mapEvent features after a successful Turso sync.
// Sets features to [] (keeps the rest of the document intact).
// ---------------------------------------------------------------------------
async function clearUpstash() {
  const res = await fetch(`${UPSTASH_BASE}/json.set/mapEvent/$.features`, {
    method: "POST",
    headers: {
      Authorization: UPSTASH_AUTH,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([]),
  });
  if (!res.ok) {
    throw new Error(`Upstash SET HTTP ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Main Entry Point
// ---------------------------------------------------------------------------
export default async function handler() {
  const records = await fetchAndParseEvents();
  console.log(`Successfully parsed ${records.length} event(s) from Upstash.`);

  await saveToDb(records);
  console.log(
    `Successfully synced ${records.length} record(s) to Turso (table: commonevents).`,
  );

  // Only clear the Upstash source if the Turso write succeeded above.
  await clearUpstash();
  console.log("Cleared mapEvent from Upstash.");

  return { success: true, total: records.length };
}
