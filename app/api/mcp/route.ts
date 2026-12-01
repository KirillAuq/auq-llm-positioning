import { callTool, TOOLS } from "@/lib/server/mcp-tools";
import { supabaseConfigured, userFromKey } from "@/lib/server/supabase";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// A small Model Context Protocol server over plain HTTP: each request is one JSON-RPC
// message (or a batch) and gets one JSON reply. Nothing is kept between requests.

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const INSTRUCTIONS =
  "Runs and retrieves LLM positioning audits for the team. To run one, gather the inputs, call run_audit without confirmed to get a review, show it to the person, and only start with confirmed: true once they agree. Audits take a few minutes; follow them with get_audit. A finished audit comes with a client link (the HTML report) and can be fetched as Markdown with get_report.";

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
const reply = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const fail = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

async function handle(msg: Rpc, ctx: Parameters<typeof callTool>[2]) {
  // A message with no id is a notification: it gets no reply.
  if (msg.id === undefined || msg.id === null) return undefined;
  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply(msg.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "llm-positioning-audit", title: "LLM Positioning Audit", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply(msg.id, {});
    case "tools/list":
      return reply(msg.id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const out = await callTool(String(msg.params?.name ?? ""), msg.params?.arguments, ctx);
      return reply(msg.id, { content: [{ type: "text", text: out.text }], isError: out.isError });
    }
    default:
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

export async function POST(req: Request) {
  if (!supabaseConfigured()) return json(fail(null, -32000, "Accounts are not set up on this deployment."), 503);
  const url = new URL(req.url);
  // The key comes in the Authorization header, or in the address for apps that only take a URL.
  const key = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || url.searchParams.get("key") || "";
  const user = key ? await userFromKey(key) : null;
  if (!user) return json(fail(null, -32001, "A valid access key is required. Create one on your account page in the audit app."), 401, { "www-authenticate": "Bearer" });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(fail(null, -32700, "The request was not valid JSON."), 400);
  }
  const ctx = { user, origin: url.origin };
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(m, ctx)))).filter(Boolean);
    return out.length ? json(out) : json(undefined, 202);
  }
  const out = await handle(body as Rpc, ctx);
  return out ? json(out) : json(undefined, 202);
}

// This server does not push messages to the client, so there is no stream to open.
export const GET = () => json(fail(null, -32000, "This server answers POST requests only."), 405, { allow: "POST" });
export const DELETE = () => json(undefined, 405, { allow: "POST" });
