// ---------------------------------------------------------------------------
// EASA Conflict Zone Information Bulletins (CZIB) -> JSON -> Turso (Val Town)
// ---------------------------------------------------------------------------
import { DOMParser } from "npm:linkedom";

const MAIN_URL = "https://www.easa.europa.eu/en/domains/air-operations/czibs";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "text/html,application/json,text/plain,*/*",
};

const dom = new DOMParser();

function clean(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function isDetailHref(h) {
  if (!h) return false;
  if (!h.includes("/czibs/")) return false;
  if (/czibs\/(information|map|export|feed)/.test(h)) return false;
  return true;
}

async function listActiveRows() {
  const res = await fetch(MAIN_URL, { headers: HEADERS });
  if (!res.ok) throw new Error(`overview HTTP ${res.status}`);
  const html = await res.text();
  const doc = dom.parseFromString(html, "text/html");

  const rows = doc.querySelectorAll(
    "#status-div-classeasa-status-field-status-active--div-classeasa-status-field-status-active-field-itemdiv-classcz-status-cz-status-activeactivedivdivdiv tbody tr",
  );
  const active = [];

  for (const row of rows) {
    const link = Array.from(row.querySelectorAll("a")).find((a) =>
      isDetailHref(a.getAttribute("href"))
    );

    if (!link) continue;

    const detailUrl = new URL(link.getAttribute("href"), MAIN_URL).href;
    const dateStart = clean(
      row.querySelector(
        "td.views-field.views-field-field-easa-conflict-zone-up-date",
      )?.textContent,
    );
    const dateEnd = clean(
      row.querySelector(
        "td.views-field.views-field-field-easa-conflict-zone-until",
      )?.textContent,
    );

    active.push({ detailUrl, dateStart, dateEnd });
  }
  return active;
}

async function scrapeDetail(item) {
  try {
    const res = await fetch(item.detailUrl, { headers: HEADERS });
    if (!res.ok) {
      console.error(`detail HTTP ${res.status}: ${item.detailUrl}`);
      return null;
    }
    const html = await res.text();
    const doc = dom.parseFromString(html, "text/html");

    const fieldValue = (selector) =>
      clean(doc.querySelector(selector)?.textContent);

    const czibNumber =
      fieldValue(".field--name-field-easa-czib-number .field__items div") ||
      fieldValue(".field-name-field-easa-czib-number .field-items div") ||
      fieldValue(".field-name-field-easa-czib-number div div");

    const publicator = fieldValue(".czib_ref_publications .field__items div") ||
      fieldValue(".czib_ref_publications .field-items div") ||
      fieldValue(".czib_ref_publications div div div");

    const airspace = fieldValue(
      ".field--name-field-easa-cz-aff-air .field__items div",
    ) || fieldValue(
      ".field-name-field-easa-cz-aff-air .field-items div",
    );

    const description = fieldValue(
      ".field--name-field-easa-cz-description .field__items div",
    ) || fieldValue(
      ".field-name-field-easa-cz-description .field-items div",
    );

    const recommendation = fieldValue(
      ".field--name-field-easa-cz-recommendations .field__items div",
    ) || fieldValue(
      ".field-name-field-easa-cz-recommendations .field-items div",
    );

    const csvHref =
      doc.querySelector('a[href*="conflict-zone-node-export"]')?.getAttribute(
        "href",
      ) || "";
    const nid = (csvHref.match(/(\d+)\/?$/) || [])[1] || null;

    let coordinate = null;
    if (nid) {
      try {
        const apiRes = await fetch(
          `https://www.easa.europa.eu/en/api/maps/czib-node/${nid}`,
          { headers: HEADERS },
        );
        if (apiRes.ok) coordinate = await apiRes.json();
      } catch (err) {
        console.error("Coordinate fetch failed for", item.detailUrl, err);
      }
    }

    return {
      nid,
      czibNumber,
      publicator,
      airspace,
      description,
      recommendation,
      coordinate,
    };
  } catch (err) {
    console.error(`Failed parsing detail page ${item.detailUrl}:`, err.message);
    return null;
  }
}

function buildRecord(item, detail) {
  if (!detail) return null;
  return {
    nid: detail.nid || null,
    status: "Active",
    czibNumber: detail.czibNumber || null,
    dateStart: item.dateStart || null,
    dateEnd: item.dateEnd || null,
    airspace: detail.airspace || null,
    publicator: detail.publicator || null,
    description: detail.description || null,
    recommendation: detail.recommendation || null,
    coordinate: detail.coordinate,
    detailUrl: item.detailUrl,
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (i < items.length) {
        const idx = i++;
        results[idx] = await fn(items[idx], idx);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

const TURSO_BASE = (Deno.env.get("TURSO_URL") || "").replace(/\/+$/, "");
const TURSO_AUTH_TOKEN = Deno.env.get("TURSO_AUTH_TOKEN");

if (!TURSO_BASE || !TURSO_AUTH_TOKEN) {
  throw new Error(
    "Missing TURSO_URL / TURSO_AUTH_TOKEN env vars in Val Town secrets",
  );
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
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  const num = Number(value);
  if (isNaN(num)) return { type: "null", value: null };
  return { type: "float", value: num };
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
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
  const bad = data.results.find((r) => r.type === "error");
  if (bad) throw new Error("Turso SQL: " + bad.error.message);
  return data;
}

async function saveToDb(records) {
  await tursoPipeline([
    {
      sql: `CREATE TABLE IF NOT EXISTS easa_czibs (
                nid TEXT PRIMARY KEY,
                status TEXT,
                czib_number TEXT,
                date_start TEXT,
                date_end TEXT,
                airspace TEXT,
                publicator TEXT, 
                description TEXT, 
                recommendation TEXT,
                latitude REAL NULL, 
                longitude REAL NULL,
                detail_url TEXT
            )`,
    },
  ]);

  const insertStmts = records.map((r) => ({
    sql: `INSERT OR REPLACE INTO easa_czibs
          (nid, status, czib_number, date_start, date_end, airspace,
           publicator, description, recommendation,
           latitude, longitude, detail_url)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      typedArg(r.nid || crypto.randomUUID()),
      typedArg(r.status),
      typedArg(r.czibNumber),
      typedArg(r.dateStart),
      typedArg(r.dateEnd),
      typedArg(r.airspace),
      typedArg(r.publicator ?? ""),
      typedArg(r.description ?? ""),
      typedArg(r.recommendation ?? ""),
      typedFloat(r.coordinate ? r.coordinate.lat : null),
      typedFloat(r.coordinate ? r.coordinate.lng : null),
      typedArg(r.detailUrl),
    ],
  }));

  await tursoPipeline(insertStmts);
}

export default async function handler() {
  try {
    const rows = await listActiveRows();
    console.log(`Found ${rows.length} active CZIB(s).`);

    const details = await mapLimit(rows, 4, (item) => scrapeDetail(item));

    const records = [];
    for (let i = 0; i < details.length; i++) {
      const rec = buildRecord(rows[i], details[i]);
      if (rec) records.push(rec);
    }

    await saveToDb(records);
    console.log(`Successfully synced ${records.length} CZIB(s) to Turso.`);
    return JSON.stringify(records, null, 2);
  } catch (err) {
    console.error("CRITICAL ERROR in handler:", err.message, err.stack);
    throw err;
  }
}
