import type { Env } from "../env.d";

// ---------------------------------------------------------------------------
// Query configuration
// ---------------------------------------------------------------------------
const DOMESTIC_QUERIES = [
  "Indonesia kebijakan pemerintah dampak rakyat hari ini",
  "Indonesia subsidi harga pangan bansos pelayanan publik",
];

const DAILY_SCRAPE_BUDGET = 14;
const SCRAPE_CONCURRENCY = 5;
const DEFAULT_LOCATION = "Jakarta";
const JAKARTA_FALLBACK = { lat: -6.2088, lng: 106.8456 };

const CRIME_ENUM = [
  "Pencurian",
  "Pembunuhan",
  "Aktivitas Illegal",
  "Info",
] as const;

const PER_DOC_CHARS = 1800;
const TOTAL_CHARS = 10000;
const MIN_TOTAL_CHARS = 3000;

const FETCH_TIMEOUT_MS = 20000;

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Local coordinate table
// ---------------------------------------------------------------------------
const LOCAL_COORDS: Record<string, [number, number]> = {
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
// Types
// ---------------------------------------------------------------------------
interface GroqError extends Error {
  status?: number;
  body?: string;
}

interface Feature {
  type: "Feature";
  properties: {
    crime: string;
    title: string;
    thumbnail: string;
    date: string;
    location: string;
    paragraph: string;
    channel: unknown[];
    references: RefObject[];
  };
  geometry: { type: "Point"; coordinates: [number, number] };
}

interface RefObject {
  url: string;
  icon_url: string;
}

interface FirecrawlResult {
  url: string;
  title?: string;
  description?: string;
}

interface ScrapedDoc {
  url: string;
  markdown: string;
}

interface ExtractedFields {
  title: string;
  crime: string;
  location: string;
  paragraph: string;
  references: RefObject[];
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------
function log(tag: string, msg: string): void {
  console.log(`[${tag}] ${msg}`);
}
function warn(tag: string, msg: string): void {
  console.warn(`[${tag}] ${msg}`);
}
function clean(s: unknown): string {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}
function todayDDMMYYYY(): string {
  const d = new Date();
  return `${String(d.getUTCDate()).padStart(2, "0")}-${
    String(d.getUTCMonth() + 1).padStart(2, "0")
  }-${d.getUTCFullYear()}`;
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isBlocked(url: string): boolean {
  const u = String(url);
  return BLOCKLIST.some((b) => u.includes(b));
}
function isSocial(url: string): boolean {
  const u = String(url).toLowerCase();
  return SOCIAL_BLOCKLIST.some((b) => u.includes(b));
}
function isUsable(url: string): boolean {
  return !isBlocked(url) && !isSocial(url);
}
function looksForeign(title?: string, description?: string): boolean {
  const hay = `${clean(title)} ${clean(description)}`.toLowerCase();
  return FOREIGN_REJECT.some((k) => hay.includes(k));
}

async function fetchT(
  url: string,
  opts: RequestInit = {},
  ms = FETCH_TIMEOUT_MS
): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

function toRefObject(entry: unknown): RefObject | null {
  if (!entry) return null;
  if (typeof entry === "string") return { url: entry, icon_url: "" };
  if (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as { url?: unknown }).url === "string"
  ) {
    return { url: (entry as { url: string }).url, icon_url: "" };
  }
  return null;
}

function normalizeRefs(list: unknown): RefObject[] {
  return (Array.isArray(list) ? list : [])
    .map(toRefObject)
    .filter((r): r is RefObject => r !== null && r.url !== "" && isUsable(r.url));
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R | null>
): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null);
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
          const msg = e instanceof Error ? e.message : String(e);
          warn("mapLimit", `item ${i} threw: ${msg}`);
          out[i] = null;
        }
      }
    }
  );
  await Promise.all(workers);
  return out;
}

// ---------------------------------------------------------------------------
// Upstash helpers
// ---------------------------------------------------------------------------
async function upstashCmd(
  env: Env,
  path: string,
  body?: unknown
): Promise<unknown> {
  const res = await fetchT(`${env.UPSTASH_BASE_URL}${path}`, {
    method: "POST",
    headers: {
      Authorization: env.UPSTASH_AUTH,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Upstash ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function getExistingFeatures(env: Env): Promise<Feature[]> {
  const res = await fetchT(
    `${env.UPSTASH_BASE_URL}/json.get/mapEvent/$.features`,
    { headers: { Authorization: env.UPSTASH_AUTH } }
  );
  if (!res.ok) return [];
  const body = (await res.json()) as { result?: string };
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
async function selfHeal(
  env: Env
): Promise<{ kept: number; dropped: number; migrated: number }> {
  const features = await getExistingFeatures(env);
  log("heal", `loaded ${features.length} feature(s)`);

  let dropped = 0;
  let migrated = 0;
  const kept: Feature[] = [];

  for (const f of features) {
    const c = f?.geometry?.coordinates;
    const loc = f?.properties?.location;
    const okCoords =
      Array.isArray(c) &&
      c.length === 2 &&
      Number.isFinite(Number(c[0])) &&
      Number.isFinite(Number(c[1]));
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
        `wrote back: kept=${kept.length} dropped=${dropped} migrated=${migrated}`
      );
    } catch (e) {
      warn("heal", `write-back failed: ${e instanceof Error ? e.message : e}`);
    }
  } else {
    log("heal", "nothing to heal");
  }

  try {
    await upstashCmd(env, "/del/state:domestic");
  } catch {
    /* ignore */
  }

  return { kept: kept.length, dropped, migrated };
}

// ---------------------------------------------------------------------------
// Firecrawl
// ---------------------------------------------------------------------------
async function firecrawlSearch(
  env: Env,
  query: string
): Promise<FirecrawlResult[]> {
  log("firecrawl", `search: ${query}`);
  const res = await fetchT("https://api.firecrawl.dev/v2/search", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, limit: 10, tbs: "qdr:d" }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Firecrawl search ${res.status}: ${text.slice(0, 300)}`);
  }
  let json: { data?: { web?: FirecrawlResult[] } };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Firecrawl non-JSON: ${text.slice(0, 300)}`);
  }
  const raw = json.data?.web || [];
  const usable = raw.filter((r) => r?.url && isUsable(r.url));
  log("firecrawl", `got ${raw.length} item(s), usable ${usable.length}`);
  return usable;
}

async function searchDomestic(env: Env): Promise<FirecrawlResult[]> {
  const batches = await Promise.all(
    DOMESTIC_QUERIES.map((q) =>
      firecrawlSearch(env, q).catch((e) => {
        warn("search", `query failed: ${e instanceof Error ? e.message : e}`);
        return [];
      })
    )
  );
  const seen = new Set<string>();
  const merged: FirecrawlResult[] = [];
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
    } foreign-affairs)`
  );
  return domestic;
}

async function firecrawlScrape(
  env: Env,
  url: string
): Promise<string | null> {
  try {
    const res = await fetchT("https://api.firecrawl.dev/v2/scrape", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ url, formats: ["markdown"] }),
    });
    if (!res.ok) {
      warn("firecrawl", `scrape ${res.status} for ${url}`);
      return null;
    }
    const json = (await res.json()) as { data?: { markdown?: string } };
    return json?.data?.markdown ?? null;
  } catch (e) {
    warn(
      "firecrawl",
      `scrape threw for ${url}: ${e instanceof Error ? e.message : e}`
    );
    return null;
  }
}

async function scrapeSiblings(
  env: Env,
  siblings: FirecrawlResult[],
  budget: number
): Promise<ScrapedDoc[]> {
  const picks = siblings.slice(0, budget);
  if (picks.length === 0) return [];

  const results = await mapLimit(picks, SCRAPE_CONCURRENCY, async (s) => {
    const md = await firecrawlScrape(env, s.url);
    return md ? { url: s.url, markdown: md } : null;
  });

  const out = results.filter((x): x is ScrapedDoc => x !== null);
  log("scrape", `scraped ${out.length}/${picks.length} sibling(s)`);
  return out;
}

// ---------------------------------------------------------------------------
// Groq
// ---------------------------------------------------------------------------
async function groqChat(
  env: Env,
  tag: string,
  body: unknown
): Promise<string> {
  log("groq", `${tag}: sending`);
  const res = await fetchT("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    warn("groq", `${tag}: HTTP ${res.status} — ${text.slice(0, 300)}`);
    const err: GroqError = new Error(
      `Groq ${tag} ${res.status}: ${text.slice(0, 300)}`
    );
    err.status = res.status;
    err.body = text;
    throw err;
  }
  let json: { choices?: Array<{ message?: { content?: string } }> };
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
// Category diversity
// ---------------------------------------------------------------------------
function dominantCrime(features: Feature[], window = 7): string | null {
  const recent = features.slice(-window);
  const counts: Record<string, number> = {};
  for (const f of recent) {
    const c = f?.properties?.crime;
    if (c) counts[c] = (counts[c] || 0) + 1;
  }
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return sorted[0]?.[0] ?? null;
}

// ---------------------------------------------------------------------------
// Rank anchor
// ---------------------------------------------------------------------------
async function rankAnchor(
  env: Env,
  candidates: FirecrawlResult[],
  avoidCrime: string | null
): Promise<FirecrawlResult | null> {
  const list = candidates
    .map(
      (c, i) =>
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
        content: `You rank Indonesian DOMESTIC news about GOVERNMENT ACTION TOWARD ITS OWN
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

  const parsed = JSON.parse(content) as { index?: number; reason?: string };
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
// Corpus builder
// ---------------------------------------------------------------------------
function buildCorpus(
  docs: ScrapedDoc[],
  totalBudget = TOTAL_CHARS,
  perDoc = PER_DOC_CHARS
): string {
  let remaining = totalBudget;
  const parts: string[] = [];
  for (let i = 0; i < docs.length; i++) {
    if (remaining <= 200) break;
    const sliceLen = Math.min(perDoc, remaining);
    const sliced = docs[i].markdown.slice(0, sliceLen);
    parts.push(`--- SOURCE ${i + 1}: ${docs[i].url} ---\n${sliced}`);
    remaining -= sliceLen + 60;
  }
  return parts.join("\n\n");
}

async function extractOnce(
  env: Env,
  anchorTitle: string,
  corpus: string
): Promise<ExtractedFields> {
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
            crime: { type: "string", enum: [...CRIME_ENUM] },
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
        content: `You extract a single Indonesian domestic news record from multiple scraped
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
  return JSON.parse(content) as ExtractedFields;
}

async function extract(
  env: Env,
  anchorTitle: string,
  docs: ScrapedDoc[]
): Promise<ExtractedFields> {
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
      const err = e as GroqError;
      const isOverflow =
        err.status === 413 ||
        (err.body != null &&
          err.body.includes("rate_limit_exceeded") &&
          err.body.includes("tokens"));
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
function localLookup(place: string): [number, number] | null {
  const key = clean(place)
    .toLowerCase()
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

async function geocodeOpenMeteo(
  place: string
): Promise<{ lat: number; lng: number } | null> {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
    place
  )}&count=1&language=en&format=json`;
  try {
    const res = await fetchT(url);
    if (!res.ok) return null;
    const json = (await res.json()) as {
      results?: Array<{ latitude?: number; longitude?: number }>;
    };
    if (!json?.results?.length) return null;
    const r = json.results[0];
    if (!Number.isFinite(r.latitude) || !Number.isFinite(r.longitude)) {
      return null;
    }
    return { lat: r.latitude as number, lng: r.longitude as number };
  } catch {
    return null;
  }
}

async function geocode(
  place: string
): Promise<{ lat: number; lng: number } | null> {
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
function isDuplicate(anchorTitle: string, features: Feature[]): boolean {
  const words = (s: unknown): Set<string> =>
    new Set(
      clean(s)
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w.length > 3)
    );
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
// Public entry — called by src/index.ts (cron and /trigger)
// ---------------------------------------------------------------------------
export async function runIndoDomestic(env: Env): Promise<void> {
  log("boot", "runIndoDomestic start");

  // Env validation moved out of module top-level.
  const missing = [
    !env.FIRECRAWL_API_KEY && "FIRECRAWL_API_KEY",
    !env.GROQ_API_KEY && "GROQ_API_KEY",
    !env.UPSTASH_BASE_URL && "UPSTASH_BASE_URL",
    !env.UPSTASH_AUTH && "UPSTASH_AUTH",
  ].filter((x): x is string => Boolean(x));

  if (missing.length) {
    warn("boot", `missing env: ${missing.join(", ")}`);
    throw new Error(`Missing env vars: ${missing.join(", ")}`);
  }

  try {
    const heal = await selfHeal(env);
    const date = todayDDMMYYYY();

    const candidates = await searchDomestic(env);
    if (candidates.length === 0) {
      warn("main", "no domestic candidates — nothing to store");
      return;
    }

    const existing = await getExistingFeatures(env);
    const avoid = dominantCrime(existing, 7);
    if (avoid) log("rank", `avoiding dominant category: ${avoid}`);

    const anchor = await rankAnchor(env, candidates, avoid);
    if (!anchor) {
      warn("main", "all candidates diplomatic — skipping");
      return;
    }
    log("main", `anchor: ${anchor.title}`);

    if (isDuplicate(anchor.title, existing)) {
      warn("main", `duplicate anchor — skipping: ${anchor.title}`);
      return;
    }

    const siblings = (
      await firecrawlSearch(env, anchor.title)
    ).filter((s) => s.url !== anchor.url);
    if (siblings.length === 0) {
      warn("main", "no siblings — skipping");
      return;
    }

    const docs = await scrapeSiblings(env, siblings, DAILY_SCRAPE_BUDGET);
    if (docs.length === 0) {
      warn("main", "no docs — skipping");
      return;
    }

    const fields = await extract(env, anchor.title, docs);
    log(
      "main",
      `extracted location="${fields.location}" crime="${fields.crime}"`
    );

    let geo = await geocode(clean(fields.location));
    if (!geo) {
      log("geocode", "using Jakarta fallback");
      geo = JAKARTA_FALLBACK;
      fields.location = DEFAULT_LOCATION;
    }

    const feature: Feature = {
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
    log("main", `stored: "${fields.title}" at ${fields.location}`);
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    warn("fatal", `${e.name}: ${e.message}`);
    throw e;
  }
}
