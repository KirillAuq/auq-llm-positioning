import { MAX_CLAIM_CHARS, MAX_CLAIMS, MAX_URLS } from "@/lib/defaults";
import { handle, HttpError } from "@/lib/server/http";
import { db, getUser, ok, requireUser, supabaseConfigured } from "@/lib/server/supabase";

export const dynamic = "force-dynamic";

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const texts = (v: unknown, count: number, max: number) =>
  (Array.isArray(v) ? v : []).map((x) => text(x, max)).filter(Boolean).slice(0, count);

function domainOf(url: string) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Records what a visitor asked to have audited. Signed-in team members are not leads. */
export async function POST(req: Request) {
  return handle(async () => {
    if (!supabaseConfigured() || (await getUser(req))) return { saved: false };
    const body = await req.json();
    const urls = texts(body.urls, MAX_URLS, 500);
    if (!urls.length) throw new HttpError(400, "A brand URL is required");
    const email = text(body.email, 254).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "That email address doesn't look right. Fix it or leave it blank.");
    const row = ok(await db().from("leads").insert({
      email: email || null,
      name: text(body.name, 200),
      llms_txt: text(body.llmsTxt, 500),
      domain: domainOf(urls[0]),
      urls,
      brand_hint: text(body.brandHint, 200),
      positioning_doc: text(body.positioningDoc, 200_000),
      claims: texts(body.claims, MAX_CLAIMS, MAX_CLAIM_CHARS),
      user_agent: text(req.headers.get("user-agent"), 400) || null,
    }).select("id").single());
    return { saved: true, id: row?.id as string | undefined };
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Attaches the finished report to a visitor's record, so the admin can see what they saw.
 * Open to visitors, but only with the record's own id, which only the browser that created it
 * was given, and only once: a record that already has a report keeps it.
 */
export async function PATCH(req: Request) {
  return handle(async () => {
    if (!supabaseConfigured()) return { saved: false };
    const body = await req.json();
    const report = body.report;
    if (typeof body.id !== "string" || !UUID.test(body.id)) throw new HttpError(400, "Missing id");
    if (!report || typeof report !== "object" || !Array.isArray(report.questions) || typeof report.brandName !== "string") {
      throw new HttpError(400, "That doesn't look like a report.");
    }
    const updated = ok(await db().from("leads").update({ report, report_at: new Date().toISOString() }).eq("id", body.id).is("report_at", null).select("id"));
    return { saved: !!updated?.length };
  });
}

/** Admin only. The list leaves the reports themselves out; ?id= returns one record's report. */
export async function GET(req: Request) {
  return handle(async () => {
    await requireUser(req, "admin");
    const id = new URL(req.url).searchParams.get("id");
    if (id) {
      if (!UUID.test(id)) throw new HttpError(400, "Invalid id");
      const row = ok(await db().from("leads").select("report").eq("id", id).maybeSingle());
      if (!row?.report) throw new HttpError(404, "There is no report for this visitor audit.");
      return { report: row.report };
    }
    const leads = ok(await db().from("leads")
      .select("id, created_at, name, email, domain, urls, llms_txt, brand_hint, positioning_doc, claims, report_at")
      .order("created_at", { ascending: false }).limit(1000)) ?? [];
    return { leads };
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    await requireUser(req, "admin");
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new HttpError(400, "Missing id");
    ok(await db().from("leads").delete().eq("id", id));
    return { deleted: true };
  });
}
