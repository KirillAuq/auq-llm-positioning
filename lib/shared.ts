// Pure helpers used on both sides: by the browser when it runs an audit, and by the
// server when it runs one as a background job.

import { MAX_CLAIM_CHARS, MAX_CLAIMS } from "./defaults";
import { PROVIDER_LABEL, PROVIDERS, SIMILARITY_LABEL, VERDICT_LABEL } from "./types";
import type { Answer, ClaimCheck, ClaimResult, Provider, Question, Report } from "./types";

export function domainOf(url: string) {
  try {
    return new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export interface AuditInput {
  urls: string[];
  positioningDoc: string;
  brandHint: string;
  /** Optional. Statements the brand believes about itself, each put to every LLM as true or false. */
  claims: string[];
  /**
   * Optional. Where to look for the site's llms.txt: the file's URL, or any URL on the
   * site. If one is found it joins the brand's own material.
   */
  llmsTxt?: string;
  /** True when the person gave the llms.txt address themselves, so a miss is worth telling them about. */
  llmsTxtGiven?: boolean;
}

/** One claim per line; bullets and numbering are stripped, duplicates and blanks dropped. */
export function parseClaims(text: string): string[] {
  const seen = new Set<string>();
  return text
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim().slice(0, MAX_CLAIM_CHARS))
    .filter((l) => l && !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()))
    .slice(0, MAX_CLAIMS);
}

export const claimQuestion = (brand: string, claim: string) =>
  `Here is a statement about ${brand}:

"${claim}"

From what you know, is this statement true? Start your reply with exactly one word on its own line: TRUE, FALSE or UNSURE. Use UNSURE if you do not know the brand well enough or cannot tell; do not guess. Use FALSE if any part of the statement is wrong. Then give your reason in no more than two sentences.`;

/** The verdict is the LLM's own first word, read as-is, so no other model interprets the answer. */
export function readVerdict(answer: Answer): ClaimResult {
  if (!answer.ok || !answer.text) return { reason: `No answer: ${answer.error ?? "empty reply"}` };
  const lines = answer.text.split("\n").map((l) => l.trim()).filter(Boolean);
  const m = /^[\s*_#>"'`]*(true|false|unsure)\b[\s*_"'`.:,;—–-]*/i.exec(lines[0] ?? "");
  if (!m) return { reason: `No verdict: the reply did not start with TRUE, FALSE or UNSURE. It said: ${answer.text}`, citations: answer.citations };
  const rest = [lines[0].slice(m[0].length), ...lines.slice(1)].join(" ").trim();
  return { verdict: m[1].toLowerCase() as ClaimResult["verdict"], reason: rest, citations: answer.citations };
}

export interface ClaimScore { confirmed: number; denied: number; unsure: number; answered: number; pct: number | null }

/** Share of answered checks where the LLM said TRUE. Pass a provider for that LLM's score alone. */
export function claimScore(claims: ClaimCheck[], provider?: Provider): ClaimScore {
  const s: ClaimScore = { confirmed: 0, denied: 0, unsure: 0, answered: 0, pct: null };
  for (const c of claims) {
    for (const p of provider ? [provider] : PROVIDERS) {
      const v = c.results[p]?.verdict;
      if (!v) continue;
      s.answered++;
      if (v === "true") s.confirmed++;
      else if (v === "false") s.denied++;
      else s.unsure++;
    }
  }
  s.pct = s.answered ? Math.round((s.confirmed / s.answered) * 100) : null;
  return s;
}

/** One line per LLM that had to answer on its fallback model, so the reader knows which model they are looking at. */
export function fallbackNotes(questions: Question[]): string[] {
  return PROVIDERS.flatMap((p) => {
    const hit = questions.map((q) => q.answers[p]).filter((a) => a?.fallback);
    if (!hit.length) return [];
    const { from, reason } = hit[0]!.fallback!;
    return [`${PROVIDER_LABEL[p]} answered ${hit.length} of ${questions.length} questions on its fallback model ${hit[0]!.model}, because ${from} failed: ${reason}`];
  });
}

export function reportToMarkdown(r: Report): string {
  const L: string[] = [];
  const present = PROVIDERS.filter((p) => r.views[p]);
  const bullets = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join("\n") : "- _None_");
  L.push(`# LLM positioning audit: ${r.brandName}`, "");
  L.push(`${r.domain} · ${new Date(r.createdAt).toLocaleString()} · web search ${r.settings.webSearch ? "on" : "off"}`, "");
  L.push(`Models: ${present.map((p) => `${PROVIDER_LABEL[p]} \`${r.settings.models[p]}\``).join(", ")}; analyst \`${r.settings.models.deepinfra}\``, "");
  if (r.notes.length) L.push("## Notes", bullets(r.notes), "");

  if (r.gapReport) {
    const g = r.gapReport;
    L.push("## Brand vs LLMs: positioning gaps", "", g.headline, "");
    for (const p of present) if (g.perLlm[p]) L.push(`- **${PROVIDER_LABEL[p]}** (${g.perLlm[p]!.rating}): ${g.perLlm[p]!.note}`);
    L.push("");
    g.gaps.forEach((gap, i) => {
      L.push(`### ${i + 1}. ${gap.topic} (${gap.severity}, ${gap.type})`, "");
      L.push(`**Brand says:** ${gap.brandSays}${gap.brandSource ? ` _(${gap.brandSource})_` : ""}`, "");
      for (const p of PROVIDERS) if (gap.llmSays[p]) L.push(`**${PROVIDER_LABEL[p]} says:** ${gap.llmSays[p]}`, "");
      L.push(`**Why it matters:** ${gap.whyItMatters}`, "", `**Suggested fix:** ${gap.suggestedFix}`, "");
    });
    L.push("### Where the LLMs match the brand", bullets(g.aligned), "");
  }

  if (r.claims?.length) {
    const fmt = (s: ClaimScore) => (s.pct === null ? "no answers" : `${s.pct}% (${s.confirmed} of ${s.answered} confirmed, ${s.denied} false, ${s.unsure} unsure)`);
    const asked = PROVIDERS.filter((p) => r.claims!.some((c) => c.results[p]));
    L.push("## Claims check", "", "_Each claim was put to each LLM as a direct true/false question. \"True\" means the LLM confirms the claim, not that it has been verified._", "");
    L.push(`**Overall score:** ${fmt(claimScore(r.claims))}`, "");
    for (const p of asked) L.push(`- **${PROVIDER_LABEL[p]}:** ${fmt(claimScore(r.claims, p))}`);
    L.push("", `| Claim | ${asked.map((p) => PROVIDER_LABEL[p]).join(" | ")} |`, `| --- | ${asked.map(() => "---").join(" | ")} |`);
    const cell = (x?: ClaimResult) => (x?.verdict ? VERDICT_LABEL[x.verdict] : "No answer");
    for (const c of r.claims) L.push(`| ${c.claim.replace(/\|/g, "\\|")} | ${asked.map((p) => cell(c.results[p])).join(" | ")} |`);
    L.push("");
    for (const c of r.claims) {
      L.push(`### ${c.claim}`, "");
      for (const p of asked) L.push(`- **${PROVIDER_LABEL[p]}** (${cell(c.results[p])}): ${c.results[p]?.reason ?? ""}`);
      L.push("");
    }
  }

  if (r.comparisons?.length) {
    L.push("## Question by question: brand vs LLMs", "");
    for (const c of r.comparisons) {
      const q = r.questions.find((x) => x.id === c.questionId);
      if (!q) continue;
      L.push(`### ${q.text}`, "", q.kind === "generated" ? "_Follow-up question_" : "_Fixed question_", "", `**What the brand says:** ${c.brandSays}`, "");
      for (const p of PROVIDERS) {
        const e = c.llms[p];
        if (e) L.push(`- **${PROVIDER_LABEL[p]}** (${SIMILARITY_LABEL[e.similarity]}): ${[e.llmSays, e.note].filter(Boolean).join(" — ")}`);
      }
      L.push("");
    }
  }

  L.push("## How each LLM sees the brand", "");
  for (const p of present) {
    const v = r.views[p]!;
    L.push(`### ${PROVIDER_LABEL[p]}`, "", v.summary, "", `- **Category:** ${v.category}`, `- **Recognition:** ${v.recognition}. ${v.recognitionNote}`);
    const rows: [string, string[]][] = [
      ["Best for", v.targetUsers], ["Not for", v.notFor], ["Use cases", v.useCases],
      ["Features", v.features], ["Advantages", v.advantages], ["Competitors named", v.competitors],
    ];
    for (const [label, items] of rows) L.push(`- **${label}:** ${items.join("; ") || "none given"}`);
    L.push("");
  }

  if (r.self) {
    const s = r.self;
    const claims = (items: { claim: string; source: string }[]) =>
      bullets(items.map((c) => `${c.claim}${c.source ? ` _(${c.source})_` : ""}`));
    L.push("## How the brand describes itself", "", "_From the supplied URLs and positioning doc only._", "", `**${s.oneLiner}**`, "", s.summary, "");
    L.push(`**Category:** ${s.category}`, "", "### Target users", claims(s.targetUsers), "", "### Not for", claims(s.notFor), "");
    L.push("### Use cases", claims(s.useCases), "", "### Features", claims(s.features), "", "### Differentiators", claims(s.differentiators), "");
    L.push(`**Competitors named:** ${s.competitorsMentioned.join(", ") || "none"}`, "", "### Not stated in the material", bullets(s.notStated), "");
  }

  L.push("## Questions and raw answers", "");
  for (const q of r.questions) {
    L.push(`### ${q.text}`, "", q.kind === "generated" ? `_Generated follow-up. ${q.rationale ?? ""}_` : "_Fixed question_", "");
    for (const p of PROVIDERS) {
      const a = q.answers[p];
      if (!a) continue;
      L.push(`#### ${PROVIDER_LABEL[p]}`, "", a.ok ? a.text! : `_No answer: ${a.error}_`, "");
      if (a.citations?.length) L.push("Sources: " + a.citations.map((c) => `[${c.title || c.url}](${c.url})`).join(", "), "");
    }
  }
  return L.join("\n");
}
