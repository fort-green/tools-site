// Fort Green weather: returns Met Office Global Spot hourly forecasts for up to 3 places,
// and (with the shared portal secret, from n8n) works out which pubs need a wind warning.
// Signed-in hub users only. The Met Office key lives in the METOFFICE_API_KEY secret and never
// reaches the browser. Forecasts are cached per ~2 km grid point for an hour (table wx_cache) and
// calls are counted per UTC day (wx_usage) so the DataHub plan isn't exceeded.
import { createClient } from "npm:@supabase/supabase-js@2";

const MO_URL = "https://data.hub.api.metoffice.gov.uk/sitespecific/v0/point/hourly";
const MO_DAILY = "https://data.hub.api.metoffice.gov.uk/sitespecific/v0/point/daily";
const DAILY_CACHE_MINUTES = 180; // the daily outlook changes slowly, so it is fetched less often
const CACHE_MINUTES = 60;
const DAILY_LIMIT = Number(Deno.env.get("METOFFICE_DAILY_LIMIT") ?? "340"); // free plan is 360 a day

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

const CHECKIN_URL = "https://yereihjkxbbnguvbjpcp.supabase.co";
const CHECKIN_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InllcmVpaGpreGJibmd1dmJqcGNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM4MTY3MzUsImV4cCI6MjEwOTM5MjczNX0.678GmM_-HMw8dEsoDf6exVJ2196fE0afqdz02f9_OOk";

const grid = (x: number) => Math.round(x * 50) / 50; // 0.02 degrees, about 2 km
const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : null);

// Keep only what the tool shows, for the next 48 hours.
function trim(api: any) {
  const f = api?.features?.[0];
  const p = f?.properties ?? {};
  const now = Date.now() - 3600000;
  const hours = (Array.isArray(p.timeSeries) ? p.timeSeries : [])
    .filter((t: any) => Date.parse(t.time) >= now)
    .slice(0, 49)
    .map((t: any) => ({
      t: t.time,
      temp: num(t.screenTemperature),
      feels: num(t.feelsLikeTemperature),
      wind: num(t.windSpeed10m),
      gust: num(t.windGustSpeed10m),
      maxGust: num(t.max10mWindGust),
      dir: num(t.windDirectionFrom10m),
      pop: num(t.probOfPrecipitation),
      rain: num(t.precipitationRate),
      code: num(t.significantWeatherCode),
      vis: num(t.visibility),
    }));
  return { name: p.location?.name ?? null, distance: num(p.requestPointDistance), modelRun: p.modelRunDate ?? null, hours };
}

// Daily outlook (next few days): max/min temperature, wind, gusts, rain chance and weather type per day.
// Field names follow the DataHub daily spot forecast; anything missing is left null and the page falls back to the hourly data.
function trimDaily(api: any) {
  const p = api?.features?.[0]?.properties ?? {};
  const first = (t: any, ...k: string[]) => { for (const x of k) { const v = num(t[x]); if (v != null) return v; } return null; };
  const max = (...v: (number | null)[]) => { const f = v.filter((x) => x != null) as number[]; return f.length ? Math.max(...f) : null; };
  const days = (Array.isArray(p.timeSeries) ? p.timeSeries : []).slice(0, 7).map((t: any) => ({
    d: t.time,
    max: first(t, "dayMaxScreenTemperature", "dayUpperBoundMaxTemp"),
    min: first(t, "nightMinScreenTemperature", "nightLowerBoundMinTemp"),
    wind: first(t, "midday10MWindSpeed"),
    dir: first(t, "midday10MWindDirection"),
    gust: max(first(t, "midday10MWindGust"), first(t, "midnight10MWindGust"), first(t, "max10mWindGust")),
    pop: max(first(t, "dayProbabilityOfPrecipitation"), first(t, "nightProbabilityOfPrecipitation")),
    code: first(t, "daySignificantWeatherCode"),
  }));
  if (days.length && days.every((x: any) => x.max == null && x.gust == null)) console.log("daily keys", Object.keys(p.timeSeries?.[0] ?? {}).join(","));
  return days;
}

async function dailyFor(admin: any, key: string | undefined, lat: number, lon: number) {
  const k = "d:" + lat.toFixed(2) + "," + lon.toFixed(2);
  const { data: cached } = await admin.from("wx_cache").select("data,fetched_at").eq("key", k).maybeSingle();
  const age = cached ? (Date.now() - Date.parse(cached.fetched_at)) / 60000 : Infinity;
  if (cached && age < DAILY_CACHE_MINUTES) return cached.data;
  if (!key) return cached?.data ?? null;
  const { data: allowed } = await admin.rpc("wx_take_call", { p_limit: DAILY_LIMIT });
  if (allowed !== true) return cached?.data ?? null;
  const q = new URLSearchParams({ latitude: String(lat), longitude: String(lon), excludeParameterMetadata: "true" });
  const r = await fetch(`${MO_DAILY}?${q}`, { headers: { apikey: key, accept: "application/json" } });
  if (!r.ok) { console.error("Met Office daily", r.status); return cached?.data ?? null; }
  const days = trimDaily(await r.json());
  await admin.from("wx_cache").upsert({ key: k, data: days, fetched_at: new Date().toISOString() });
  return days;
}

// Hourly forecast for one grid point: from the cache if under an hour old, otherwise from the Met Office.
async function hourlyFor(admin: any, key: string | undefined, lat: number, lon: number) {
  const k = lat.toFixed(2) + "," + lon.toFixed(2);
  const { data: cached } = await admin.from("wx_cache").select("data,fetched_at").eq("key", k).maybeSingle();
  const age = cached ? (Date.now() - Date.parse(cached.fetched_at)) / 60000 : Infinity;
  if (cached && age < CACHE_MINUTES) return { ...cached.data, fetchedAt: cached.fetched_at };
  const stale = cached ? { ...cached.data, fetchedAt: cached.fetched_at, stale: true } : null;
  if (!key) return stale ?? { error: "not_configured" };
  const { data: allowed } = await admin.rpc("wx_take_call", { p_limit: DAILY_LIMIT });
  if (allowed !== true) return stale ?? { error: "busy" };
  const q = new URLSearchParams({ latitude: String(lat), longitude: String(lon), includeLocationName: "true", excludeParameterMetadata: "true" });
  const r = await fetch(`${MO_URL}?${q}`, { headers: { apikey: key, accept: "application/json" } });
  if (!r.ok) { console.error("Met Office", r.status, await r.text().catch(() => "")); return stale ?? { error: "unavailable" }; }
  const data = trim(await r.json());
  const fetchedAt = new Date().toISOString();
  await admin.from("wx_cache").upsert({ key: k, data, fetched_at: fetchedAt });
  return { ...data, fetchedAt };
}

// ---- Wind warnings for venues (pubs): called by n8n on a schedule with the shared portal secret ----
// A venue is warned when gusts in the next 36 hours reach AWNING_MPH (retract awnings, the usual rating of a
// Class 2 awning under BS EN 13561) or STRONG_MPH (strong enough to move furniture, signs and gazebos).
// Each day is warned about once per level (table wind_alerts).
const ALERT_TYPES = ["pub"];
const AWNING_MPH = Number(Deno.env.get("WIND_AWNING_MPH") ?? "24");
const STRONG_MPH = Number(Deno.env.get("WIND_STRONG_MPH") ?? "35");
const MPH = 2.23694;
const ldate = (t: string | number) => new Date(t).toLocaleDateString("en-CA", { timeZone: "Europe/London" });

async function windAlerts(req: Request, url: string, secret: string) {
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: ok } = await admin.rpc("cp_n8n_ok", { p_secret: secret });
  if (ok !== true) return json({ error: "Not allowed" }, 403);
  const p = await req.json().catch(() => ({}));

  if (p.action === "wind_alert_sent") {
    const rows = (Array.isArray(p.days) ? p.days : []).filter((d: any) => /^\d{4}-\d{2}-\d{2}$/.test(d?.date) && ["awning", "strong"].includes(d?.level))
      .map((d: any) => ({ venue_id: p.venue_id, for_date: d.date, level: d.level, peak_mph: Math.round(Number(d.peak_mph) || 0), recipients: Number(p.recipients) || 0, sent_at: new Date().toISOString() }));
    if (!/^[0-9a-f-]{36}$/i.test(String(p.venue_id)) || !rows.length) return json({ error: "Bad request" }, 400);
    const { error } = await admin.from("wind_alerts").upsert(rows, { onConflict: "venue_id,for_date" });
    if (error) throw error;
    return json({ ok: true });
  }
  if (p.action !== "wind_alerts_due") return json({ error: "Unknown action" }, 400);

  const { data: portalKey } = await admin.rpc("cp_checkin_key");
  if (!portalKey) return json({ error: "Not connected to Staff Check-In." }, 503);
  const vr = await fetch(`${CHECKIN_URL}/rest/v1/rpc/portal_alert_venues`, {
    method: "POST", headers: { apikey: CHECKIN_ANON, Authorization: `Bearer ${CHECKIN_ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_key: portalKey, p_types: ALERT_TYPES }),
  });
  const venues = await vr.json();
  if (!vr.ok) throw new Error(venues?.message || "Staff Check-In error");
  if (!venues.length) return json({ alerts: [], checked: 0 });

  const key = Deno.env.get("METOFFICE_API_KEY");
  const ids = venues.map((v: any) => v.id);
  const { data: acc } = await admin.from("cp_venue_access").select("venue_id,email").in("venue_id", ids);
  // A venue's own awning rating (set by its clients in the portal) replaces the default awning level.
  const { data: ratings } = await admin.from("cp_venues").select("venue_id,awning_mph").in("venue_id", ids).not("awning_mph", "is", null);
  const ratingOf = new Map((ratings ?? []).map((r: any) => [r.venue_id, r.awning_mph as number]));
  const { data: sent } = await admin.from("wind_alerts").select("venue_id,for_date,level").in("venue_id", ids).gte("for_date", ldate(Date.now()));
  const done = new Map((sent ?? []).map((r: any) => [r.venue_id + "|" + r.for_date, r.level]));
  const now = Date.now(), until = now + 36 * 3600000, alerts: any[] = [];

  for (const v of venues) {
    const rated = ratingOf.get(v.id) ?? null;
    const awning = rated ?? AWNING_MPH, strong = Math.max(STRONG_MPH, awning);
    const fc: any = await hourlyFor(admin, key, grid(v.lat), grid(v.lng));
    if (!fc?.hours?.length) continue;
    const hrs = fc.hours.filter((h: any) => { const t = Date.parse(h.t); return t >= now - 1800000 && t <= until; })
      .map((h: any) => ({ t: h.t, mph: Math.round(((h.gust ?? h.maxGust) ?? 0) * MPH), wind: Math.round((h.wind ?? 0) * MPH), dir: h.dir }));
    const byDay = new Map<string, any[]>();
    for (const h of hrs) if (h.mph >= awning) byDay.set(ldate(h.t), [...(byDay.get(ldate(h.t)) ?? []), h]);
    const days: any[] = [];
    for (const [date, hs] of byDay) {
      const peak = hs.reduce((a, b) => (b.mph > a.mph ? b : a));
      const level = peak.mph >= strong ? "strong" : "awning";
      const prev = done.get(v.id + "|" + date);
      if (prev === "strong" || prev === level) continue; // already warned at this level or worse
      days.push({ date, level, peak_mph: peak.mph, peak_at: peak.t, from: hs[0].t, to: hs[hs.length - 1].t, hours: hs.length });
    }
    if (!days.length) continue;
    alerts.push({
      venue_id: v.id, venue: v.name, address: v.address, recipients: (acc ?? []).filter((a: any) => a.venue_id === v.id).map((a: any) => a.email),
      level: days.some((d) => d.level === "strong") ? "strong" : "awning", days, awning_mph: awning, strong_mph: strong, rated: rated !== null, forecast_at: fc.fetchedAt,
    });
  }
  return json({ alerts, checked: venues.length });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const secret = req.headers.get("x-fg-cp-secret");
    if (secret) return await windAlerts(req, url, secret);
    const user = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: u } = await user.auth.getUser();
    if (!u?.user) return json({ error: "Please sign in again." }, 401);
    const { data: blocked } = await user.rpc("hub_is_blocked");
    if (blocked === true) return json({ error: "Your access has been removed." }, 403);

    const body = await req.json().catch(() => ({}));
    const places = (Array.isArray(body.places) ? body.places : []).slice(0, 3)
      .map((p: any) => ({ lat: Number(p?.lat), lon: Number(p?.lon) }))
      .filter((p: any) => isFinite(p.lat) && isFinite(p.lon) && p.lat >= 49 && p.lat <= 61.5 && p.lon >= -9 && p.lon <= 2.5);

    const key = Deno.env.get("METOFFICE_API_KEY");
    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    const results = [];
    for (const p of places) {
      const lat = grid(p.lat), lon = grid(p.lon);
      const daily = body.daily === true ? await dailyFor(admin, key, lat, lon).catch(() => null) : undefined;
      const extra = daily !== undefined ? { daily } : {};
      const hourly = await hourlyFor(admin, key, lat, lon);
      results.push({ ...hourly, ...extra });
    }
    return json({ results, source: "Met Office" });
  } catch (e) {
    console.error(e);
    return json({ error: "Weather is unavailable right now." }, 500);
  }
});
