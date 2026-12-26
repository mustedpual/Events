// ---------------------------------------------------------------------------
// DOMESTIC producer — Indonesia
// Theme: GOVERNMENT TO PEOPLE. What the Indonesian government does that
// affects ordinary citizens today — policy, subsidies, prices, public
// services, law enforcement, governance.
//
// NOT foreign policy / diplomacy (that belongs to the GLOBAL producer).
//
// Structural: logging, env validation, Response returns, top-level try/catch,
// Groq TPM-413 retry, parallel scrapes with timeouts, social + foreign
// filters, local geocode table + open-meteo fallback, category diversity.
// ---------------------------------------------------------------------------

// --- Query configuration ---------------------------------------------------
// All people-facing government themes. Run in parallel, merged, deduped.
const DOMESTIC_QUERIES = [
  "Indonesia kebijakan pemerintah dampak rakyat hari ini",
  "Indonesia subsidi harga pangan bansos pelayanan publik",
];

const DAILY_SCRAPE_BUDGET = 14;
const SCRAPE_CONCURRENCY = 5;
const DEFAULT_LOCATION = "Jakarta";
const JAKARTA_FALLBACK = { lat: -6.2088, lng: 106.8456 };

// Domestic tag set — no "Bencana". Disasters fall under "Info" only when
// the story is really about the government's response to them.
const CRIME_ENUM = [
  "Pencurian",
  "Pembunuhan",
  "Aktivitas Illegal",
  "Info",
];

// Groq on-demand tier: 8000 TPM. Leave room for system + response.
const PER_DOC_CHARS = 1800;
const TOTAL_CHARS = 10000;
const MIN_TOTAL_CHARS = 3000;

const FETCH_TIMEOUT_MS = 20000;

// --- Filters ---------------------------------------------------------------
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

// Drop foreign-affairs items before ranking — those belong to GLOBAL.
const FOREIGN_REJECT = [
  "diplomatik",
  "diplomasi",
  "asean",
  "bilateral",
  "multilateral",
  "kedutaan",
  "duta besar",
  "menlu",
  "kemenlu",
  "perjanjian",
  "traktat",
  "sanksi",
  "natuna",
  "laut china selatan",
  "kunjungan kenegaraan",
  "pbb",
  "g20",
  "brics",
  "bertemu presiden",
  "presiden bertemu",
];

// --- Local coordinate table ------------------------------------------------
const LOCAL_COORDS = {
  "jakarta": [-6.2088, 106.8456],
  "surabaya": [-7.2575, 112.7521],
  "bandung": [-6.9175, 107.6191],
  "medan": [3.5952, 98.6722],
  "semarang": [-6.9667, 110.4167],
  "makassar": [-5.1477, 119.4327],
  "denpasar": [-8.6705, 115.2126],
  "nusa dua": [-8.7963, 115.2280],
  "jayapura": [-2.5337, 140.7181],
  "yogyakarta": [-7.7956, 110.3695],
  "palembang": [-2.9761, 104.7754],
  "balikpapan": [-1.2379, 116.8529],
  "batam": [1.1301, 104.0529],
  "manado": [1.4748, 124.8421],
  "pontianak": [-0.0263, 109.3425],
  "banjarmasin": [-3.3186, 114.5944],
  "samarinda": [-0.5017, 117.1536],
  "padang": [-0.9471, 100.4172],
  "pekanbaru": [0.5071, 101.4478],
  "banda aceh": [5.5483, 95.3238],
  "ambon": [-3.6954, 128.1814],
  "kupang": [-10.1772, 123.6070],
  "mataram": [-8.5833, 116.1167],
  "serang": [-6.1100, 106.1503],
  "bogor": [-6.5971, 106.8060],
  "depok": [-6.4025, 106.7942],
  "tangerang": [-6.1783, 106.6319],
  "bekasi": [-6.2383, 106.9756],
  "malang": [-7.9666, 112.6326],
  "solo": [-7.5755, 110.8243],
  "surakarta": [-7.5755, 110.8243],
  "cirebon": [-6.7320, 108.5523],
  "kediri": [-7.8480, 112.0178],
  "jambi": [-1.6101, 103.6131],
  "bengkulu": [-3.8004, 102.2655],
  "bandar lampung": [-5.3971, 105.2668],
  "gorontalo": [0.5435, 123.0568],
  "kendari": [-3.9985, 122.5127],
  "palu": [-0.8917, 119.8707],
  "ternate": [0.7906, 127.3833],
  "merauke": [-8.4932, 140.4018],
  "timika": [-4.5470, 136.8871],
  "sorong": [-0.8833, 131.2500],
  "manokwari": [-0.8615, 134.0620],
};

// ---------------------------------------------------------------------------
// Small utilities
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
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
function looksForeign(title, description) {
  const hay = `${clean(title)} ${clean(description)}`.toLowerCase();
  return FOREIGN_REJECT.some((k) => hay.includes(k));
}

function fetchT(url, opts = {}, ms = FETCH_TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  return fetch(url, { ...opts, signal: ac.signal })
    .finally(() => clearTimeout(t));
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

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length).fill(null);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        try {
          out[i] = await fn(items[i], i);
        } catch (e) {
          warn("mapLimit", `item ${i} threw: ${e?.message ?? e}`);
          out[i] = null;
        }
      }
    },
  );
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------------------
// Env + Upstash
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
  const res = await fetchT(`${env.UPSTASH_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: env.UPSTASH_AUTH,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Upstash ${res.status}: ${text.slice(0, 200)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function getExistingFeatures(env) {
  const res = await fetchT(
    `${env.UPSTASH_BASE}/json.get/mapEvent/$.features`,
    { headers: { Authorization: env.UPSTASH_AUTH } },
  );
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

// ---------------------------------------------------------------------------
// selfHeal
// ---------------------------------------------------------------------------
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
    try {
      await upstashCmd(env, "/json.set/mapEvent/$.features", kept);
      log(
        "heal",
        `wrote back: kept=${kept.length} dropped=${dropped} migrated=${migrated}`,
      );
    } catch (e) {
      warn("heal", `write-back failed: ${e.message}`);
    }
  } else {
    log("heal", "nothing to heal");
  }

  try {
    await upstashCmd(env, "/del/state:domestic");
  } catch { /* ignore */ }

  return { kept: kept.length, dropped, migrated };
}

// ---------------------------------------------------------------------------
// Firecrawl
// ---------------------------------------------------------------------------
async function firecrawlSearch(env, query) {
  log("firecrawl", `search: ${query}`);
  const res = await fetchT("https://api.firecrawl.dev/v2/search", {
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
  const raw = json.data?.web || [];
  const usable = raw.filter((r) => isUsable(r.url));
  log("firecrawl", `got ${raw.length} item(s), usable ${usable.length}`);
  return usable;
}

async function searchDomestic(env) {
  const batches = await Promise.all(
    DOMESTIC_QUERIES.map((q) =>
      firecrawlSearch(env, q).catch((e) => {
        warn("search", `query failed: ${e.message}`);
        return [];
      })
    ),
  );
  const seen = new Set();
  const merged = [];
  for (const batch of batches) {
    for (const r of batch) {
      if (!r?.url || seen.has(r.url)) continue;
      seen.add(r.url);
      merged.push(r);
    }
  }
  const before = merged.length;
  const domestic = merged.filter((r) => !looksForeign(r.title, r.description));
  log(
    "search",
    `merged ${before} -> ${domestic.length} domestic (dropped ${
      before - domestic.length
    } foreign-affairs)`,
  );
  return domestic;
}

async function firecrawlScrape(env, url) {
  try {
    const res = await fetchT("https://api.firecrawl.dev/v2/scrape", {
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
  } catch (e) {
    warn("firecrawl", `scrape threw for ${url}: ${e?.message ?? e}`);
    return null;
  }
}

async function scrapeSiblings(env, siblings, budget) {
  const picks = siblings.slice(0, budget);
  if (picks.length === 0) return [];

  const results = await mapLimit(picks, SCRAPE_CONCURRENCY, async (s) => {
    const md = await firecrawlScrape(env, s.url);
    return md ? { url: s.url, markdown: md } : null;
  });

  const out = results.filter(Boolean);
  log("scrape", `scraped ${out.length}/${picks.length} sibling(s)`);
  return out;
}

// ---------------------------------------------------------------------------
// Groq
// ---------------------------------------------------------------------------
async function groqChat(env, tag, body) {
  log("groq", `${tag}: sending`);
  const res = await fetchT("https://api.groq.com/openai/v1/chat/completions", {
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

// ---------------------------------------------------------------------------
// Category diversity — avoid repeating the same tag too many days running.
// ---------------------------------------------------------------------------
function dominantCrime(features, window = 7) {
  const recent = features.slice(-window);
  const counts = {};
  for (const f of recent) {
    const c = f?.properties?.crime;
    if (c) counts[c] = (counts[c] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return sorted[0]?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// Rank — government-to-people, rejects diplomacy / foreign affairs.
// Returns the chosen candidate, or null when nothing qualifies.
// ---------------------------------------------------------------------------
async function rankAnchor(env, candidates, avoidCrime) {
  const list = candidates
    .map((c, i) =>
      `${i + 1}. ${clean(c.title)} — ${clean(c.description).slice(0, 140)}`
    )
    .join("\n");

  const avoidLine = avoidCrime
    ? `\nRecent days have been dominated by "${avoidCrime}" stories. If a candidate
of another category is comparably significant, prefer it. Only pick another
"${avoidCrime}" if it is clearly the most important story of the day.`
    : "";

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
        content:
          `You rank Indonesian DOMESTIC news about GOVERNMENT ACTION TOWARD ITS OWN
PEOPLE — the interface between the state and ordinary citizens.

Pick the single story that matters MOST to ordinary Indonesians TODAY — the
story a Jakarta office worker, a Surabaya shopkeeper, or a Makassar student
would care about.

PICK stories about:
- Government policy affecting daily life: fuel, food, taxes, wages, health,
  education, subsidies, social assistance (bansos, PKH, BLT)
- Public services and infrastructure: transport, roads, electricity, water,
  healthcare, permits, civil registry
- Law enforcement and regulation touching citizens: police actions, court
  rulings, anti-corruption cases involving public funds
- Governance failures: mismanagement, abuse of office, regional government
  scandal, misuse of public money
- Central or regional government decisions with clear public impact
- Government response to disasters or crises affecting citizens

REJECT stories that are:
- Diplomacy, foreign policy, embassies, treaties, summits, ASEAN, bilateral
  talks, defense pacts, sanctions, South China Sea (those belong to a
  separate GLOBAL producer — do NOT pick them here)
- Sports, entertainment, celebrity, ceremonial events, opinion pieces
- Pure natural disaster without a government response angle

If ALL candidates are foreign-affairs/diplomacy, return {"index": 0,
"reason": "no domestic"}.
${avoidLine}

Return JSON only: {"index": <1-based number, or 0>, "reason": "<short>"}`,
      },
      { role: "user", content: `Candidates:\n\n${list}` },
    ],
  });

  const parsed = JSON.parse(content);
  const n = Number(parsed.index) || 0;

  if (n === 0) {
    log("rank", `rejected all candidates: ${parsed.reason}`);
    return null;
  }

  const idx = Math.max(1, Math.min(candidates.length, n)) - 1;
  log("rank", `picked #${idx + 1}: ${clean(candidates[idx].title)}`);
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
    remaining -= sliceLen + 60;
  }
  return parts.join("\n\n");
}

async function extractOnce(env, anchorTitle, corpus) {
  const content = await groqChat(env, "extract", {
    model: "openai/gpt-oss-120b",
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "domestic_event",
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
          `You extract a single Indonesian domestic news record from multiple scraped
sources. The story is about GOVERNMENT ACTION toward its own people.

"crime" — choose from the enum based on the story's dominant nature:
- "Pencurian" for theft / robbery / burglary (including state-asset theft)
- "Pembunuhan" for murder / homicide / killing
- "Aktivitas Illegal" for smuggling, drugs, corruption, illegal mining /
  logging / fishing, fraud, abuse of office involving public funds
- "Info" for government policy, subsidies, prices, public services, civil
  registry, law enforcement actions, governance, official statements about
  citizens' welfare, and everything else not covered above

"location" — MANDATORY, never empty. Priority order:
1. The specific city or regency named in the story (e.g. "Surabaya").
2. The province if no city is named.
3. If the story is national policy with no specific place, use "Jakarta".
NEVER return an empty string for location. NEVER invent a place not implied
by the text.

"references" — array of source URLs actually used (plain strings). Only real
news outlet URLs.`,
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
    .replace(/,\s*bali$/i, "")
    .replace(/,\s*papua$/i, "")
    .replace(/,\s*kepulauan\s+riau$/i, "")
    .trim();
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
    const res = await fetchT(url);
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
// Dedupe
// ---------------------------------------------------------------------------
function isDuplicate(anchorTitle, features) {
  const words = (s) =>
    new Set(clean(s).toLowerCase().split(/\W+/).filter((w) => w.length > 3));
  const a = words(anchorTitle);
  if (a.size === 0) return false;
  for (const f of features) {
    const t = f?.properties?.title;
    if (!t) continue;
    const b = words(t);
    let hit = 0;
    for (const w of a) if (b.has(w)) hit++;
    if (hit / Math.max(1, a.size) > 0.6) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
export default async function handler() {
  log("boot", "handler start");

  const { env, missing } = getEnv();
  if (missing.length) {
    warn("boot", `missing env: ${missing.join(", ")}`);
    return new Response(
      JSON.stringify({ success: false, reason: "missing_env", missing }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  try {
    const heal = await selfHeal(env);
    const date = todayDDMMYYYY();

    const candidates = await searchDomestic(env);
    if (candidates.length === 0) {
      return new Response(
        JSON.stringify({
          success: false,
          reason: "no_domestic_candidates",
          healed: heal,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }

    const existing = await getExistingFeatures(env);
    const avoid = dominantCrime(existing, 7);
    if (avoid) log("rank", `avoiding dominant category: ${avoid}`);

    const anchor = await rankAnchor(env, candidates, avoid);
    if (!anchor) {
      return new Response(
        JSON.stringify({
          success: false,
          reason: "all_diplomatic",
          healed: heal,
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    }
    log("main", `anchor: ${anchor.title}`);

    if (isDuplicate(anchor.title, existing)) {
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
        JSON.stringify({
          success: false,
          reason: "no_siblings",
          healed: heal,
        }),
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
        references: fields.references, // [{ url, icon_url: "" }, ...]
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
