import { supabaseAdmin } from "./supabase";

export type IncidentRow = {
  id: string;
  title: string | null;
  service: string | null;
  symptoms: string | null;
  raw_context: string;
  created_at: string;
};

export type AnalysisRow = {
  id: string;
  incident_id: string;
  model: string | null;
  prompt_version: string | null;
  summary: string | null;
  severity: string | null;
  severity_reasoning?: string | null;
  output_language?: string | null;
  root_causes: unknown;
  investigation_checklist: unknown;
  mitigation_plan: unknown;
  customer_impact: string | null;
  postmortem_draft: string | null;
  follow_ups: unknown;
  latency_ms: number | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cost_usd?: number | string | null;  // numeric returned as string by supabase-js
  created_at: string;
};

// Named on purpose: "*" also returns the 1536-number embedding (about 19 KB of
// JSON per row), which no reader uses and the CLI downloads on every poll.
const INCIDENT_COLUMNS = "id, title, service, symptoms, raw_context, created_at";

export function hasSupabase() {
  return Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// Supabase returns at most this many rows per request, without an error, so a
// total over more rows was silently too low.
export const DATABASE_PAGE_SIZE = 1_000;
const MAX_PAGES = 20;

/** Reads every row up to 20,000. `page` must sort by a unique column so that pages do not overlap. */
export async function readAllRows<T>(page: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: unknown }>): Promise<T[]> {
  const rows: T[] = [];
  for (let index = 0; index < MAX_PAGES; index++) {
    const from = index * DATABASE_PAGE_SIZE;
    const { data, error } = await page(from, from + DATABASE_PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
    if ((data?.length ?? 0) < DATABASE_PAGE_SIZE) break;
  }
  return rows;
}

export async function listIncidents(limit = 50, options: { abortSignal?: AbortSignal } = {}): Promise<IncidentRow[]> {
  if (!hasSupabase()) return [];
  options.abortSignal?.throwIfAborted();
  const sb = supabaseAdmin();
  const query = sb
    .from("incidents")
    .select(INCIDENT_COLUMNS)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (options.abortSignal) query.abortSignal(options.abortSignal);
  const { data, error } = await query;
  options.abortSignal?.throwIfAborted();
  if (error) throw error;
  return (data ?? []) as IncidentRow[];
}

export async function getIncident(id: string, options: { abortSignal?: AbortSignal } = {}): Promise<IncidentRow | null> {
  if (!hasSupabase()) return null;
  options.abortSignal?.throwIfAborted();
  const query = supabaseAdmin().from("incidents").select(INCIDENT_COLUMNS).eq("id", id);
  if (options.abortSignal) query.abortSignal(options.abortSignal);
  const { data, error } = await query.maybeSingle();
  options.abortSignal?.throwIfAborted();
  if (error) throw error;
  return data as IncidentRow | null;
}

export async function getAnalysis(id: string, options: { abortSignal?: AbortSignal } = {}): Promise<AnalysisRow | null> {
  if (!hasSupabase()) return null;
  options.abortSignal?.throwIfAborted();
  const query = supabaseAdmin().from("analyses").select("*").eq("id", id);
  if (options.abortSignal) query.abortSignal(options.abortSignal);
  const { data, error } = await query.maybeSingle();
  options.abortSignal?.throwIfAborted();
  if (error) throw error;
  return data as AnalysisRow | null;
}

export async function getIncidentWithAnalyses(id: string, options: { abortSignal?: AbortSignal } = {}) {
  if (!hasSupabase()) return null;
  options.abortSignal?.throwIfAborted();
  const sb = supabaseAdmin();
  const incidentQuery = sb.from("incidents").select(INCIDENT_COLUMNS).eq("id", id);
  if (options.abortSignal) incidentQuery.abortSignal(options.abortSignal);
  const { data: incident, error: e1 } = await incidentQuery.maybeSingle();
  options.abortSignal?.throwIfAborted();
  if (e1) throw e1;
  if (!incident) return null;
  const analysesQuery = sb
    .from("analyses")
    .select("*")
    .eq("incident_id", id);
  if (options.abortSignal) analysesQuery.abortSignal(options.abortSignal);
  const { data: analyses, error: e2 } = await analysesQuery.order("created_at", { ascending: false });
  options.abortSignal?.throwIfAborted();
  if (e2) throw e2;
  return { incident: incident as IncidentRow, analyses: (analyses ?? []) as AnalysisRow[] };
}
