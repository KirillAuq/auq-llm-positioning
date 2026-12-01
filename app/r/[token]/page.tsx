"use client";

import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import ReportView from "@/components/ReportView";
import type { Report } from "@/lib/types";

/** The public page behind a report's client link: the report as the team sees it, with nothing else. */
export default function SharedReportPage() {
  const { token } = useParams<{ token: string }>();
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(`/api/share?token=${encodeURIComponent(token)}`)
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error ?? "This report could not be loaded.");
        setReport(body.report);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [token]);

  if (error) return <p className="mx-auto max-w-xl text-sm text-muted">{error}</p>;
  if (!report) return <p className="text-sm text-muted">Loading the report…</p>;
  return <ReportView report={report} />;
}
