import { handle, HttpError } from "@/lib/server/http";
import { saveTeamReport, setShared } from "@/lib/server/reports";
import { db, ok, requireUser } from "@/lib/server/supabase";
import type { Report } from "@/lib/types";

export const dynamic = "force-dynamic";

const LIST = "id, created_at, brand_name, domain, client_id, created_by_email, summary, share_token";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idParam = (req: Request) => {
  const id = new URL(req.url).searchParams.get("id");
  if (!id || !UUID.test(id)) throw new HttpError(400, "Missing or invalid report id");
  return id;
};

/** Team reports are shared: every team member sees all of them. With ?id= returns one report in full. */
export async function GET(req: Request) {
  return handle(async () => {
    await requireUser(req);
    if (new URL(req.url).searchParams.has("id")) {
      const row = ok(await db().from("reports").select("data").eq("id", idParam(req)).maybeSingle());
      if (!row) throw new HttpError(404, "That report no longer exists.");
      return { report: row.data as Report };
    }
    return { reports: ok(await db().from("reports").select(LIST).order("created_at", { ascending: false }).limit(1000)) ?? [] };
  });
}

export async function POST(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    const body = await req.json();
    const report = body.report as Report;
    if (!report || !UUID.test(report.id ?? "") || !Array.isArray(report.questions)) throw new HttpError(400, "That doesn't look like a report.");
    const clientId = typeof body.clientId === "string" && UUID.test(body.clientId) ? body.clientId : null;
    await saveTeamReport(report, user, clientId);
    return { saved: true };
  });
}

/** Moves a report to another client (or to none), or switches its client link on or off. */
export async function PATCH(req: Request) {
  return handle(async () => {
    await requireUser(req);
    const body = await req.json();
    // { share: true | false } turns the report's public client link on or off.
    if (typeof body.share === "boolean") return { shareToken: await setShared(idParam(req), body.share) };
    const clientId = typeof body.clientId === "string" && UUID.test(body.clientId) ? body.clientId : null;
    ok(await db().from("reports").update({ client_id: clientId }).eq("id", idParam(req)));
    return { updated: true };
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    await requireUser(req);
    ok(await db().from("reports").delete().eq("id", idParam(req)));
    return { deleted: true };
  });
}
