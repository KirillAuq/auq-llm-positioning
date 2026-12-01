import { handle, HttpError } from "@/lib/server/http";
import { db, hashKey, newKey, ok, requireUser } from "@/lib/server/supabase";

export const dynamic = "force-dynamic";

const mine = async (userId: string) =>
  ok(await db().from("access_keys").select("id, label, created_at, last_used_at").eq("user_id", userId).order("created_at")) ?? [];

/** A team member's own access keys for the connector. The key itself is never listed: it is shown once, when created. */
export async function GET(req: Request) {
  return handle(async () => ({ keys: await mine((await requireUser(req)).id) }));
}

export async function POST(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    if ((await mine(user.id)).length >= 10) throw new HttpError(400, "You already have 10 keys. Remove one you no longer use first.");
    const key = newKey();
    ok(await db().from("access_keys").insert({ user_id: user.id, key_hash: hashKey(key), label: String(body.label ?? "").trim().slice(0, 80) }));
    return { key, keys: await mine(user.id) };
  });
}

export async function DELETE(req: Request) {
  return handle(async () => {
    const user = await requireUser(req);
    const id = new URL(req.url).searchParams.get("id");
    if (!id) throw new HttpError(400, "Missing id");
    ok(await db().from("access_keys").delete().eq("id", id).eq("user_id", user.id));
    return { keys: await mine(user.id) };
  });
}
