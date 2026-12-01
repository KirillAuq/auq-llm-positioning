import { randomBytes } from "node:crypto";
import { claimScore } from "../shared";
import type { Report, User } from "../types";
import { db, ok } from "./supabase";

/** Saves a finished report to the team's reports, under a client or under none. */
export async function saveTeamReport(report: Report, user: Pick<User, "id" | "email">, clientId: string | null) {
  ok(await db().from("reports").upsert({
    id: report.id,
    client_id: clientId,
    created_by: user.id,
    created_by_email: user.email,
    brand_name: String(report.brandName ?? "").slice(0, 200),
    domain: String(report.domain ?? "").slice(0, 200),
    summary: { gaps: report.gapReport?.gaps?.length ?? 0, claimsPct: claimScore(report.claims ?? []).pct },
    data: report,
    created_at: report.createdAt,
  }));
}

/** Turns a report's public client link on (returning its token) or off. Turning it on twice keeps the same link. */
export async function setShared(reportId: string, share: boolean): Promise<string | null> {
  const row = ok(await db().from("reports").select("share_token").eq("id", reportId).maybeSingle());
  if (!row) return null;
  if (!share) {
    ok(await db().from("reports").update({ share_token: null }).eq("id", reportId));
    return null;
  }
  if (row.share_token) return row.share_token;
  const token = randomBytes(18).toString("base64url");
  ok(await db().from("reports").update({ share_token: token }).eq("id", reportId));
  return token;
}

/** The report behind a public link, with the pasted positioning doc left out: a client link shows the report, not the team's inputs. */
export async function sharedReport(token: string): Promise<Report | null> {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  const row = ok(await db().from("reports").select("data").eq("share_token", token).maybeSingle());
  return row ? { ...(row.data as Report), positioningDoc: "" } : null;
}

export const reportLinks = (origin: string, reportId: string, shareToken?: string | null) => ({
  team: `${origin}/reports?open=${reportId}`,
  client: shareToken ? `${origin}/r/${shareToken}` : null,
  markdown: shareToken ? `${origin}/api/share?token=${shareToken}&format=md` : null,
});
