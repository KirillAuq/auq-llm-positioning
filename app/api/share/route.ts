import { handle, HttpError } from "@/lib/server/http";
import { sharedReport } from "@/lib/server/reports";
import { reportToMarkdown } from "@/lib/shared";

export const dynamic = "force-dynamic";

/** A report behind its public client link: as data for the share page, or as a Markdown file with ?format=md. */
export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  const report = await sharedReport(params.get("token") ?? "").catch(() => null);
  if (params.get("format") === "md") {
    if (!report) return new Response("This link is no longer active.", { status: 404 });
    const name = `${report.brandName.replace(/[^\w-]+/g, "-").toLowerCase() || "report"}-positioning-audit.md`;
    return new Response(reportToMarkdown(report), { headers: { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${name}"` } });
  }
  return handle(async () => {
    if (!report) throw new HttpError(404, "This link is no longer active. Ask whoever sent it for a new one.");
    return { report };
  });
}
