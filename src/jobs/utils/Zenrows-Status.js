// Prints your ZenRows plan status: credits used, period end, concurrency limit.
// Run this when warEvent.js logs AUTH004 (credits exhausted) or AUTH006
// (concurrency limit) to see where you stand. Does not consume credits.
const key = Deno.env.get("ZENROWS_API_KEY");
if (!key) throw new Error("Missing ZENROWS_API_KEY env var");

const res = await fetch("https://api.zenrows.com/v1/subscriptions/self/details", {
  headers: { "X-API-Key": key },
});
const body = await res.text();
console.log(`HTTP ${res.status}`);
try {
  console.log(JSON.stringify(JSON.parse(body), null, 2));
} catch {
  console.log(body);
}
