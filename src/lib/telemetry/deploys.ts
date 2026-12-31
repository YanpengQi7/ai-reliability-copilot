import { createHash } from "node:crypto";
import { z } from "zod";
import { evidenceItem, formatEvidence, type EvidenceItem } from "../agent/evidence";
import { EVIDENCE_BUDGET_CHARS } from "../agent/tools";
import { forService, scopeLabels, type TelemetryConfig, type TelemetrySource } from "./config";
import { backendWarnings, getTelemetry, TelemetryReadError, type ReadWarningListener } from "./http";
import { partialNotice } from "./partial";
import { redactTelemetry } from "./redact";

const MAX_POINTS = 1_440;
const MAX_VERSIONS_SHOWN = 4, MAX_VERSION_CHARS = 200;
// More never fit in the evidence budget. A version that flaps all day has hundreds, and trying each number took seconds.
const MAX_CHANGES_TRIED = 20;
// With one of these labels every new pod looks like a new version, so scaling would be reported as a deploy.
const POD_LABELS = ["pod", "pod_name", "instance"];

const RangeResponse = z.object({
  status: z.literal("success"),
  data: z.object({
    resultType: z.literal("matrix"),
    result: z.array(z.object({ metric: z.record(z.string(), z.string()), values: z.array(z.tuple([z.number(), z.string()])).default([]) })),
  }),
});

const iso = (ms: number) => new Date(ms).toISOString();
const clock = (ms: number) => iso(ms).replace(/\.\d+Z$/, "Z");
function names(versions: string[]): string {
  const more = versions.length - MAX_VERSIONS_SHOWN;
  return versions.slice(0, MAX_VERSIONS_SHOWN).join(" and ") + (more > 0 ? ` and ${more} more` : "");
}

/**
 * Finds version changes in a metric that has one series for each version of a service.
 * It compares which versions had samples from one point to the next, so it also sees a
 * rollback, which creates nothing new, and it does not take a gap in all samples for a deploy.
 */
export async function readPrometheusDeploys(config: TelemetryConfig & { prometheus: TelemetrySource }, opts: { service: string; at: string; signal?: AbortSignal; onWarning?: ReadWarningListener }): Promise<EvidenceItem[]> {
  const { deploys } = config;
  if (!deploys) throw new TelemetryReadError("No deploys query is configured");
  const atMs = Date.parse(opts.at), observed = iso(atMs);
  const stepMinutes = Math.ceil(deploys.lookback_minutes / MAX_POINTS), step = stepMinutes * 60_000;
  // Count back from the cutoff, so that the last point is the cutoff itself.
  const start = atMs - Math.ceil(deploys.lookback_minutes / stepMinutes) * step;
  const body = await getTelemetry("Prometheus", config.prometheus, "/api/v1/query_range",
    { query: forService(deploys.query, opts.service), start: String(start / 1000), end: String(atMs / 1000), step: String(step / 1000) }, opts.signal);
  const parsed = RangeResponse.safeParse(body);
  if (!parsed.success) throw new TelemetryReadError("Prometheus returned an unexpected response; the deploys query must produce a range of samples");
  const warnings = backendWarnings(body, config.prometheus);
  if (warnings.length) opts.onWarning?.("deploys", warnings);

  const scope = scopeLabels(deploys.query);
  const seen = new Map<number, Set<string>>(), sameName = new Map<string, Map<string, number>>();
  for (const { metric, values } of parsed.data.data.result) {
    const labels = Object.entries(metric).filter(([key]) => key !== "__name__" && !scope.has(key)).sort(([a], [b]) => a.localeCompare(b));
    const podLabel = labels.find(([key]) => POD_LABELS.includes(key))?.[0];
    if (podLabel) throw new TelemetryReadError(`The deploys query must not keep the ${podLabel} label, because then scaling looks like a deploy`);
    if (!labels.length) throw new TelemetryReadError("The deploys query must keep a label that names the version");
    const raw = labels.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(","), clean = redactTelemetry(raw);
    // Two long names can differ only at the end, so a short name needs something of its own.
    const short = clean.length > MAX_VERSION_CHARS ? `${clean.slice(0, MAX_VERSION_CHARS)}… (#${createHash("sha256").update(clean).digest("hex").slice(0, 6)})` : clean;
    // Redaction can hide the version itself, as in "api-token:v2". Without a number, a new version would look like the old one.
    const same = sameName.get(clean) ?? new Map<string, number>(), number = same.get(raw) ?? same.size + 1;
    sameName.set(clean, same.set(raw, number));
    const version = number > 1 ? `${short} (another version, number ${number}, with a redacted name)` : short;
    for (const [seconds, value] of values) {
      const ms = Math.round(seconds * 1000);
      if (ms > atMs || !(Number(value) > 0)) continue;
      seen.set(ms, (seen.get(ms) ?? new Set()).add(version));
    }
  }
  const partial = (text: string) => partialNotice("deploy", "prometheus", opts.service, observed, text);
  const times = [...seen.keys()].sort((a, b) => a - b);
  if (!times.length) return [partial(`No version of this service has samples in the ${deploys.lookback_minutes} minutes up to this time${warnings.length ? ", and Prometheus answered with a warning" : ""}. Whether something was deployed is unknown.`)];

  const item = (text: string, ms: number) => {
    const at = iso(ms), id = `deploy-${createHash("sha256").update(JSON.stringify([opts.service, at, text])).digest("hex").slice(0, 12)}`;
    return evidenceItem({ id, kind: "deploy", source: "prometheus", service: opts.service, observed_at: at, available_at: at, text });
  };
  const at = (i: number) => [...seen.get(times[i])!].sort();
  const first = times[0], last = times.at(-1)!;
  const lastSeen = new Map<string, number>(at(0).map(version => [version, first]));
  const changes: { ms: number; isNew: boolean; isReturn: boolean; text: string }[] = [];
  let missing = 0, newVersions = 0;
  for (let i = 1; i < times.length; i++) {
    const before = seen.get(times[i - 1])!, now = at(i), added = now.filter(version => !before.has(version));
    missing += Math.max(0, times[i] - times[i - 1] - step);
    if (added.length) {
      const fresh = added.filter(version => !lastSeen.has(version)), between = `between ${clock(times[i - 1])} and ${clock(times[i])}`;
      const again = added.filter(version => lastSeen.has(version)).map(version => `${version}, which was last seen at ${clock(lastSeen.get(version)!)}`);
      newVersions += fresh.length;
      changes.push({ ms: times[i], isNew: fresh.length > 0, isReturn: again.length > 0, text: [
        ...(fresh.length ? [`First seen ${between}: ${names(fresh)}.`] : []),
        ...(again.length ? [`Seen again ${between}: ${names(again)}. This is a rollback, or a gap in its samples.`] : []),
        `Seen just before: ${names([...before].sort())}.`,
      ].join(" ") });
    }
    for (const version of now) lastSeen.set(version, times[i]);
  }
  changes.reverse();
  // A version that crashes again and again must not push its own first appearance, or another version, out of the list.
  const byWeight = [...changes.slice(0, 1), ...changes.slice(1).filter(change => change.isNew), ...changes.slice(1).filter(change => !change.isNew)];
  const returns = changes.filter(change => change.isReturn).length;

  const minutes = (ms: number) => Math.round(ms / 60_000);
  const limits = [
    ...(first - start > step ? [`There are no samples before ${clock(first)}, so an earlier version or change is unknown.`] : []),
    ...(missing ? [`Samples are missing for about ${minutes(missing)} minutes in between.`] : []),
    ...(atMs - last > step ? [`There are no samples after ${clock(last)}, so a later change is unknown.`] : []),
    "A configuration change, or a new deploy under the same version name, is not visible here.",
  ].join(" ");
  const build = (count: number) => {
    const found = [
      `${newVersions === 0 ? "No new version was" : newVersions === 1 ? "1 new version was" : `${newVersions} new versions were`} seen from ${clock(first)} to ${clock(last)}.`,
      ...(returns ? [`An earlier version came back ${returns === 1 ? "once" : `${returns} times`}: a rollback, or a gap in its samples.`] : []),
      ...(count < changes.length ? [`Only ${count} of ${changes.length} changes are listed.`] : []),
    ].join(" "), listed = new Set(byWeight.slice(0, count));
    return [
      ...(warnings.length ? [partial("Prometheus answered with a warning for the deploy history. Versions and changes can be missing or wrong.")] : []),
      item(`${found} Seen at ${clock(last)}: ${names(at(times.length - 1))}. Checked every ${stepMinutes === 1 ? "minute" : `${stepMinutes} minutes`}. ${limits}`, atMs),
      ...changes.filter(change => listed.has(change)).map(change => item(change.text, change.ms)),
    ];
  };
  // Say how many changes do not fit instead of losing them, as for metrics.
  let count = Math.min(changes.length, MAX_CHANGES_TRIED);
  while (count > 0 && formatEvidence(build(count)).length > EVIDENCE_BUDGET_CHARS) count--;
  return build(count);
}
