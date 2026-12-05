// Fort Green client portal: reads shifts from the Staff Check-In project and handles
// extra-staff requests and guest lists. Signed-in users only; venue access is checked on every call.
// The exceptions are the scheduled shift overview and night report emails (n8n, shared secret header), handled in shiftReports().
import { createClient } from "npm:@supabase/supabase-js@2";

const CHECKIN_URL = "https://yereihjkxbbnguvbjpcp.supabase.co";
const CHECKIN_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InllcmVpaGpreGJibmd1dmJqcGNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTM4MTY3MzUsImV4cCI6MjEwOTM5MjczNX0.678GmM_-HMw8dEsoDf6exVJ2196fE0afqdz02f9_OOk";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const DAY = 86400000;
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

async function checkin(fn: string, args: Record<string, unknown>) {
  const r = await fetch(`${CHECKIN_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: CHECKIN_ANON, Authorization: `Bearer ${CHECKIN_ANON}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error((body && body.message) || `Staff Check-In error ${r.status}`);
  return body;
}

const MIN = 60000;
// Finished shifts with door counts at venues that have client emails, not yet reported.
// A shift counts as finished 30 minutes after it ends, so late counts are included; only the last 12 hours are looked at.
async function shiftReports(req: Request, url: string, secret: string) {
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: ok } = await admin.rpc("cp_n8n_ok", { p_secret: secret });
  if (ok !== true) return json({ error: "Not allowed" }, 403);
  const p = await req.json().catch(() => ({}));

  if (p.action === "report_sent") {
    if (!isUuid(p.job_id) || !isUuid(p.venue_id)) return json({ error: "Bad ids" }, 400);
    const { error } = await admin.from("cp_shift_reports").upsert(
      { job_id: p.job_id, venue_id: p.venue_id, recipients: Number(p.recipients) || 0, sent_at: new Date().toISOString() },
      { onConflict: "job_id", ignoreDuplicates: true });
    if (error) throw error;
    return json({ ok: true });
  }
  // Night reports from shift leaders (Staff Check-In). Office copy as soon as a leader sends one;
  // client copy, to the same people who get the shift overview, once a coordinator has verified it.
  if (p.action === "night_reports_due" || p.action === "night_report_sent") {
    const { data: key } = await admin.rpc("cp_checkin_key");
    if (!key) return json({ error: "Portal isn't connected to Staff Check-In." }, 503);
    if (p.action === "night_report_sent") {
      if (!isUuid(p.job_id) || (p.which !== "office" && p.which !== "client")) return json({ error: "Bad request" }, 400);
      await checkin("portal_night_report_mailed", { p_key: key, p_job: p.job_id, p_which: p.which, p_recipients: Number(p.recipients) || 0 });
      return json({ ok: true });
    }
    const q = await checkin("portal_night_report_queue", { p_key: key });
    const client = q?.client ?? [];
    const ids = [...new Set(client.map((r: any) => r.venue_id).filter(isUuid))];
    const byVenue = new Map<string, string[]>();
    if (ids.length) {
      const { data: acc, error } = await admin.from("cp_venue_access").select("venue_id,email").in("venue_id", ids);
      if (error) throw error;
      const { data: vs } = await admin.from("cp_venues").select("venue_id,active").in("venue_id", ids);
      const live = new Set((vs ?? []).filter((v) => v.active).map((v) => v.venue_id));
      for (const a of acc ?? []) if (live.has(a.venue_id)) byVenue.set(a.venue_id, [...(byVenue.get(a.venue_id) ?? []), a.email]);
    }
    return json({
      office: q?.office ?? [],
      client: client.map((r: any) => ({ ...r, recipients: byVenue.get(r.venue_id) ?? [] })),
    });
  }
  if (p.action !== "reports_due") return json({ error: "Unknown action" }, 400);

  const { data: keyRow } = await admin.rpc("cp_checkin_key");
  if (!keyRow) return json({ error: "Portal isn't connected to Staff Check-In." }, 503);
  const { data: acc, error: accErr } = await admin.from("cp_venue_access").select("venue_id,email");
  if (accErr) throw accErr;
  const byVenue = new Map<string, string[]>();
  for (const a of acc ?? []) byVenue.set(a.venue_id, [...(byVenue.get(a.venue_id) ?? []), a.email]);
  if (!byVenue.size) return json({ reports: [] });
  const { data: venues } = await admin.from("cp_venues").select("venue_id,name,capacity,active").in("venue_id", [...byVenue.keys()]);
  const now = Date.now(), reports: any[] = [];
  for (const v of venues ?? []) {
    if (!v.active) continue;
    const shifts = await checkin("portal_clicker", { p_key: keyRow, p_venue: v.venue_id, p_from: new Date(now - 12 * 60 * MIN).toISOString(), p_to: new Date(now).toISOString() });
    const done = (shifts ?? []).filter((s: any) => +new Date(s.ends_at) <= now - 30 * MIN && +new Date(s.ends_at) >= now - 12 * 60 * MIN);
    if (!done.length) continue;
    const { data: sent } = await admin.from("cp_shift_reports").select("job_id").in("job_id", done.map((s: any) => s.id));
    const skip = new Set((sent ?? []).map((r) => r.job_id));
    for (const s of done) {
      if (skip.has(s.id)) continue;
      const tr = s.trends || {}, cap = v.capacity || s.capacity || null;
      reports.push({
        job_id: s.id, venue_id: v.venue_id, venue: v.name, title: s.title, starts_at: s.starts_at, ends_at: s.ends_at,
        arrivals: s.arrivals, departures: s.departures, peak_inside: tr.peak_inside?.inside ?? null, peak_at: tr.peak_inside?.at ?? null,
        busiest_at: tr.busiest?.at ?? null, busiest_arrivals: tr.busiest?.arrivals ?? null, capacity: cap,
        groups: (s.groups || []).filter((g: any) => g.arrivals || g.id).map((g: any) => ({ name: g.name, arrivals: g.arrivals, expected: g.expected })),
        slots: (tr.slots || []).map((x: any) => ({ at: x.at, arrivals: x.arrivals, inside: x.inside })),
        recipients: byVenue.get(v.venue_id) ?? [],
      });
    }
  }
  return json({ reports });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    // Scheduled shift overview emails: n8n calls with the shared portal secret instead of a signed-in user.
    const secret = req.headers.get("x-fg-cp-secret");
    if (secret) return await shiftReports(req, url, secret);

    const user = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: u } = await user.auth.getUser();
    if (!u?.user?.email) return json({ error: "Please sign in again." }, 401);
    const email = u.user.email.toLowerCase();
    const { data: blocked } = await user.rpc("hub_is_blocked");
    if (blocked === true) return json({ error: "Your access has been removed." }, 403);
    const { data: isStaff } = await user.rpc("cp_is_staff");

    const { data: keyRow, error: keyErr } = await admin.rpc("cp_checkin_key");
    if (keyErr || !keyRow) return json({ error: "Portal isn't connected to Staff Check-In." }, 503);
    const key = keyRow as string;

    const p = await req.json().catch(() => ({}));
    const canVenue = async (v: string) => {
      if (!isUuid(v)) return false;
      const { data } = await user.rpc("cp_can_venue", { p_venue: v });
      return data === true;
    };

    if (p.action === "venues") {
      if (isStaff === true) {
        const list = await checkin("portal_list_venues", { p_key: key });
        if (Array.isArray(list) && list.length) {
          await admin.from("cp_venues").upsert(
            list.map((v: any) => ({ venue_id: v.id, name: v.name, address: v.address, active: v.active, synced_at: new Date().toISOString() })),
            { onConflict: "venue_id" },
          );
        }
      }
      const { data, error } = await user.from("cp_venues").select("venue_id,name,address,active").order("name");
      if (error) throw error;
      return json({ staff: isStaff === true, email, venues: (data ?? []).filter((v) => v.active || isStaff === true) });
    }

    if (p.action === "schedule") {
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const from = new Date(p.from), to = new Date(p.to);
      if (isNaN(+from) || isNaN(+to) || to <= from || +to - +from > 62 * DAY) return json({ error: "Bad date range" }, 400);
      const shifts = await checkin("portal_schedule", { p_key: key, p_venue: p.venue_id, p_from: from.toISOString(), p_to: to.toISOString() });
      return json({ shifts });
    }

    if (p.action === "clicker") {
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const from = new Date(p.from), to = new Date(p.to);
      if (isNaN(+from) || isNaN(+to) || to <= from || +to - +from > 93 * DAY) return json({ error: "Bad date range" }, 400);
      const shifts = await checkin("portal_clicker", { p_key: key, p_venue: p.venue_id, p_from: from.toISOString(), p_to: to.toISOString() });
      return json({ shifts });
    }

    if (p.action === "live") {
      // Hub "Live capacity" tile: every venue's live door count. Fort Green staff only
      // (clients see their own venue in the portal's Live now tab via "venue_live").
      if (isStaff !== true) return json({ staff: false, venues: 0, shifts: [] });
      const { data: vs, error } = await user.from("cp_venues").select("venue_id").eq("active", true);
      if (error) throw error;
      const ids = (vs ?? []).map((v) => v.venue_id);
      if (!ids.length) return json({ staff: isStaff === true, venues: 0, shifts: [] });
      const shifts = await checkin("portal_live", { p_key: key, p_venues: ids });
      // Use the venue capacity set in the portal when there is one, so the hub tile matches the portal's Live now tab.
      const { data: caps } = await admin.from("cp_venues").select("venue_id,capacity").in("venue_id", ids).not("capacity", "is", null);
      const capOf = new Map((caps ?? []).map((c) => [c.venue_id, c.capacity]));
      for (const s of shifts ?? []) if (capOf.has(s.venue_id)) s.capacity = capOf.get(s.venue_id);
      return json({ staff: isStaff === true, venues: ids.length, shifts, at: new Date().toISOString() });
    }

    if (p.action === "night_reports") {
      // Portal Night reports tab: shift leaders' end of night reports, only once a coordinator has verified them.
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const from = new Date(p.from), to = new Date(p.to);
      if (isNaN(+from) || isNaN(+to) || to <= from || +to - +from > 93 * DAY) return json({ error: "Bad date range" }, 400);
      const reports = await checkin("portal_night_reports", { p_key: key, p_venue: p.venue_id, p_from: from.toISOString(), p_to: to.toISOString() });
      return json({ reports });
    }

    if (p.action === "venue_live") {
      // Live view for one venue: shifts running now (or starting within the hour) plus the venue capacity set in the portal.
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const { data: v } = await admin.from("cp_venues").select("capacity,warn_pct").eq("venue_id", p.venue_id).maybeSingle();
      const shifts = await checkin("portal_live", { p_key: key, p_venues: [p.venue_id] });
      return json({ shifts, capacity: v?.capacity ?? null, warn_pct: v?.warn_pct ?? 90, at: new Date().toISOString() });
    }

    if (p.action === "venue_geo") {
      // Portal weather tile: the venue's name, address and map pin from Staff Check-In.
      // Also the venue type (pubs get wind warnings) and the awning wind rating the client set, if any.
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const g = await checkin("portal_venue_geo", { p_key: key, p_venue: p.venue_id });
      const { data: v } = await admin.from("cp_venues").select("awning_mph,awning_set_by,awning_set_at").eq("venue_id", p.venue_id).maybeSingle();
      return json(g ? { ...g, awning_mph: v?.awning_mph ?? null, awning_set_by: v?.awning_set_by ?? null, awning_set_at: v?.awning_set_at ?? null } : g);
    }

    if (p.action === "wind_history") {
      // Portal Weather tab: wind warning emails sent for this venue in the last 60 days.
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const since = new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10);
      const { data, error } = await admin.from("wind_alerts").select("for_date,level,peak_mph,sent_at")
        .eq("venue_id", p.venue_id).gte("for_date", since).order("for_date", { ascending: false }).limit(30);
      if (error) throw error;
      return json({ alerts: data ?? [] });
    }

    if (p.action === "set_awning") {
      // Anyone with access to the venue can set its awning's wind rating (10 to 50 mph), or clear it with null.
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const r = p.awning_mph === null || p.awning_mph === "" ? null : Number(p.awning_mph);
      if (r !== null && (!Number.isInteger(r) || r < 10 || r > 50)) return json({ error: "Enter a whole number of miles per hour between 10 and 50, or leave it blank." }, 400);
      const { data, error } = await admin.from("cp_venues").update({ awning_mph: r, awning_set_by: r === null ? null : email, awning_set_at: r === null ? null : new Date().toISOString() })
        .eq("venue_id", p.venue_id).select("venue_id");
      if (error) throw error;
      if (!data?.length) return json({ error: "This venue isn’t set up in the portal yet." }, 404);
      return json({ ok: true, awning_mph: r });
    }

    if (p.action === "set_capacity") {
      if (isStaff !== true) return json({ error: "Only Fort Green staff can do this." }, 403);
      if (!isUuid(p.venue_id)) return json({ error: "Bad venue" }, 400);
      const cap = p.capacity === null || p.capacity === "" ? null : Number(p.capacity);
      const warn = Number(p.warn_pct ?? 90);
      if (cap !== null && (!Number.isInteger(cap) || cap < 1 || cap > 200000)) return json({ error: "Capacity must be a whole number between 1 and 200,000, or blank." }, 400);
      if (!Number.isInteger(warn) || warn < 50 || warn > 100) return json({ error: "Warning level must be between 50% and 100%." }, 400);
      const { data, error } = await admin.from("cp_venues").update({ capacity: cap, warn_pct: warn, capacity_set_by: email, capacity_set_at: new Date().toISOString() })
        .eq("venue_id", p.venue_id).select("venue_id,capacity,warn_pct").single();
      if (error) throw error;
      return json({ venue: data });
    }

    if (p.action === "request_staff") {
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      const extra = Number(p.extra);
      if (!Number.isInteger(extra) || extra < 1 || extra > 50) return json({ error: "Choose between 1 and 50 extra staff." }, 400);
      if (!isUuid(p.job_id)) return json({ error: "Pick a shift." }, 400);
      const now = Date.now();
      const shifts = await checkin("portal_schedule", {
        p_key: key, p_venue: p.venue_id, p_from: new Date(now).toISOString(), p_to: new Date(now + 62 * DAY).toISOString(),
      });
      const job = (shifts || []).find((s: any) => s.id === p.job_id);
      if (!job) return json({ error: "That shift isn't open for changes (it may have finished or be more than 2 months away)." }, 400);
      const note = typeof p.note === "string" ? p.note.trim().slice(0, 1000) : null;
      const { data, error } = await admin.from("cp_staff_requests").insert({
        venue_id: p.venue_id, job_id: job.id, job_title: job.title, job_starts_at: job.starts_at, job_ends_at: job.ends_at,
        extra_staff: extra, note: note || null, requested_by: email, staff_needed_at_request: job.staff_needed,
      }).select().single();
      if (error) throw error;
      return json({ request: data });
    }

    if (p.action === "decide") {
      if (isStaff !== true) return json({ error: "Only Fort Green staff can do this." }, 403);
      if (!isUuid(p.request_id)) return json({ error: "Bad request id" }, 400);
      const { data: r } = await admin.from("cp_staff_requests").select("*").eq("id", p.request_id).single();
      if (!r) return json({ error: "Request not found" }, 404);
      if (r.status !== "pending") return json({ error: "This request has already been " + r.status + "." }, 409);
      const note = typeof p.note === "string" ? p.note.trim().slice(0, 1000) : null;
      let newNeeded: number | null = null;
      if (p.approve === true) {
        newNeeded = await checkin("portal_add_staff", { p_key: key, p_venue: r.venue_id, p_job: r.job_id, p_add: r.extra_staff });
      }
      const { data, error } = await admin.from("cp_staff_requests").update({
        status: p.approve === true ? "approved" : "declined", decided_by: email, decided_at: new Date().toISOString(),
        decision_note: note || null, new_staff_needed: newNeeded,
      }).eq("id", r.id).eq("status", "pending").select().single();
      if (error) throw error;
      return json({ request: data });
    }

    // ---- Guest lists (stored per shift in Staff Check-In; the door team checks guests in there) ----
    if (typeof p.action === "string" && p.action.startsWith("guest")) {
      if (!(await canVenue(p.venue_id))) return json({ error: "Not allowed" }, 403);
      if (!isUuid(p.job_id)) return json({ error: "Pick a shift." }, 400);
      const base = { p_key: key, p_venue: p.venue_id, p_job: p.job_id };
      if (p.action === "guests") return json(await checkin("portal_guests", base));
      if (p.action === "guest_add") {
        if (!Array.isArray(p.rows) || !p.rows.length) return json({ error: "Add at least one guest." }, 400);
        if (p.rows.length > 1000) return json({ error: "Add up to 1,000 guests at a time." }, 400);
        const rows = p.rows.map((r: any) => ({
          name: String(r?.name ?? "").slice(0, 120), email: String(r?.email ?? "").slice(0, 200),
          plus_ones: String(r?.plus_ones ?? "0").slice(0, 3), note: String(r?.note ?? "").slice(0, 300),
        }));
        return json(await checkin("portal_guest_add", { ...base, p_rows: rows, p_by: email, p_source: p.source === "csv" ? "csv" : "client" }));
      }
      if (p.action === "guest_remove") {
        if (!isUuid(p.guest_id)) return json({ error: "Bad guest" }, 400);
        return json({ totals: await checkin("portal_guest_remove", { ...base, p_guest: p.guest_id }) });
      }
      if (p.action === "guest_resend") {
        if (!isUuid(p.guest_id)) return json({ error: "Bad guest" }, 400);
        await checkin("portal_guest_resend", { ...base, p_guest: p.guest_id });
        return json({ ok: true });
      }
      if (p.action === "guest_signup") {
        const cap = p.cap === null || p.cap === "" || p.cap === undefined ? null : Number(p.cap);
        const plus = Number(p.max_plus ?? 1);
        if (cap !== null && (!Number.isInteger(cap) || cap < 1 || cap > 5000)) return json({ error: "Limit must be a whole number between 1 and 5,000, or blank." }, 400);
        if (!Number.isInteger(plus) || plus < 0 || plus > 10) return json({ error: "Plus-ones must be between 0 and 10." }, 400);
        return json({ signup: await checkin("portal_guest_signup", { ...base, p_open: p.open !== false, p_cap: cap, p_max_plus: plus, p_by: email }) });
      }
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || "Something went wrong." }, 500);
  }
});
