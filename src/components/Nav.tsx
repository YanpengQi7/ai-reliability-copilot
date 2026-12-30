"use client";

import Link from "next/link";
import { createContext, useContext } from "react";
import { useT } from "@/lib/i18n/client";
import { LanguageSwitcher } from "./LanguageSwitcher";

const SavedDataContext = createContext(true);

/** The public demo shows no saved data, so links to those pages would lead visitors nowhere. */
export function NavProvider({ showSavedData, children }: { showSavedData: boolean; children: React.ReactNode }) {
  return <SavedDataContext.Provider value={showSavedData}>{children}</SavedDataContext.Provider>;
}

export function Nav() {
  const t = useT(), showSavedData = useContext(SavedDataContext);
  return (
    <div className="flex flex-col items-end gap-2">
      <LanguageSwitcher />
      <nav className="flex flex-wrap justify-end gap-3 text-sm text-neutral-400">
        <Link className="hover:text-white" href="/">{t("nav.new")}</Link>
        <Link className="hover:text-white" href="/investigate">Investigate</Link>
        {showSavedData && <Link className="hover:text-white" href="/incidents">{t("nav.incidents")}</Link>}
        <Link className="hover:text-white" href="/scenarios">{t("nav.scenarios")}</Link>
        {showSavedData && <Link className="hover:text-white" href="/evals">{t("nav.evals")}</Link>}
        <Link className="hover:text-white" href="/evals/benchmark">Benchmark</Link>
        {showSavedData && <Link className="hover:text-white" href="/kb">{t("nav.kb")}</Link>}
        {showSavedData && <Link className="hover:text-white" href="/mcp-usage">{t("nav.mcpUsage")}</Link>}
        <a className="hover:text-white" href="https://github.com/YanpengQi7/ai-reliability-copilot">GitHub</a>
      </nav>
    </div>
  );
}
