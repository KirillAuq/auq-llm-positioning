import type { Answer, Provider } from "../types";
import { ask } from "./providers";
import { loadApp, resolveKey } from "./settings";

const failure = (err: unknown): Answer => ({ ok: false, error: err instanceof Error ? err.message : String(err) });

/**
 * Puts one question to one LLM, on the model and web-search setting from Settings.
 * If the main model fails and a different fallback model is set, the question is
 * tried once more on that; the answer then records which model it fell back from.
 */
export async function askProvider(provider: Provider, question: string): Promise<Answer> {
  const { settings } = await loadApp();
  // A missing key fails the same way on any model, so it is not retried.
  const key = await resolveKey(provider);
  const run = (model: string) => ask(provider, { key, model, question, webSearch: settings.webSearch }).catch(failure);

  const main = settings.models[provider];
  const first = await run(main);
  const fallback = settings.fallbackModels[provider];
  if (first.ok || !fallback || fallback === main) return first;

  const second = await run(fallback);
  if (!second.ok) return { ...first, error: `${first.error} (the fallback model ${fallback} also failed: ${second.error})` };
  return { ...second, fallback: { from: main, reason: first.error ?? "unknown error" } };
}
