import { createHash, randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { User } from "../types";
import { HttpError } from "./http";

// Both the current key names and the older anon / service_role names are accepted.
const url = () => process.env.SUPABASE_URL?.trim();
const publishableKey = () => (process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY)?.trim();
const secretKey = () => (process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY)?.trim();

/** Without Supabase the app still runs audits, with no accounts, saved settings or leads. */
export const supabaseConfigured = () => !!(url() && publishableKey() && secretKey());

/** What the browser needs to sign in. The publishable key is safe to expose; the secret key never leaves the server. */
export const publicSupabase = () => (supabaseConfigured() ? { url: url()!, publishableKey: publishableKey()! } : null);

let client: SupabaseClient | undefined;

/** Server-only client using the secret key, which bypasses row level security. */
export function db(): SupabaseClient {
  if (!supabaseConfigured()) throw new HttpError(503, "Accounts are not set up on this deployment (Supabase is not configured).");
  client ??= createClient(url()!, secretKey()!, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

/** Throws a readable error when a query fails, and returns its data otherwise. */
export function ok<T>(res: { data: T; error: { message: string } | null }): T {
  if (res.error) throw new HttpError(502, `Database error: ${res.error.message}`);
  return res.data;
}

const adminEmails = () =>
  (process.env.ADMIN_EMAIL ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

const KEY_PREFIX = "lpa_";
export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");
/** A new personal access key. Shown to its owner once; only its hash is stored. */
export const newKey = () => KEY_PREFIX + randomBytes(24).toString("base64url");
/** The server's secret, for signing things only the server should be able to produce. */
export const serverSecret = () => secretKey() ?? "";

/** The team member a personal access key belongs to, or null if the key is unknown or its owner was removed. */
export async function userFromKey(key: string): Promise<User | null> {
  if (!supabaseConfigured() || !key.startsWith(KEY_PREFIX)) return null;
  const row = ok(await db().from("access_keys").select("id, user_id").eq("key_hash", hashKey(key)).maybeSingle());
  if (!row) return null;
  const profile = ok(await db().from("profiles").select("email, role").eq("id", row.user_id).maybeSingle());
  if (!profile) return null;
  await db().from("access_keys").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  return { id: row.user_id, email: profile.email, role: profile.role };
}

/** The signed-in team member or admin making this request, or null for a visitor. */
export async function getUser(req: Request): Promise<User | null> {
  if (!supabaseConfigured()) return null;
  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  if (token.startsWith(KEY_PREFIX)) return userFromKey(token);
  const { data, error } = await db().auth.getUser(token);
  if (error || !data.user?.email) return null;
  const { id } = data.user;
  const email = data.user.email.toLowerCase();
  const profile = ok(await db().from("profiles").select("role").eq("id", id).maybeSingle());
  // ADMIN_EMAIL is how the first admin gets in: that account is an admin as soon as it signs in.
  if (adminEmails().includes(email)) {
    if (profile?.role !== "admin") ok(await db().from("profiles").upsert({ id, email, role: "admin" }));
    return { id, email, role: "admin" };
  }
  // An account nobody added to the team has no access, even with a valid login.
  if (!profile) return null;
  return { id, email, role: profile.role };
}

export async function requireUser(req: Request, role?: "admin"): Promise<User> {
  const user = await getUser(req);
  if (!user) throw new HttpError(401, "Sign in to do this.");
  if (role === "admin" && user.role !== "admin") throw new HttpError(403, "Only an admin can do this.");
  return user;
}
