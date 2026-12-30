"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useT, useLocale } from "@/lib/i18n/client";
import { readApiError } from "@/lib/http";
import { RECORDED_SCENARIOS } from "@/lib/recordings";
import { useFeatures } from "./Features";

export function RunScenarioButton({ slug }: { slug: string }) {
  const router = useRouter();
  const t = useT();
  const locale = useLocale();
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { savedData } = useFeatures();
  // A run is saved and then opened as an incident, which a deployment with private data does not show.
  if (!savedData) {
    const recorded = RECORDED_SCENARIOS.includes(slug);
    return (
      <Link href={`/investigate?${recorded ? "recording" : "scenario"}=${slug}`} className="shrink-0 bg-indigo-500 hover:bg-indigo-400 text-white text-sm font-medium px-3 py-1.5 rounded">
        {t(recorded ? "scenarios.openRecording" : "scenarios.investigate")}
      </Link>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={loading}
        onClick={async () => {
          setLoading(true);
          setErr(null);
          try {
            const res = await fetch(`/api/scenarios/${slug}/run?language=${locale}`, { method: "POST" });
            if (!res.ok) throw new Error(await readApiError(res, "run failed"));
            const data = await res.json();
            router.push(`/incidents/${data.incident_id}`);
          } catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
            setLoading(false);
          }
        }}
        className="bg-indigo-500 hover:bg-indigo-400 disabled:opacity-50 text-white text-sm font-medium px-3 py-1.5 rounded"
      >
        {loading ? t("scenarios.running") : t("scenarios.runWithAI")}
      </button>
      {err && <span className="text-xs text-red-400">{err}</span>}
    </div>
  );
}
