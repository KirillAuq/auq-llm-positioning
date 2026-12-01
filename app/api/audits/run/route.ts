import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { kick, runNextStep, runToken } from "@/lib/server/audit";
import { handle, HttpError } from "@/lib/server/http";

export const maxDuration = 300;

/**
 * Runs one step of a background audit, then starts the next in a call of its own.
 * Only the server can call this: the token is derived from the server's secret.
 */
export async function POST(req: Request) {
  return handle(async () => {
    const { id, token } = await req.json();
    const expected = Buffer.from(runToken(String(id)));
    const given = Buffer.from(String(token ?? ""));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new HttpError(403, "Not allowed");
    const origin = new URL(req.url).origin;
    // The reply goes back straight away; the step itself runs after it, for as long as this call is allowed to live.
    after(async () => {
      if ((await runNextStep(String(id))) === "more") await kick(origin, String(id));
    });
    return { accepted: true };
  });
}
