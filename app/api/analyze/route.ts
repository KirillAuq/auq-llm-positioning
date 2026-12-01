import { analyzeCompare, analyzeGaps, analyzeQuestions, analyzeSelf, analyzeView, asList, asProviders, asText } from "@/lib/server/analysis";
import { handle, HttpError } from "@/lib/server/http";

export const maxDuration = 300;

/** One analyst step of a browser-run audit. The model and key always come from the server. */
export async function POST(req: Request) {
  return handle(async () => {
    const body = await req.json();
    const doc = asText(body.positioningDoc);
    switch (body.step) {
      case "self":
        return { self: await analyzeSelf(asList(body.pages), doc, asText(body.brandHint)) };
      case "questions":
        return { questions: await analyzeQuestions(asText(body.brand), asList(body.questions), Number(body.count) || 0) };
      case "view":
        return { view: await analyzeView(asText(body.brand), body.provider, asList(body.questions)) };
      case "compare":
        return { comparisons: await analyzeCompare(body.self, doc, asList(body.questions), asProviders(body.providers)) };
      case "gaps":
        return { gapReport: await analyzeGaps(body.self, doc, body.views ?? {}, asList(body.questions), asProviders(body.providers)) };
      default:
        throw new HttpError(400, "Unknown analysis step");
    }
  });
}
