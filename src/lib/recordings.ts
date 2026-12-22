import type { InvestigationResult } from "./agent/types";

/** Unedited responses from real runs on the public demo, served as static files in public/recordings. */
export type Recording = { recorded_at: string; max_steps_requested: number; result: InvestigationResult };

export const RECORDED_SCENARIOS: readonly string[] = ["db-connection-pool-exhausted", "upstream-dependency-timeout", "cache-stampede"];
