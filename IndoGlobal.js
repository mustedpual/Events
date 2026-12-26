// ---------------------------------------------------------------------------
// GLOBAL producer — Indonesia
// Fix: Groq TPM 413 handled by char-budgeted corpus + retry on overflow
// ---------------------------------------------------------------------------

const SIGNIFICANCE_QUERY = "Indonesia diplomatik";
const DAILY_SCRAPE_BUDGET = 14;
const DEFAULT_LOCATION = "Jakarta";
const JAKARTA_FALLBACK = { lat: -6.2088, lng: 106.8456 };
const CRIME_ENUM = ["Pencurian", "Pembunuhan", "Aktivitas Illegal", "Info"];

// Groq on-demand tier: 8000 TPM. Leave room for system prompt + response.
// Safe budgets (chars ≈ tokens × 4 for Indonesian/English mix).
const PER_DOC_CHARS = 1800;
const TOTAL_CHARS = 10000;
const MIN_TOTAL_CHARS = 3000;

const BLOCKLIST = [
  "kompas1.net",
  "kompas2.net",
  "kompas3.net",
  "tribunnews.co.id/berita-hoaks",
  "viva.co.id/berita/hoax",
];

const SOCIAL_BLOCKLIST = [
  "instagram.com",
  "facebook.com",
  "fb.watch",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "threads.net",
  "youtube.com",
  "youtu.be",
  "linkedin.com",
  "reddit.com",
  "pinterest.com",
  "snapchat.com",
];

const LOCAL_COORDS = {
  "jakarta": [-6.2088, 106.8456],
  "surabaya": [-7.2575, 112.7521],
  "bandung": [-6.9175, 107.6191],
  "medan": [3.5952, 98.6722],
  "semarang": [-6.9667, 110.4167],
  "makassar": [-5.1477, 119.4327],
  "denpasar": [-8.6705, 115.2126],
  "nusa dua": [-8.7963, 115.2280],
  "natuna": [3.9333, 108.2333],
  "jayapura": [-2.5337, 140.7181],
  "yogyakarta": [-7.7956, 110.3695],
  "palembang": [-2.9761, 104.7754],
  "balikpapan": [-1.2379, 116.8529],
  "batam": [1.1301, 104.0529],
  "manado": [1.4748, 124.8421],
  "beijing": [39.9042, 116.4074],
  "shanghai": [31.2304, 121.4737],
  "tokyo": [35.6762, 139.6503],
  "seoul": [37.5665, 126.9780],
  "washington": [38.9072, -77.0369],
  "new york": [40.7128, -74.0060],
  "london": [51.5074, -0.1278],
  "geneva": [46.2044, 6.1432],
  "paris": [48.8566, 2.3522],
  "moscow": [55.7558, 37.6173],
  "canberra": [-35.2809, 149.1300],
  "sydney": [-33.8688, 151.2093],
  "singapore": [1.3521, 103.8198],
  "kuala lumpur": [3.1390, 101.6869],
  "bangkok": [13.7563, 100.5018],
  "manila": [14.5995, 120.9842],
  "hanoi": [21.0285, 105.8542],
  "new delhi": [28.6139, 77.2090],
  "dubai": [25.2048, 55.2708],
  "abu dhabi": [24.4539, 54.3773],
  "riyadh": [24.7136, 46.6753],
  "kyiv": [50.4501, 30.5234],
  "kiev": [50.4501, 30.5234],
};

// ---------------------------------------------------------------------------
function log(tag, msg) {
  console.log(`[${tag}] ${msg}`);
}
function warn(tag, msg) {
  console.warn(`[${tag}] ${msg}`);
}
function clean(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

function todayDDMMYYYY() {
  const d = new Date();
  return `${String(d.getUTCDate()).padStart(2, "0")}-${
    String(d.getUTCMonth() + 1).padStart(2, "0")
  }-${d.getUTCFullYear()}`;
}

function isBlocked(url) {
  const u = String(url);
  return BLOCKLIST.some((b) => u.includes(b));
}
function isSocial(url) {
  const u = String(url).toLowerCase();
  return SOCIAL_BLOCKLIST.some((b) => u.includes(b));
}
function isUsable(url) {
  return !isBlocked(url) && !isSocial(url);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function toRefObject(entry) {
  if (!entry) return null;
  if (typeof entry === "string") return { url: entry, icon_url: "" };
  if (typeof entry === "object" && typeof entry.url === "string") {
    return { url: entry.url, icon_url: "" };
  }
  return null;
}

function normalizeRefs(list) {
  return (Array.isArray(list) ? list : [])
    .map(toRefObject)
    .filter((r) => r && r.url && isUsable(r.url));
}

// ---------------------------------------------------------------------------
function getEnv() {
  const env = {
    FIRECRAWL_KEY: Deno.env.get("FIRECRAWL_API_KEY"),
    GROQ_KEY: Deno.env.get("GROQ_API_KEY"),
    UPSTASH_BASE: Deno.env.get("UPSTASH_BASE_URL"),
    UPSTASH_AUTH: Deno.env.get("UPSTASH_AUTH"),
  };
  const missing = Object.entries(env).filter(([, v]) => !v).map(([k]) => k);
  return { env, missing };
}

async function upstashCmd(env, path, body) {
  const res = await fetch(`${env.UPSTASH_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: env.UPSTASH_AUTH,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Upstash ${res.status}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function getExistingFeatures(env) {
  const res = await fetch(`${env.UPSTASH_BASE}/json.get/mapEvent/$.features`, {
    headers: { Authorization: env.UPSTASH_AUTH },
  });
  if (!res.ok) return [];
  const body = await res.json();
  if (!body.result) return [];
  try {
    const parsed = JSON.parse(body.result);
    return Array.isArray(parsed) ? parsed.flat(Infinity) : [];
  } catch {
    return [];
  }
}

async function selfHeal(env) {
  const features = await getExistingFeatures(env);
  log("heal", `loaded ${features.length} feature(s)`);
  let dropped = 0, migrated = 0;
  const kept = [];
  for (const f of features) {
    const c = f?.geometry?.coordinates;
    const loc = f?.properties?.location;
    const okCoords = Array.isArray(c) && c.length === 2 &&
      Number.isFinite(Number(c[0])) && Number.isFinite(Number(c[1]));
    const okLoc = typeof loc === "string" && loc.trim().length > 0;
    if (!okCoords || !okLoc) {
      dropped++;
      continue;
    }
    const before = f.properties.references;
    const after = normalizeRefs(before);
    if (JSON.stringify(before) !== JSON.stringify(after)) migrated++;
    f.properties.references = after;
    kept.push(f);
  }
  if (dropped > 0 || migrated > 0) {
    await upstashCmd(env, "/json.set/mapEvent/$.features", kept);
    log(
      "heal",
      `wrote back: kept=${kept.length} dropped=${dropped} migrated=${migrated}`,
    );
  } else {
    log("heal", "nothing to heal");
  }
  return { kept: kept.length, dropped, migrated };
}

// ---------------------------------------------------------------------------
async function firecrawlSearch(env, query) {
  log("firecrawl", `search: ${query}`);
  const res = await fetch("https://api.firecrawl.dev/v1/search", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.FIRECRAWL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, limit: 10, tbs: "qdr:d" }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Firecrawl search ${res.status}: ${text.slice(0, 300)}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Firecrawl non-JSON: ${text.slice(0, 300)}`);
  }
  const raw = json.data || [];
  const filtered = raw.filter((r) => isUsable(r.url));
  log("firecrawl", `got ${raw.length} item(s), usable ${filtered.length}`);
  return filtered;
}

async function firecrawlScrape(env, url) {
  const res = await fetch("https://api.firecrawl.dev/v1/scrape", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.FIRECRAWL_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ url, formats: ["markdown"] }),
  });
  if (!res.ok) {
    warn("firecrawl", `scrape ${res.status} for ${url}`);
    return null;
  }
  const json = await res.json();
  return json?.data?.markdown ?? null;
}

async function scrapeSiblings(env, siblings, budget) {
  const out = [];
  for (const s of siblings) {
    if (out.length >= budget) break;
    const md = await firecrawlScrape(env, s.url);
    if (md) out.push({ url: s.url, markdown: md });
  }
  log("scrape", `scraped ${out.length} sibling(s)`);
  return out;
}

// ---------------------------------------------------------------------------
// Groq
// ---------------------------------------------------------------------------
async function groqChat(env, tag, body) {
  log("groq", `${tag}: sending`);
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GROQ_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    warn("groq", `${tag}: HTTP ${res.status} — ${text.slice(0, 300)}`);
    const err = new Error(`Groq ${tag} ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Groq ${tag} non-JSON: ${text.slice(0, 300)}`);
  }
  const content = json?.choices?.[0]?.message?.content;
  if (!content) throw new Error(`Groq ${tag}: no content in response`);
  log("groq", `${tag}: got ${content.length} chars`);
  return content;
}

async function rankAnchor(env, candidates) {
  // Rank only needs titles + snippets — tiny payload, no TPM risk
  const list = candidates
    .map((c, i) =>
      `${i + 1}. ${clean(c.title)} — ${clean(c.description).slice(0, 140)}`
    )
    .join("\n");

  const content = await groqChat(env, "rank", {
    model: "openai/gpt-oss-120b",
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "rank_result",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["index", "reason"],
          properties: {
            index: { type: "integer" },
            reason: { type: "string" },
          },
        },
      },
    },
    messages: [
      {
        role: "system",
        content: `You rank Indonesian foreign-affairs news for a news map.

Pick the single item that represents REAL NEWS — an event covered by a news outlet.
Prefer: diplomacy, treaties, defense, summits, ASEAN, bilateral talks, trade deals,
sanctions, regional security (South China Sea, Natuna), migration, multilateral.
Reject: personal social media, opinion pieces, ceremonies, cultural events, sports.
Also reject items that are NOT about Indonesia or Indonesia's external relations.
Return JSON only: {"index": <1-based number>, "reason": "<short>"}`,
      },
      { role: "user", content: `Candidates:\n\n${list}` },
    ],
  });
  const parsed = JSON.parse(content);
  const idx =
    Math.max(1, Math.min(candidates.length, Number(parsed.index) || 1)) - 1;
  return candidates[idx];
}

// ---------------------------------------------------------------------------
// Corpus builder — hard char budget so we never exceed Groq TPM
// ---------------------------------------------------------------------------
function buildCorpus(docs, totalBudget = TOTAL_CHARS, perDoc = PER_DOC_CHARS) {
  let remaining = totalBudget;
  const parts = [];
  for (let i = 0; i < docs.length; i++) {
    if (remaining <= 200) break;
    const sliceLen = Math.min(perDoc, remaining);
    const sliced = docs[i].markdown.slice(0, sliceLen);
    parts.push(`--- SOURCE ${i + 1}: ${docs[i].url} ---\n${sliced}`);
    remaining -= sliceLen + 60; // approximate header overhead
  }
  return parts.join("\n\n");
}

async function extractOnce(env, anchorTitle, corpus) {
  const content = await groqChat(env, "extract", {
    model: "openai/gpt-oss-120b",
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "global_event",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["title", "crime", "location", "paragraph", "references"],
          properties: {
            title: { type: "string" },
            crime: { type: "string", enum: CRIME_ENUM },
            location: { type: "string" },
            paragraph: { type: "string" },
            references: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    messages: [
      {
        role: "system",
        content:
          `You extract a single Indonesian foreign-affairs news record from multiple scraped sources.

"crime" — choose from the enum:
- "Pencurian" for theft/robbery of state assets
- "Pembunuhan" for homicide/killing tied to the story
- "Aktivitas Illegal" for smuggling, trafficking, sanctions evasion, illegal fishing
- "Info" for diplomacy, defense pacts, trade, ASEAN, summits (most common)

"location" — MANDATORY, never empty. Return a CITY NAME ONLY.
- Bad: "President University, West Java"
- Good: "Jakarta" or "Bandung" or "Beijing" or "Nusa Dua, Bali"
Priority:
1. City where the event occurred (e.g. "Beijing", "Kyiv", "Natuna")
2. City if bilateral meeting held in Indonesia (e.g. "Jakarta", "Nusa Dua, Bali")
3. If no place implied, use "Jakarta"
NEVER return empty. NEVER invent a place not implied by the text.

"references" — array of source URLs (plain strings). Only real news outlet URLs.`,
      },
      { role: "user", content: `Anchor title: ${anchorTitle}\n\n${corpus}` },
    ],
  });
  return JSON.parse(content);
}

async function extract(env, anchorTitle, docs) {
  let budget = TOTAL_CHARS;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const corpus = buildCorpus(docs, budget);
    log("extract", `attempt ${attempt}: corpus ${corpus.length} chars`);
    try {
      const fields = await extractOnce(env, anchorTitle, corpus);
      if (!clean(fields.location)) fields.location = DEFAULT_LOCATION;
      fields.references = normalizeRefs(fields.references);
      return fields;
    } catch (e) {
      const isOverflow = e.status === 413 ||
        (e.body && e.body.includes("rate_limit_exceeded") &&
          e.body.includes("tokens"));
      if (isOverflow && budget > MIN_TOTAL_CHARS) {
        budget = Math.floor(budget * 0.55);
        warn("extract", `overflow — retrying with budget ${budget}`);
        await sleep(1500);
        continue;
      }
      throw e;
    }
  }
  throw new Error("extract: exhausted retries after TPM overflow");
}

// ---------------------------------------------------------------------------
// Geocode
// ---------------------------------------------------------------------------
function localLookup(place) {
  const key = clean(place).toLowerCase()
    .replace(/,\s*indonesia$/i, "")
    .replace(/,\s*(west|east|central|north|south)\s+java$/i, "")
    .replace(/,\s*bali$/i, "").replace(/,\s*papua$/i, "")
    .replace(/,\s*kepulauan\s+riau$/i, "").trim();
  if (LOCAL_COORDS[key]) return LOCAL_COORDS[key];
  const first = key.split(",")[0].trim();
  if (LOCAL_COORDS[first]) return LOCAL_COORDS[first];
  return null;
}

async function geocodeOpenMeteo(place) {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${
    encodeURIComponent(place)
  }&count=1&language=en&format=json`;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json();
    if (!json?.results?.length) return null;
    const r = json.results[0];
    if (!Number.isFinite(r.latitude) || !Number.isFinite(r.longitude)) {
      return null;
    }
    return { lat: r.latitude, lng: r.longitude };
  } catch {
    return null;
  }
}

async function geocode(place) {
  if (!place) return null;
  const cleaned = clean(place);
  log("geocode", `resolving "${cleaned}"`);

  const local = localLookup(cleaned);
  if (local) {
    log("geocode", `local hit`);
    return { lat: local[0], lng: local[1] };
  }

  let g = await geocodeOpenMeteo(cleaned);
  if (g) {
    log("geocode", `open-meteo: [${g.lng}, ${g.lat}]`);
    return g;
  }

  const simplified = cleaned.split(",").slice(-2).join(", ").trim();
  if (simplified && simplified !== cleaned) {
    await sleep(300);
    g = await geocodeOpenMeteo(simplified);
    if (g) {
      log("geocode", `open-meteo simplified`);
      return g;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
export default async function handler() {
  log("boot", "handler start");

  const { env, missing } = getEnv();
  if (missing.length) {
    return new Response(
      JSON.stringify({ success: false, reason: "missing_env", missing }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    const heal = await selfHeal(env);
    const date = todayDDMMYYYY();

    const candidates = await firecrawlSearch(env, SIGNIFICANCE_QUERY);
    if (candidates.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          reason: "no_candidates",
          healed: heal,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    const anchor = await rankAnchor(env, candidates);
    log("main", `anchor: ${anchor.title}`);

    const existing = await getExistingFeatures(env);
    const words = (s) =>
      new Set(clean(s).toLowerCase().split(/\W+/).filter((w) => w.length > 3));
    const a = words(anchor.title);
    const dup = existing.some((f) => {
      const t = f?.properties?.title;
      if (!t) return false;
      const b = words(t);
      let hit = 0;
      for (const w of a) if (b.has(w)) hit++;
      return hit / Math.max(1, a.size) > 0.6;
    });
    if (dup) {
      return new Response(
        JSON.stringify({
          success: false,
          reason: "duplicate",
          anchor: anchor.title,
          healed: heal,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    const siblings = (await firecrawlSearch(env, anchor.title))
      .filter((s) => s.url !== anchor.url);
    if (siblings.length === 0) {
      return new Response(
        JSON.stringify({ success: false, reason: "no_siblings", healed: heal }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    const docs = await scrapeSiblings(env, siblings, DAILY_SCRAPE_BUDGET);
    if (docs.length === 0) {
      return new Response(
        JSON.stringify({ success: false, reason: "no_docs", healed: heal }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    const fields = await extract(env, anchor.title, docs);
    log(
      "main",
      `extracted location="${fields.location}" crime="${fields.crime}"`,
    );

    let geo = await geocode(clean(fields.location));
    if (!geo) {
      log("geocode", "using Jakarta fallback");
      geo = JAKARTA_FALLBACK;
      fields.location = DEFAULT_LOCATION;
    }

    const feature = {
      type: "Feature",
      properties: {
        crime: fields.crime,
        title: fields.title,
        thumbnail: "",
        date,
        location: fields.location,
        paragraph: fields.paragraph,
        channel: [],
        references: fields.references,
      },
      geometry: { type: "Point", coordinates: [geo.lng, geo.lat] },
    };

    await upstashCmd(env, "/json.arrappend/mapEvent/$.features", feature);
    log("main", "stored");

    return new Response(
      JSON.stringify(
        {
          success: true,
          anchor: anchor.title,
          scraped: docs.length,
          feature,
          healed: heal,
        },
        null,
        2,
      ),
      { headers: { "Content-Type": "application/json" } },
    );
  } catch (err) {
    warn("fatal", `${err.name}: ${err.message}`);
    return new Response(
      JSON.stringify(
        {
          success: false,
          reason: "exception",
          name: err.name,
          message: err.message,
          stack: (err.stack ?? "").split("\n").slice(0, 5),
        },
        null,
        2,
      ),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}
