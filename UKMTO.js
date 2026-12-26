import { translateToId } from "./utils/translate.js";
// ---------------------------------------------------------------------------
// UKMTO incident feed -> Indonesian-translated events -> Turso.
// Fetches https://sccd.royalnavy.mod.uk/api/ukmto/all (array of incidents),
// compares against existing records in Turso to skip unchanged items,
// translates new/changed incidentTypeName + otherDetails into Indonesian,
// then upserts into Turso in safe chunks.
// ---------------------------------------------------------------------------
let fetchQueue = Promise.resolve();

const Url = "https://sccd.royalnavy.mod.uk/api/ukmto/all";

const HeaderS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  Accept: "application/json",
};

const UkmtoData = {
  type: "ukmto",
  parent: null, // Untouched master data
  temp: null, // Current filtered view for the map
};

// ---------------------------------------------------------------------------
// Turso client via its HTTP API (POST /v2/pipeline). Credentials from env vars.
// ---------------------------------------------------------------------------
const TURSO_URL = Deno.env.get("TURSO_URL");
const TURSO_AUTH_TOKEN = Deno.env.get("TURSO_AUTH_TOKEN");

if (!TURSO_URL || !TURSO_AUTH_TOKEN) {
  throw new Error("Missing TURSO_URL / TURSO_AUTH_TOKEN env vars");
}
const TURSO_BASE = TURSO_URL.replace(/\/+$/, "");

// Turso's v2/pipeline arg format: integer/text values are JSON STRINGS;
// float values are JSON NUMBERS. See https://docs.turso.tech/sdk/http/quickstart
function typedArg(value) {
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

async function tursoPipeline(stmts) {
  const requests = [
    ...stmts.map(({ sql, args }) => ({
      type: "execute",
      stmt: { sql, args: (args || []).map(typedArg) },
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
    throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
  }
    const data = await res.json();
  const bad = data.results.find((r) => r.type === "error");
  if (bad) throw new Error("Turso SQL: " + bad.error.message);
  return data;
}

// ---------------------------------------------------------------------------
// Map a raw UKMTO incident to the fields the map consumes.
// ---------------------------------------------------------------------------
function mapIncident(inc) {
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
    // data-lng / data-lat attributes on map markers
    dataLng: inc.locationLongitude,
    dataLat: inc.locationLatitude,
    otherDetails: inc.otherDetails,
  };
}

// ---------------------------------------------------------------------------
// Create table, fetch existing rows for comparison, translate only changes,
// and upsert in chunks.
// ---------------------------------------------------------------------------
async function saveToDb(incidents) {
  // 1. Ensure table exists
  await tursoPipeline([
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

  // 2. Fetch existing records from Turso to compare against
  let existingMap = new Map();
  try {
    const res = await tursoPipeline([
      {
        sql:
          `SELECT incidentNumber, incidentTypeName, otherDetails, incidentTypeNameId, otherDetailsId FROM ukmto_events`,
      },
    ]);
    const rows = res.results?.[0]?.response?.result?.rows || [];
    for (const row of rows) {
      const incNum = row[0]?.value;
      if (incNum !== undefined && incNum !== null) {
        existingMap.set(Number(incNum), {
          incidentTypeName: row[1]?.value ?? null,
          otherDetails: row[2]?.value ?? null,
          incidentTypeNameId: row[3]?.value ?? null,
          otherDetailsId: row[4]?.value ?? null,
        });
      }
    }
  } catch (err) {
    console.log(
      "Could not fetch existing rows, proceeding with full sync:",
      err,
    );
  }

  const insertStmts = [];
  let translatedCount = 0;
  let skippedCount = 0;

  for (const inc of incidents) {
    const existing = existingMap.get(inc.incidentNumber);

    let nameId;
    let detailsId;

    // Check if record already exists and text content hasn't changed
    if (
      existing &&
      existing.incidentTypeName === inc.incidentTypeName &&
      existing.otherDetails === inc.otherDetails
    ) {
      // Content is identical! Reuse existing translations and skip inserting.
      nameId = existing.incidentTypeNameId;
      detailsId = existing.otherDetailsId;
      skippedCount++;
      continue;
    }

    // If it's new or text changed, translate the text
    try {
      nameId = inc.incidentTypeName
        ? await translateToId(inc.incidentTypeName)
        : inc.incidentTypeName;
      detailsId = inc.otherDetails
        ? await translateToId(inc.otherDetails)
        : inc.otherDetails;
      translatedCount++;
    } catch (err) {
      console.error("Translation failed for incident", inc.incidentNumber, err);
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

  // 3. Send inserts in chunks of 10 to avoid payload size/timeout limits
  if (insertStmts.length > 0) {
    const CHUNK_SIZE = 10;
    for (let i = 0; i < insertStmts.length; i += CHUNK_SIZE) {
      const chunk = insertStmts.slice(i, i + CHUNK_SIZE);
      await tursoPipeline([...chunk]);
    }
  }

  console.log(
    `Sync complete. Total incoming: ${incidents.length} | Skipped (unchanged): ${skippedCount} | Translated & Updated: ${translatedCount}`,
  );
}

export default async function handler() {
  await fetchAndPopulate(Url, HeaderS, UkmtoData);
}

function fetchAndPopulate(url, headerS, constData) {
  fetchQueue = fetchQueue.then(async () => {
    try {
      const response = await fetch(url, { method: "GET", headers: headerS });
      if (!response.ok) {
        throw new Error(`UKMTO HTTP ${response.status}`);
      }

      const raw = await response.json();
      const mapped = Array.isArray(raw) ? raw.map(mapIncident) : [];

      console.log(`Fetched ${mapped.length} UKMTO incidents.`);

      // Persist (create table + smart check & translate + upsert)
      await saveToDb(mapped);

      constData.parent = mapped;
      constData.temp = [...mapped];
    } catch (error) {
      console.error("UKMTO fetch failed:", error);
    }
  });
  return fetchQueue;
}

export { mapIncident, UkmtoData };
