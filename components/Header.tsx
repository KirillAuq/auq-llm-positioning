"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import AuqLogo from "@/components/AuqLogo";
import { useAuth } from "@/lib/auth";

const SITE = "https://auq.io";
// Shown to visitors and to clients opening a shared report, so they can find their way to AUQ.
const SITE_LINKS = [
  { label: "Home", href: `${SITE}/` },
  { label: "Team", href: `${SITE}/team/` },
  { label: "Pricing", href: `${SITE}/pricing/` },
];
const CONTACT = `${SITE}/contact-us/`;
const outside = { target: "_blank", rel: "noopener" } as const;

export default function Header() {
  const { ready, enabled, user, signOut } = useAuth();
  // A client opening a shared report sees AUQ's links, never the app's own navigation.
  const shared = usePathname().startsWith("/r/");
  return (
    <header className="no-print border-b border-line bg-bg">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <a href={`${SITE}/`} {...outside} aria-label="AUQ website" className="shrink-0"><AuqLogo className="h-6 w-auto" /></a>
          <span aria-hidden="true" className="h-5 w-px bg-line-strong" />
          <Link href="/" className="truncate text-sm font-medium text-body hover:text-ink">LLM Positioning Audit</Link>
        </div>

        {user && !shared ? (
          // The team's working navigation.
          <nav aria-label="App" className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm font-medium text-body">
            <Link href="/" className="hover:text-ink">Audit</Link>
            <Link href="/reports" className="hover:text-ink">Reports</Link>
            {user.role === "admin" && <Link href="/admin" className="hover:text-ink">Admin</Link>}
            {user.role === "admin" && <Link href="/settings" className="hover:text-ink">Settings</Link>}
            <Link href="/login" className="hover:text-ink" title="Account">{user.email}</Link>
            <button className="btn py-1.5" onClick={() => signOut().then(() => window.location.assign("/"))}>Log out</button>
          </nav>
        ) : (
          <nav aria-label="AUQ website" className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-medium text-body">
            {SITE_LINKS.map((l) => <a key={l.label} href={l.href} {...outside} className="hover:text-ink">{l.label}</a>)}
            <a href={CONTACT} {...outside} className="btn btn-primary py-1.5">Contact us</a>
            {ready && enabled && !shared && <Link href="/login" className="hint hover:text-ink">Team log in</Link>}
          </nav>
        )}
      </div>
    </header>
  );
}
