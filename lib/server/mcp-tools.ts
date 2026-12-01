// The tools the team's AI assistant sees when it connects to this app.

import { MAX_CLAIMS, MAX_URLS } from "../defaults";
import { claimScore, parseClaims, reportToMarkdown } from "../shared";
import type { Client, Report, ReportSummary, User } from "../types";
import { auditStatus, createAudit, kick } from "./audit";
import { reportLinks, setShared } from "./reports";
import { db, ok } from "./supabase";

interface Tool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  run: (args: Record<string, unknown>, ctx: { user: User; origin: string }) => Promise<string>;
}

/** A problem with what was asked, said back to the assistant so it can fix the call or tell the person. */
class ToolError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const uuid = (v: unknown, what: string) => {
  const id = text(v);
  if (!UUID.test(id)) throw new ToolError(`${what} is missing or is not a valid id.`);
  return id;
};
const urlOk = (v: string) => {
  try {
    return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).hostname.includes(".") && !/\s/.test(v);
  } catch {
    return false;
  }
};

const clients = async (): Promise<Client[]> => ok(await db().from("clients").select("id, name, created_at").order("name")) ?? [];

async function findClient(name: string, create: boolean): Promise<Client | null> {
  const all = await clients();
  const hit = all.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (hit || !create) return hit ?? null;
  return ok(await db().from("clients").insert({ name: name.slice(0, 120) }).select("id, name, created_at").single());
}

function summary(r: Report): string {
  const L: string[] = [`# ${r.brandName}${r.domain ? ` (${r.domain})` : ""}`, ""];
  if (r.gapReport) {
    L.push(r.gapReport.headline, "");
    for (const [p, v] of Object.entries(r.gapReport.perLlm)) L.push(`- ${p}: ${v.rating}. ${v.note}`);
    L.push("", `Positioning gaps found: ${r.gapReport.gaps.length}`);
    r.gapReport.gaps.slice(0, 5).forEach((g, i) => L.push(`${i + 1}. [${g.severity}] ${g.topic}`));
  }
  if (r.claims?.length) {
    const s = claimScore(r.claims);
    L.push("", `Claims check: ${s.pct ?? "–"}% confirmed (${s.confirmed} of ${s.answered} answers; ${s.denied} false, ${s.unsure} unsure)`);
  }
  if (r.notes.length) L.push("", "Notes on this run:", ...r.notes.map((n) => `- ${n}`));
  return L.join("\n");
}

const linkLines = (l: ReturnType<typeof reportLinks>) => [
  `Team view (needs a team login): ${l.team}`,
  l.client ? `Client link, the HTML report, safe to send to the client (no login needed): ${l.client}` : "Client link: not created. Use share_report to create one.",
  l.markdown ? `Markdown file download: ${l.markdown}` : "",
].filter(Boolean).join("\n");

export const TOOLS: Tool[] = [
  {
    name: "run_audit",
    description: [
      "Start an LLM positioning audit: asks ChatGPT, Claude and Gemini about a brand and reports where their answers differ from the brand's own positioning. Takes several minutes and runs in the background.",
      "BEFORE calling, ask the person for each of these and tell them all are optional: (1) homepage URL, (2) product pages (up to 4 URLs), (3) custom claims to verify, one per line, (4) a custom description of the brand in their own words, (5) their llms.txt address. Also ask which client to file the report under.",
      "ALWAYS call first WITHOUT confirmed. That starts nothing: it returns a summary of what would run and anything that looks wrong. Show that summary to the person and ask them to confirm. Only after they say yes, call again with the same inputs and confirmed: true.",
      "After it starts, use get_audit with the returned audit_id to follow progress and collect the result.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        homepage: { type: "string", description: "The brand's homepage URL. Optional, but without it a description is required and the brand name must be given." },
        product_pages: { type: "array", items: { type: "string" }, description: "Up to 4 URLs of product, solution or use-case pages. Optional." },
        claims: { type: "string", description: `Claims to verify, one per line (up to ${MAX_CLAIMS}). Each is put to every LLM as a true/false question. Optional.` },
        description: { type: "string", description: "The brand's own description or positioning, in the team's words. Used as the reference for what the brand says about itself. Optional." },
        llms_txt: { type: "string", description: "Address of the brand's llms.txt. Optional: if left out and a homepage is given, one is looked for at the site root." },
        brand_name: { type: "string", description: "The brand name. Optional when a homepage is given (it is detected); required when there is no homepage." },
        client: { type: "string", description: "Name of the client to file the report under. Created if it does not exist. Optional." },
        confirmed: { type: "boolean", description: "Set true only after the person has reviewed the summary from a first call and agreed." },
      },
      additionalProperties: false,
    },
    async run(a, { user, origin }) {
      const homepage = text(a.homepage);
      const pages = (Array.isArray(a.product_pages) ? a.product_pages : []).map(text).filter(Boolean);
      const claims = parseClaims(text(a.claims));
      const description = text(a.description);
      const llms = text(a.llms_txt);
      const brand = text(a.brand_name);
      const client = text(a.client);

      const problems: string[] = [];
      if (!homepage && !description) problems.push("Give at least a homepage URL or a description; with neither there is nothing to compare the LLMs' answers against.");
      if (!homepage && description && !brand) problems.push("With no homepage, the brand name is needed so the questions can name the brand.");
      if (homepage && !urlOk(homepage)) problems.push(`The homepage "${homepage}" does not look like a web address.`);
      for (const p of pages) if (!urlOk(p)) problems.push(`The product page "${p}" does not look like a web address.`);
      if (pages.length > MAX_URLS - 1) problems.push(`At most ${MAX_URLS - 1} product pages can be used; ${pages.length} were given.`);
      if (llms && !urlOk(llms)) problems.push(`The llms.txt address "${llms}" does not look like a web address.`);

      const cautions: string[] = [];
      if (homepage && !pages.length) cautions.push("No product pages: the brand's side rests on the homepage" + (description ? " and the description." : " alone."));
      if (!description) cautions.push("No custom description: the brand's positioning is taken only from what the pages say.");
      if (!claims.length) cautions.push("No claims: the report will have no claims check.");
      if (!llms) cautions.push(homepage ? "No llms.txt address: one is looked for at the site root and used if found." : "No llms.txt: none is used.");
      if (!client) cautions.push("No client: the report is saved without one and can be filed later.");
      const existing = client ? await findClient(client, false) : null;

      const review = [
        `- Homepage: ${homepage || "not given"}`,
        `- Product pages: ${pages.length ? pages.join(", ") : "none"}`,
        `- Claims to verify (${claims.length}): ${claims.length ? "\n" + claims.map((c) => `    - ${c}`).join("\n") : "none"}`,
        `- Custom description: ${description ? `${description.length.toLocaleString()} characters, starting "${description.slice(0, 120)}${description.length > 120 ? "…" : ""}"` : "none"}`,
        `- llms.txt: ${llms || (homepage ? "not given (will be looked for automatically)" : "none")}`,
        `- Brand name: ${brand || "detected from the material"}`,
        `- Client: ${client ? `${client}${existing ? "" : " (new client, will be created)"}` : "none"}`,
      ].join("\n");

      if (problems.length) {
        return `Nothing was started. These need fixing first:\n${problems.map((p) => `- ${p}`).join("\n")}\n\nWhat was given:\n${review}`;
      }
      if (a.confirmed !== true) {
        return [
          "Nothing has been started yet. Show this to the person and ask them to confirm or change it:",
          "", review, "",
          cautions.length ? `Worth pointing out (all are fine to leave as they are):\n${cautions.map((c) => `- ${c}`).join("\n")}\n` : "",
          "The audit takes several minutes and uses the team's LLM credits. If they confirm, call run_audit again with the same inputs and confirmed: true.",
        ].join("\n");
      }

      const clientRow = client ? await findClient(client, true) : null;
      const id = await createAudit({
        urls: [homepage, ...pages].filter(Boolean).slice(0, MAX_URLS),
        positioningDoc: description,
        brandHint: brand,
        claims,
        llmsTxt: llms || homepage || undefined,
        llmsTxtGiven: !!llms,
        clientId: clientRow?.id ?? null,
      }, user);
      await kick(origin, id);
      return `The audit has started.\naudit_id: ${id}\n\nIt runs in the background and usually takes a few minutes. Call get_audit with this audit_id to check on it; wait about a minute between checks. Tell the person it is running and that they do not need to keep anything open.`;
    },
  },
  {
    name: "get_audit",
    description: "Check a running audit started with run_audit. Returns its progress, or, once finished, a summary of the report, the client link to the HTML report, and the report_id for get_report. Wait about a minute between checks.",
    inputSchema: { type: "object", properties: { audit_id: { type: "string", description: "The audit_id returned by run_audit." } }, required: ["audit_id"], additionalProperties: false },
    async run(a, { origin }) {
      const s = await auditStatus(uuid(a.audit_id, "audit_id"), origin);
      if (!s) throw new ToolError("No audit with that id was found.");
      if (s.status === "failed") return `The audit failed and no report was produced.\nReason: ${s.error ?? "unknown"}\n\nTell the person the reason. If it can be fixed (for example a page that could not be read), they can run it again.`;
      if (s.status === "running") return `Still running: step ${s.step} of ${s.steps} (${s.doing}).${s.stalled ? " It had stalled and has been restarted." : ""}\nCheck again in about a minute.`;
      const row = ok(await db().from("reports").select("data").eq("id", s.reportId!).maybeSingle());
      if (!row) throw new ToolError("The audit finished but its report is no longer there.");
      // A finished audit gets its client link straight away, since sending the report on is the point of running it from here.
      const token = await setShared(s.reportId!, true);
      return [
        "The audit is finished.", `report_id: ${s.reportId}`, "", linkLines(reportLinks(origin, s.reportId!, token)), "",
        summary(row.data as Report), "",
        "Give the person the client link. For the full report as Markdown (to save as a .md file), call get_report with this report_id.",
      ].join("\n");
    },
  },
  {
    name: "list_reports",
    description: "List the team's saved audit reports, newest first, optionally for one client. Returns each report's id, brand, date, client and headline numbers.",
    inputSchema: { type: "object", properties: { client: { type: "string", description: "Only reports filed under this client name. Optional." } }, additionalProperties: false },
    async run(a) {
      const all = await clients();
      const name = text(a.client);
      const wanted = name ? all.find((c) => c.name.toLowerCase() === name.toLowerCase()) : null;
      if (name && !wanted) return `There is no client called "${name}". Clients: ${all.map((c) => c.name).join(", ") || "none yet"}.`;
      let q = db().from("reports").select("id, created_at, brand_name, domain, client_id, created_by_email, summary").order("created_at", { ascending: false }).limit(100);
      if (wanted) q = q.eq("client_id", wanted.id);
      const rows = (ok(await q) ?? []) as ReportSummary[];
      if (!rows.length) return "No reports found.";
      return rows.map((r) => {
        const client = all.find((c) => c.id === r.client_id)?.name ?? "no client";
        const claims = r.summary?.claimsPct != null ? `, claims ${r.summary.claimsPct}% confirmed` : "";
        return `- ${r.brand_name} (${r.domain || "no site"}) · ${r.created_at.slice(0, 10)} · ${client} · ${r.summary?.gaps ?? 0} gaps${claims} · report_id: ${r.id}`;
      }).join("\n");
    },
  },
  {
    name: "get_report",
    description: "Get one saved report in full as Markdown, ready to save as a .md file, with its links. Includes the client link to the HTML report when one exists.",
    inputSchema: { type: "object", properties: { report_id: { type: "string", description: "The report's id, from list_reports or get_audit." } }, required: ["report_id"], additionalProperties: false },
    async run(a, { origin }) {
      const id = uuid(a.report_id, "report_id");
      const row = ok(await db().from("reports").select("data, share_token").eq("id", id).maybeSingle());
      if (!row) throw new ToolError("No report with that id was found.");
      return `${linkLines(reportLinks(origin, id, row.share_token))}\n\nThe full report follows as Markdown. To give the person a file, save everything below the line as "${(row.data as Report).brandName.replace(/[^\w-]+/g, "-").toLowerCase() || "report"}-positioning-audit.md".\n\n---\n\n${reportToMarkdown(row.data as Report)}`;
    },
  },
  {
    name: "share_report",
    description: "Create or remove a report's client link: a public web page showing the report as it looks in the app, which anyone with the link can open without logging in. Use share: false to switch the link off, which stops it working for everyone.",
    inputSchema: { type: "object", properties: { report_id: { type: "string" }, share: { type: "boolean", description: "true to create the link (default), false to remove it." } }, required: ["report_id"], additionalProperties: false },
    async run(a, { origin }) {
      const id = uuid(a.report_id, "report_id");
      const exists = ok(await db().from("reports").select("id").eq("id", id).maybeSingle());
      if (!exists) throw new ToolError("No report with that id was found.");
      const token = await setShared(id, a.share !== false);
      return token ? linkLines(reportLinks(origin, id, token)) : "The client link has been removed. Anyone who had it can no longer open the report.";
    },
  },
  {
    name: "list_clients",
    description: "List the clients that reports can be filed under.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      const all = await clients();
      return all.length ? all.map((c) => `- ${c.name}`).join("\n") : "No clients yet. One is created when an audit is filed under a new client name.";
    },
  },
];

/** Runs a tool and reports how it went. A failure comes back as text the assistant can act on, not as a broken call. */
export async function callTool(name: string, args: unknown, ctx: { user: User; origin: string }): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `There is no tool called "${name}".`, isError: true };
  try {
    return { text: await tool.run((args && typeof args === "object" ? args : {}) as Record<string, unknown>, ctx), isError: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { text: err instanceof ToolError ? message : `Something went wrong on the server: ${message}`, isError: true };
  }
}
