"use client";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import { useFeatures } from "./Features";
import { LanguageSwitcher } from "./LanguageSwitcher";

export function Nav() {
  const t = useT(), { savedData } = useFeatures();
  return (
    <div className="flex flex-col items-end gap-2">
      <LanguageSwitcher />
      <nav className="flex flex-wrap justify-end gap-3 text-sm text-neutral-400">
        <Link className="hover:text-white" href="/">{t("nav.new")}</Link>
        <Link className="hover:text-white" href="/investigate">Investigate</Link>
        {savedData && <Link className="hover:text-white" href="/incidents">{t("nav.incidents")}</Link>}
        <Link className="hover:text-white" href="/scenarios">{t("nav.scenarios")}</Link>
        {savedData && <Link className="hover:text-white" href="/evals">{t("nav.evals")}</Link>}
        <Link className="hover:text-white" href="/evals/benchmark">Benchmark</Link>
        {savedData && <Link className="hover:text-white" href="/kb">{t("nav.kb")}</Link>}
        {savedData && <Link className="hover:text-white" href="/mcp-usage">{t("nav.mcpUsage")}</Link>}
        <a className="hover:text-white" href="https://github.com/YanpengQi7/ai-reliability-copilot">GitHub</a>
      </nav>
    </div>
  );
}
