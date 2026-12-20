"use client";

import { accessToken } from "./session";
import { claimQuestion, domainOf, fallbackNotes, readVerdict } from "./shared";
import type { AuditInput } from "./shared";

export * from "./shared";
import { PROVIDER_LABEL, PROVIDERS, SIMILARITY_LABEL, VERDICT_LABEL } from "./types";
import type {
  Answer, BrandSelf, ClaimCheck, ClaimResult, GapReport, KeyName, LlmView, Provider, Question, QuestionComparison, Report, ScrapedPage, Settings,
} from "./types";

const REPORTS_KEY = "lpa.reports.v1";
const MAX_SAVED = 15;

export function loadReports(): Report[] {
  try {
    return JSON.parse(localStorage.getItem(REPORTS_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export function saveReport(report: Report) {
  let all = [report, ...loadReports().filter((r) => r.id !== report.id)].slice(0, MAX_SAVED);
  // Browsers cap localStorage at a few MB; drop the oldest reports until it fits.
  while (all.length) {
    try {
      localStorage.setItem(REPORTS_KEY, JSON.stringify(all));
      return;
    } catch {
      all = all.slice(0, -1);
    }
  }
}

export function deleteReport(id: string) {
  localStorage.setItem(REPORTS_KEY, JSON.stringify(loadReports().filter((r) => r.id !== id)));
}

/** Calls one of the app's API routes, as the signed-in user when there is one. */
export async function api<T>(path: string, body?: unknown, method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"): Promise<T> {
  const token = await accessToken();
  const res = await fetch(path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({ error: `Server returned ${res.status}` }));
  if (!res.ok) throw Object.assign(new Error(json.error ?? `Request failed (${res.status})`), { status: res.status });
  return json as T;
}

export interface ServerConfig {
  /** The shared settings every audit runs with. Only an admin can change them. */
  settings: Settings;
  serverKeys: Record<KeyName, boolean>;
  supabase: { url: string; publishableKey: string } | null;
}

export const getConfig = () => api<ServerConfig>("/api/config");

export type StepId = "scrape" | "self" | "fixed" | "generate" | "generated" | "claims" | "analyze" | "gaps";
export interface Progress {
  step: StepId;
  detail: string;
  done: number;
  total: number;
}

export const STEPS: { id: StepId; label: string }[] = [
  { id: "scrape", label: "Read the brand's pages" },
  { id: "self", label: "Extract how the brand describes itself" },
  { id: "fixed", label: "Ask the fixed questions" },
  { id: "generate", label: "Generate follow-up questions" },
  { id: "generated", label: "Ask the follow-up questions" },
  { id: "claims", label: "Check the brand's claims" },
  { id: "analyze", label: "Summarise each LLM and score every question" },
  { id: "gaps", label: "Find the positioning gaps" },
];

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

/**
 * Runs the whole audit from the browser as a series of short API calls, so no
 * single serverless invocation has to outlive the platform's time limit and the
 * UI can show progress as answers arrive.
 */
export async function runAudit(input: AuditInput, onProgress: (p: Progress) => void): Promise<Report> {
  const notes: string[] = [];
  const config = await getConfig();
  const settings = config.settings;
  const hasKey = (k: KeyName) => config.serverKeys[k];

  if (!hasKey("deepinfra")) {
    throw new Error("The audit can't run yet: no DeepInfra API key is set up. An admin can add one in Settings.");
  }
  let providers: Provider[] = PROVIDERS.filter(hasKey);
  if (!providers.length) throw new Error("The audit can't run yet: no API key is set up for ChatGPT, Claude or Gemini. An admin can add one in Settings.");
  for (const p of PROVIDERS) {
    if (!providers.includes(p)) notes.push(`${PROVIDER_LABEL[p]} was skipped: no API key configured.`);
  }

  // 1. Brand material
  onProgress({ step: "scrape", detail: `${input.urls.length} URL(s)`, done: 0, total: 1 });
  const scraped = await api<{ pages: ScrapedPage[]; llmsTxt?: ScrapedPage }>("/api/scrape", { urls: input.urls, llmsTxt: input.llmsTxt });
  const pages = scraped.pages;
  if (scraped.llmsTxt?.ok) pages.push(scraped.llmsTxt);
  else if (scraped.llmsTxt && input.llmsTxtGiven) notes.push(`The llms.txt could not be used: ${scraped.llmsTxt.error}`);
  for (const p of pages) {
    if (!p.ok) notes.push(`Could not read ${p.url}: ${p.error}`);
    else if (p.warning) notes.push(`${p.url}: ${p.warning}`);
  }

  // 2. (c) Self-description, from the supplied material only
  onProgress({ step: "self", detail: settings.models.deepinfra, done: 0, total: 1 });
  const { self } = await api<{ self: BrandSelf }>("/api/analyze", {
    step: "self", pages, positioningDoc: input.positioningDoc, brandHint: input.brandHint,
  });

  const domain = domainOf(input.urls[0]);
  const brandName = input.brandHint.trim() || self.brandName.trim() || domain;
  const brandInQuestion = settings.includeDomain ? `${brandName} (${domain})` : brandName;
  const fill = (q: string) => q.replace(/\[brand\]/gi, brandInQuestion);

  const report: Report = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    urls: input.urls,
    positioningDoc: input.positioningDoc,
    brandName,
    domain,
    settings: { models: settings.models, webSearch: settings.webSearch, includeDomain: settings.includeDomain },
    pages,
    self,
    questions: [],
    views: {},
    notes,
  };

  const askAll = async (questions: Question[], step: StepId) => {
    const jobs = questions.flatMap((q) => providers.map((p) => ({ q, p })));
    let done = 0;
    onProgress({ step, detail: "", done, total: jobs.length });
    await pool(jobs, 6, async ({ q, p }) => {
      let answer: Answer;
      try {
        answer = await api<Answer>("/api/ask", {
          provider: p, question: q.text,
        });
      } catch (err) {
        answer = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      q.answers[p] = answer;
      onProgress({ step, detail: `${PROVIDER_LABEL[p]}: ${q.text}`, done: ++done, total: jobs.length });
    });
  };

  // 3. Fixed questions
  const fixed: Question[] = settings.fixedQuestions
    .map((q) => q.trim())
    .filter(Boolean)
    .map((q, i) => ({ id: `f${i}`, kind: "fixed", text: fill(q), answers: {} }));
  await askAll(fixed, "fixed");
  report.questions.push(...fixed);

  // A provider that failed every question (bad key, wrong model ID) has nothing to analyse.
  for (const p of [...providers]) {
    const answers = fixed.map((q) => q.answers[p]);
    if (answers.every((a) => !a?.ok)) {
      providers = providers.filter((x) => x !== p);
      notes.push(`${PROVIDER_LABEL[p]} failed every question and was left out of the analysis: ${answers[0]?.error ?? "unknown error"}`);
    }
  }
  if (!providers.length) throw new Error(`None of the LLMs returned an answer. ${notes.at(-1) ?? ""}`);

  // 4-5. Follow-ups generated from what the LLMs just said
  if (settings.autoQuestionCount > 0) {
    onProgress({ step: "generate", detail: settings.models.deepinfra, done: 0, total: 1 });
    try {
      const { questions } = await api<{ questions: { question: string; rationale: string }[] }>("/api/analyze", {
        step: "questions", brand: brandInQuestion, questions: fixed, count: settings.autoQuestionCount,
          });
      const generated: Question[] = questions.map((q, i) => ({
        id: `g${i}`, kind: "generated", text: fill(q.question), rationale: q.rationale, answers: {},
      }));
      await askAll(generated, "generated");
      report.questions.push(...generated);
    } catch (err) {
      notes.push(`Follow-up questions could not be generated: ${err instanceof Error ? err.message : err}`);
    }
  }

  // Optional claims check: each claim goes to each LLM as a direct true/false question.
  if (input.claims.length) {
    const checks: ClaimCheck[] = input.claims.map((claim, i) => ({ id: `c${i}`, claim, results: {} }));
    const jobs = checks.flatMap((c) => providers.map((p) => ({ c, p })));
    let asked = 0;
    onProgress({ step: "claims", detail: "", done: asked, total: jobs.length });
    await pool(jobs, 6, async ({ c, p }) => {
      let answer: Answer;
      try {
        answer = await api<Answer>("/api/ask", {
          provider: p, question: claimQuestion(brandInQuestion, c.claim),
        });
      } catch (err) {
        answer = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      c.results[p] = readVerdict(answer);
      onProgress({ step: "claims", detail: `${PROVIDER_LABEL[p]}: ${c.claim}`, done: ++asked, total: jobs.length });
    });
    report.claims = checks;
  }

  // 6. (a) per-LLM views and the question-by-question comparison, in parallel
  const analyze = { brand: brandName, questions: report.questions };
  let done = 0;
  // Scored a few questions per call so the analyst's reply stays well inside its token budget.
  const batches: Question[][] = [];
  for (let i = 0; i < report.questions.length; i += 6) batches.push(report.questions.slice(i, i + 6));
  const scored: QuestionComparison[][] = [];
  const total = providers.length + batches.length;
  onProgress({ step: "analyze", detail: "", done, total });
  const tick = (detail: string) => onProgress({ step: "analyze", detail, done: ++done, total });
  await Promise.all([
    ...providers.map(async (p) => {
      const { view } = await api<{ view: LlmView }>("/api/analyze", { ...analyze, step: "view", provider: p });
      report.views[p] = view;
      tick(`${PROVIDER_LABEL[p]} summarised`);
    }),
    // The rest of the report stands without this section, so a failed batch is a note, not a stop.
    ...batches.map((batch, i) =>
      api<{ comparisons: QuestionComparison[] }>("/api/analyze", {
        ...analyze, step: "compare", questions: batch, self, positioningDoc: input.positioningDoc, providers,
      })
        .then(({ comparisons }) => { scored[i] = comparisons; })
        .catch((err) => {
          notes.push(`${batch.length} question(s) are missing from the question-by-question comparison, starting with "${batch[0].text}": ${err instanceof Error ? err.message : err}`);
        })
        .finally(() => tick(`Questions scored (${i + 1} of ${batches.length})`)),
    ),
  ]);
  report.comparisons = scored.flat();

  // 7. (d) Brand vs LLMs
  onProgress({ step: "gaps", detail: settings.models.deepinfra, done: 0, total: 1 });
  const { gapReport } = await api<{ gapReport: GapReport }>("/api/analyze", {
    ...analyze, step: "gaps", self, positioningDoc: input.positioningDoc, views: report.views, providers,
  });
  report.gapReport = gapReport;
  notes.push(...fallbackNotes(report.questions));

  return report;
}

