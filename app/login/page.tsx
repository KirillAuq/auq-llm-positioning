"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useAuth } from "@/lib/auth";
import { api } from "@/lib/client";

export default function LoginPage() {
  const { ready, enabled, user, signIn, changePassword } = useAuth();
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  if (!ready) return null;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (!enabled) {
    return (
      <div className="mx-auto max-w-sm">
        <h1 className="display-md">Log in</h1>
        <p className="mt-2 text-sm text-muted">Accounts are not set up on this deployment yet.</p>
      </div>
    );
  }

  if (user) {
    return (
      <div className="mx-auto max-w-2xl space-y-10">
      <form className="max-w-sm space-y-4"
        onSubmit={(e) => { e.preventDefault(); run(async () => { await changePassword(password); setPassword(""); setDone("Password changed."); }); }}>
        <div>
          <h1 className="display-md">Your account</h1>
          <p className="mt-2 text-sm text-muted">Signed in as {user.email} ({user.role === "admin" ? "admin" : "team"}).</p>
        </div>
        <div className="card space-y-3 p-5">
          <label className="label" htmlFor="new-password">New password</label>
          <input id="new-password" className="input" type="password" autoComplete="new-password" minLength={8} required
            value={password} onChange={(e) => setPassword(e.target.value)} />
          <p className="hint">At least 8 characters.</p>
          {error && <p className="text-sm text-high">{error}</p>}
          {done && <p className="text-sm text-chatgpt">{done}</p>}
          <button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Change password"}</button>
        </div>
      </form>
      <ConnectorKeys />
      </div>
    );
  }

  return (
    <form className="mx-auto max-w-sm space-y-4"
      onSubmit={(e) => { e.preventDefault(); run(async () => { await signIn(email, password); router.push("/"); }); }}>
      <div>
        <h1 className="display-md">Team log in</h1>
        <p className="mt-2 text-sm text-muted">For team members. You don&apos;t need an account to run an audit.</p>
      </div>
      <div className="card space-y-3 p-5">
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input id="email" className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="password">Password</label>
          <input id="password" className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </div>
        {error && <p className="text-sm text-high">{error}</p>}
        <button className="btn btn-primary w-full" disabled={busy}>{busy ? "Logging in…" : "Log in"}</button>
        <p className="hint">Forgot your password? Ask an admin to set a new one.</p>
      </div>
    </form>
  );
}

interface KeyRow { id: string; label: string; created_at: string; last_used_at: string | null }

/** Lets a team member connect their AI assistant to the app with a personal access key. */
function ConnectorKeys() {
  const [keys, setKeys] = useState<KeyRow[] | null>(null);
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  const guard = async (action: () => Promise<void>) => {
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  useEffect(() => { guard(async () => setKeys((await api<{ keys: KeyRow[] }>("/api/keys")).keys)); }, []);

  const endpoint = typeof window === "undefined" ? "" : `${window.location.origin}/api/mcp`;
  const copy = (what: string, value: string) => navigator.clipboard.writeText(value).then(() => setCopied(what)).catch(() => {});

  return (
    <section className="space-y-4">
      <div>
        <h2 className="display-sm">Connect your AI assistant</h2>
        <p className="mt-2 text-sm text-muted">
          Run audits and fetch reports from Claude or another assistant that supports MCP connectors. Create a key, then
          add the connector address it gives you. A key acts as you, so keep it to yourself.
        </p>
      </div>

      {fresh && (
        <div className="card space-y-3 border-accent p-5">
          <div className="font-medium">Your new connector address</div>
          <p className="hint">This is shown once. Copy it now; if you lose it, create a new key.</p>
          <code className="block rounded-md bg-bg p-3 font-mono text-xs [overflow-wrap:anywhere]">{`${endpoint}?key=${fresh}`}</code>
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-primary" onClick={() => copy("address", `${endpoint}?key=${fresh}`)}>{copied === "address" ? "Copied" : "Copy address"}</button>
            <button className="btn" onClick={() => copy("key", fresh)}>{copied === "key" ? "Copied" : "Copy key only"}</button>
          </div>
          <ul className="hint list-disc space-y-1 pl-4">
            <li>In the Claude app: Settings, Connectors, Add custom connector, and paste the address.</li>
            <li>Where an app asks for a URL and a key separately, use <span className="font-mono">{endpoint}</span> and send the key as a Bearer token.</li>
          </ul>
        </div>
      )}

      <form className="card flex flex-wrap items-end gap-3 p-5"
        onSubmit={(e) => { e.preventDefault(); guard(async () => {
          const r = await api<{ key: string; keys: KeyRow[] }>("/api/keys", { label });
          setFresh(r.key); setKeys(r.keys); setLabel(""); setCopied("");
        }); }}>
        <div className="min-w-0 flex-1">
          <label className="label" htmlFor="key-label">Name for this key <span className="font-normal text-muted">(optional)</span></label>
          <input id="key-label" className="input" placeholder="e.g. Claude on my laptop" maxLength={80} value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <button className="btn btn-primary">Create key</button>
      </form>
      {error && <p className="text-sm text-high">{error}</p>}

      {keys && keys.length > 0 && (
        <ul className="space-y-2">
          {keys.map((k) => (
            <li key={k.id} className="card flex flex-wrap items-center gap-x-4 gap-y-1 p-3 text-sm">
              <span className="min-w-0 flex-1 truncate font-medium">{k.label || "Unnamed key"}</span>
              <span className="hint">Created {new Date(k.created_at).toLocaleDateString()} · {k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleDateString()}` : "never used"}</span>
              <button className="btn py-1.5" onClick={() => { if (confirm("Remove this key? Any assistant using it will stop working.")) guard(async () => setKeys((await api<{ keys: KeyRow[] }>(`/api/keys?id=${k.id}`, undefined, "DELETE")).keys)); }}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
