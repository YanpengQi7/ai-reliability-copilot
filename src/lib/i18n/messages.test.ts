import { describe, expect, it } from "vitest";
import { TELEMETRY_SKIP_REASONS } from "@/lib/agent/types";
import { LOCALES, MESSAGES } from "./messages";

describe("telemetry notices", () => {
  it.each(TELEMETRY_SKIP_REASONS)("explains %s in every UI language", (reason) => {
    for (const locale of LOCALES) expect(MESSAGES[`telemetry.skipped.${reason}`]?.[locale]).toBeTruthy();
  });
});
