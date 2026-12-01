// Runs an audit on the server as a background job.
//
// A whole audit takes several minutes, longer than one server call may run. So it is
// cut into steps: each call does one step, saves the work so far to the database, and
// then asks the server to start the next. Nothing has to stay open while it runs, and
// if a call dies the step it was on can simply be run again.

import { createHmac, randomUUID } from "node:crypto";
import { claimQuestion, domainOf, readVerdict } from "../shared";
import type { AuditInput } from "../shared";
import { PROVIDER_LABEL, PROVIDERS } from "../types";
import type { Answer, BrandSelf, ClaimCheck, GapReport, LlmView, Provider, Question, QuestionComparison, Report, ScrapedPage, Settings, User } from "../types";
import { analyzeCompare, analyzeGaps, analyzeQuestions, analyzeSelf, analyzeView } from "./analysis";
import { HttpError } from "./http";
import { ask } from "./providers";
import { saveTeamReport } from "./reports";
import { scrape, scrapeLlmsTxt } from "./scrape";
import { keySources, loadApp, resolveKey } from "./settings";
import { db, ok, serverSecret } from "./supabase";

export interface JobInput extends AuditInput { clientId?: string | null }

interface State {
  providers: Provider[];
  notes: string[];
  settings: Pick<Settings, "models" | "webSearch" | "includeDomain">;
  pages: ScrapedPage[];
  self?: BrandSelf;
  brandName: string;
  domain: string;
  brandInQuestion: string;
  fixed: Question[];
  generated: Question[];
  claims?: ClaimCheck[];
  views: Partial<Record<Provider, LlmView>>;
  comparisons: QuestionComparison[];
  gapReport?: GapReport;
}

interface Job { id: string; status: "running" | "done" | "failed"; step: number; attempts: number; input: JobInput; state: State; created_by: string | null; created_by_email: string | null; client_id: string | null }

/** A step left unfinished this long is taken to have died, and may be picked up again. */
const STALE_MS = 6 * 60_000;
/** How many times one step may be started before the audit is given up on. */
const MAX_ATTEMPTS = 3;

async function askAll(state: State, questions: Question[]) {
  const { settings } = await loadApp();
  // Every question goes to every LLM at once, so the step takes as long as the slowest answer, not the sum.
  await Promise.all(questions.flatMap((q) => state.providers.map(async (p) => {
    let answer: Answer;
    try {
      answer = await ask(p, { key: await resolveKey(p), model: settings.models[p], question: q.text, webSearch: settings.webSearch });
    } catch (err) {
      answer = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    q.answers[p] = answer;
  })));
}

const fill = (state: State, q: string) => q.replace(/\[brand\]/gi, state.brandInQuestion);

export const AUDIT_STEPS: { label: string; run: (job: Job) => Promise<void> }[] = [
  {
    label: "Reading the brand's own material",
    async run({ input, state }) {
      const { settings } = await loadApp();
      const sources = await keySources();
      if (sources.deepinfra === "missing") throw new HttpError(400, "No DeepInfra API key is set up. An admin can add one in Settings.");
      state.providers = PROVIDERS.filter((p) => sources[p] !== "missing");
      if (!state.providers.length) throw new HttpError(400, "No API key is set up for ChatGPT, Claude or Gemini. An admin can add one in Settings.");
      for (const p of PROVIDERS) if (!state.providers.includes(p)) state.notes.push(`${PROVIDER_LABEL[p]} was skipped: no API key configured.`);
      state.settings = { models: settings.models, webSearch: settings.webSearch, includeDomain: settings.includeDomain };

      const [pages, llms] = await Promise.all([
        Promise.all(input.urls.map((u) => scrape(u))),
        input.llmsTxt ? scrapeLlmsTxt(input.llmsTxt) : undefined,
      ]);
      for (const p of pages) {
        if (!p.ok) state.notes.push(`Could not read ${p.url}: ${p.error}`);
        else if (p.warning) state.notes.push(`${p.url}: ${p.warning}`);
      }
      if (llms?.ok) pages.push(llms);
      else if (llms && input.llmsTxtGiven) state.notes.push(`The llms.txt could not be used: ${llms.error}`);
      state.pages = pages;

      state.self = await analyzeSelf(pages, input.positioningDoc, input.brandHint);
      state.domain = input.urls[0] ? domainOf(input.urls[0]) : "";
      state.brandName = input.brandHint.trim() || state.self.brandName.trim() || state.domain || "the brand";
      state.brandInQuestion = settings.includeDomain && state.domain ? `${state.brandName} (${state.domain})` : state.brandName;
    },
  },
  {
    label: "Asking the fixed questions",
    async run({ state }) {
      const { settings } = await loadApp();
      state.fixed = settings.fixedQuestions.map((q, i) => ({ id: `f${i}`, kind: "fixed", text: fill(state, q), answers: {} }));
      await askAll(state, state.fixed);
      // An LLM that failed every question (bad key, wrong model ID) has nothing to analyse.
      for (const p of [...state.providers]) {
        const answers = state.fixed.map((q) => q.answers[p]);
        if (answers.every((a) => !a?.ok)) {
          state.providers = state.providers.filter((x) => x !== p);
          state.notes.push(`${PROVIDER_LABEL[p]} failed every question and was left out of the analysis: ${answers[0]?.error ?? "unknown error"}`);
        }
      }
      if (!state.providers.length) throw new HttpError(502, `None of the LLMs returned an answer. ${state.notes.at(-1) ?? ""}`);
    },
  },
  {
    label: "Writing and asking the follow-up questions",
    async run({ state }) {
      const { settings } = await loadApp();
      state.generated = [];
      if (settings.autoQuestionCount <= 0) return;
      try {
        const written = await analyzeQuestions(state.brandInQuestion, state.fixed, settings.autoQuestionCount);
        state.generated = written.map((q, i) => ({ id: `g${i}`, kind: "generated", text: fill(state, q.question), rationale: q.rationale, answers: {} }));
      } catch (err) {
        state.notes.push(`Follow-up questions could not be generated: ${err instanceof Error ? err.message : err}`);
        return;
      }
      await askAll(state, state.generated);
    },
  },
  {
    label: "Checking the claims",
    async run({ input, state }) {
      if (!input.claims.length) return;
      const { settings } = await loadApp();
      const checks: ClaimCheck[] = input.claims.map((claim, i) => ({ id: `c${i}`, claim, results: {} }));
      await Promise.all(checks.flatMap((c) => state.providers.map(async (p) => {
        let answer: Answer;
        try {
          answer = await ask(p, { key: await resolveKey(p), model: settings.models[p], question: claimQuestion(state.brandInQuestion, c.claim), webSearch: settings.webSearch });
        } catch (err) {
          answer = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        c.results[p] = readVerdict(answer);
      })));
      state.claims = checks;
    },
  },
  {
    label: "Summarising each LLM and scoring every question",
    async run({ input, state }) {
      const asked = [...state.fixed, ...state.generated];
      const batches: Question[][] = [];
      for (let i = 0; i < asked.length; i += 6) batches.push(asked.slice(i, i + 6));
      const scored: QuestionComparison[][] = [];
      await Promise.all([
        ...state.providers.map(async (p) => { state.views[p] = await analyzeView(state.brandName, p, asked); }),
        // The rest of the report stands without a batch, so a failed one is a note, not a stop.
        ...batches.map((batch, i) =>
          analyzeCompare(state.self!, input.positioningDoc, batch, state.providers)
            .then((c) => { scored[i] = c; })
            .catch((err) => { state.notes.push(`${batch.length} question(s) are missing from the question-by-question comparison, starting with "${batch[0].text}": ${err instanceof Error ? err.message : err}`); })),
      ]);
      state.comparisons = scored.flat();
    },
  },
  {
    label: "Finding the positioning gaps",
    async run({ input, state }) {
      state.gapReport = await analyzeGaps(state.self!, input.positioningDoc, state.views, [...state.fixed, ...state.generated], state.providers);
    },
  },
];

function toReport(job: Job): Report {
  const { input, state } = job;
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    urls: input.urls,
    positioningDoc: input.positioningDoc,
    brandName: state.brandName,
    domain: state.domain,
    settings: state.settings,
    pages: state.pages,
    self: state.self,
    questions: [...state.fixed, ...state.generated],
    views: state.views,
    comparisons: state.comparisons,
    claims: state.claims,
    gapReport: state.gapReport,
    notes: state.notes,
  };
}

/** Records a new audit. It does nothing until its first step is kicked off. */
export async function createAudit(input: JobInput, user: User): Promise<string> {
  const state: State = { providers: [], notes: [], settings: { models: {} as Settings["models"], webSearch: true, includeDomain: true }, pages: [], brandName: "", domain: "", brandInQuestion: "", fixed: [], generated: [], views: {}, comparisons: [] };
  const row = ok(await db().from("audits").insert({ input, state, client_id: input.clientId ?? null, created_by: user.id, created_by_email: user.email }).select("id").single());
  return row!.id;
}

/**
 * Runs the audit's next step, if nobody else is already running it.
 * Returns whether there is more to do after this.
 */
export async function runNextStep(id: string): Promise<"more" | "finished" | "busy"> {
  const now = new Date();
  const stale = new Date(now.getTime() - STALE_MS).toISOString();
  const claimed = ok(await db().from("audits").update({ claimed_at: now.toISOString() })
    .eq("id", id).eq("status", "running").or(`claimed_at.is.null,claimed_at.lt.${stale}`).select("*"));
  const job = claimed?.[0] as Job | undefined;
  if (!job) return "busy";

  // A step that keeps dying (usually the server call running out of time) must not be retried forever.
  if (job.attempts >= MAX_ATTEMPTS) {
    const doing = job.step < AUDIT_STEPS.length ? AUDIT_STEPS[job.step].label.toLowerCase() : "saving the report";
    await db().from("audits").update({ status: "failed", error: `The audit could not get past "${doing}" after ${MAX_ATTEMPTS} tries. The LLMs or the analyst model were probably too slow to answer; try again later.`, claimed_at: null, updated_at: new Date().toISOString() }).eq("id", id);
    return "finished";
  }
  await db().from("audits").update({ attempts: job.attempts + 1 }).eq("id", id);

  try {
    if (job.step < AUDIT_STEPS.length) {
      await AUDIT_STEPS[job.step].run(job);
      ok(await db().from("audits").update({ state: job.state, step: job.step + 1, attempts: 0, claimed_at: null, updated_at: new Date().toISOString() }).eq("id", id));
      return "more";
    }
    const report = toReport(job);
    await saveTeamReport(report, { id: job.created_by ?? "", email: job.created_by_email ?? "" }, job.client_id);
    ok(await db().from("audits").update({ status: "done", report_id: report.id, claimed_at: null, updated_at: new Date().toISOString() }).eq("id", id));
    return "finished";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db().from("audits").update({ status: "failed", error: message.slice(0, 2000), claimed_at: null, updated_at: new Date().toISOString() }).eq("id", id);
    return "finished";
  }
}

/** Proof that a request to run a step came from this server. */
export const runToken = (id: string) => createHmac("sha256", serverSecret()).update(`audit-run:${id}`).digest("hex");

/** Asks the server to run the audit's next step in a call of its own. */
export async function kick(origin: string, id: string) {
  await fetch(`${origin}/api/audits/run`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, token: runToken(id) }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => {});
}

export interface AuditStatus { id: string; status: Job["status"]; step: number; steps: number; doing: string; reportId: string | null; error: string | null; stalled: boolean }

/** Where an audit has got to. If it has stalled, this also gets it moving again. */
export async function auditStatus(id: string, origin: string): Promise<AuditStatus | null> {
  const row = ok(await db().from("audits").select("id, status, step, report_id, error, claimed_at, updated_at").eq("id", id).maybeSingle());
  if (!row) return null;
  const last = new Date(row.claimed_at ?? row.updated_at).getTime();
  // Idle between steps for a while, or a step claimed long ago: the chain broke somewhere.
  const stalled = row.status === "running" && Date.now() - last > (row.claimed_at ? STALE_MS : 45_000);
  if (stalled) await kick(origin, id);
  return {
    id: row.id, status: row.status, step: Math.min(row.step + 1, AUDIT_STEPS.length), steps: AUDIT_STEPS.length,
    doing: row.step < AUDIT_STEPS.length ? AUDIT_STEPS[row.step].label : "Saving the report",
    reportId: row.report_id, error: row.error, stalled,
  };
}
