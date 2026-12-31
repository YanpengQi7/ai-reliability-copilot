import { Hash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchTool } from "../agent/tools";
import { TelemetryFileSchema, type TelemetryConfig } from "./config";
import type { TelemetryReadError } from "./http";
import { LiveTelemetryAdapter } from "./liveAdapter";
import { foundData } from "./partial";

vi.mock("../kb", () => ({ retrieveContext: vi.fn(async () => ({ mode: "none", chunks: [] })) }));

const at = "2026-12-01T12:00:00.000Z", atMs = Date.parse(at);
const file = { metrics: [{ name: "error_ratio", unit: "%", window: "5m", query: 'errors{service="$service"}' }] };
const source = { url: "http://prom.internal", authorization: "Bearer secret-token" };
const off: TelemetryConfig = { ...TelemetryFileSchema.parse(file), prometheus: source };
const config: TelemetryConfig = { ...TelemetryFileSchema.parse({ ...file, deploys: { query: 'count by (version) (app_build_info{service="$service"})', lookback_minutes: 60 } }), prometheus: source };

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => vi.unstubAllGlobals());

/** Samples once a minute, from and to so many minutes before the cutoff. */
const ran = (labels: Record<string, string>, from: number, to: number, value = "1") =>
  ({ metric: labels, values: Array.from({ length: from - to + 1 }, (_, i): [number, string] => [atMs / 1000 - (from - i) * 60, value]) });
const answer = (series: object[], extra: object = {}) => fetchMock.mockImplementation(async () => Response.json({ status: "success", ...extra, data: { resultType: "matrix", result: series } }));
const read = async (cfg = config, service = "checkout") => {
  const failures: [string, string | undefined][] = [], warnings: [string, string[]][] = [];
  const adapter = new LiveTelemetryAdapter(cfg, { at, allowInternalKb: false, onFailure: (query, error) => failures.push([query, (error as TelemetryReadError).detail]), onWarning: (query, texts) => warnings.push([query, texts]) });
  const step = await dispatchTool(1, "get_deploy_history", { service }, { ctx: { raw_context: "" }, callCounts: {}, evidenceAt: at, adapter });
  return { step, failures, warnings, texts: (step.evidence ?? []).map(e => e.text) };
};

describe("deploy history from Prometheus", () => {
  it("reports when a new version was first seen, up to the fixed cutoff", async () => {
    answer([ran({ version: "v1" }, 60, 20), ran({ version: "v2" }, 21, 0)]);
    const { step, texts } = await read();
    expect(step.status).toBe("ok");
    expect(texts).toEqual([
      expect.stringMatching(/^1 new version was seen from 2026-12-01T11:00:00Z to 2026-12-01T12:00:00Z\. Seen at 2026-12-01T12:00:00Z: version="v2"\. Checked every minute\. A configuration change/),
      'First seen between 2026-12-01T11:38:00Z and 2026-12-01T11:39:00Z: version="v2". Seen just before: version="v1".',
    ]);
    expect(step.evidence![1]).toMatchObject({ kind: "deploy", service: "checkout", observed_at: "2026-12-01T11:39:00.000Z" });
    const [url, init] = fetchMock.mock.calls[0], params = new URL(url).searchParams;
    expect(new URL(url).pathname).toBe("/api/v1/query_range");
    expect(Object.fromEntries(params)).toEqual({ query: 'count by (version) (app_build_info{service="checkout"})', start: String(atMs / 1000 - 3600), end: String(atMs / 1000), step: "60" });
    expect(init).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Bearer secret-token" } });
  });
  it("says that no new version was seen, which is evidence against a deploy", async () => {
    answer([ran({ version: "v1" }, 60, 0)]);
    const { step, texts } = await read();
    expect(texts).toEqual([expect.stringMatching(/^No new version was seen .*a new deploy under the same version name, is not visible here\.$/)]);
    expect(foundData(step.evidence)).toBe(true);
  });
  it("sees a rollback to a version that ran before", async () => {
    answer([{ metric: { version: "v1" }, values: [...ran({}, 60, 40).values, ...ran({}, 10, 0).values] }, ran({ version: "v2" }, 40, 11)]);
    const { texts } = await read();
    expect(texts[0]).toMatch(/^1 new version was seen .* An earlier version came back once: a rollback, or a gap in its samples\./);
    expect(texts[1]).toBe('Seen again between 2026-12-01T11:49:00Z and 2026-12-01T11:50:00Z: version="v1", which was last seen at 2026-12-01T11:20:00Z. This is a rollback, or a gap in its samples. Seen just before: version="v2".');
  });
  it("does not count a new version that crashes again and again as many deploys, and still shows when it was first seen", async () => {
    answer([ran({ version: "v1" }, 60, 0), { metric: { version: "v2" }, values: Array.from({ length: 14 }, (_, i) => ran({}, 58 - i * 4, 57 - i * 4).values).flat() }]);
    const { step, texts } = await read();
    expect(texts[0]).toMatch(/^1 new version was seen .* came back 13 times: .*Only \d of 14 changes are listed\./);
    expect(texts.at(-1)).toBe('First seen between 2026-12-01T11:01:00Z and 2026-12-01T11:02:00Z: version="v2". Seen just before: version="v1".');
    expect(step.observation.match(/First seen/g)).toHaveLength(1);
  });
  it("sees a new version although redaction hides its name", async () => {
    answer([ran({ image: "shop/api-token:v1" }, 60, 31), ran({ image: "shop/api-token:v2" }, 30, 0)]);
    const { step, texts } = await read();
    expect(texts[0]).toMatch(/^1 new version was seen/);
    expect(texts[1]).toContain('image="shop/api-token:[REDACTED]" (another version, number 2, with a redacted name). Seen just before: image="shop/api-token:[REDACTED]".');
    expect(step.observation).not.toMatch(/token:v[12]/);
  });
  it("tries only as many changes as can fit, so that a version that flaps all day takes no time", async () => {
    answer([ran({ version: "v1" }, 1440, 0), { metric: { version: "v2" }, values: ran({}, 1439, 0).values.filter((_, i) => i % 2) }]);
    const digests = vi.spyOn(Hash.prototype, "digest");
    const { texts } = await read({ ...config, deploys: { ...config.deploys!, lookback_minutes: 1_440 } });
    expect(texts[0]).toContain("of 720 changes are listed");
    expect(digests.mock.calls.length).toBeLessThan(2_000);
    digests.mockRestore();
  });
  it("does not take missing samples of the same version for a deploy, but says that they are missing", async () => {
    answer([{ metric: { version: "v1" }, values: [...ran({}, 50, 40).values, ...ran({}, 20, 5).values] }]);
    const { texts } = await read();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("no samples before 2026-12-01T11:10:00Z");
    expect(texts[0]).toContain("missing for about 19 minutes");
    expect(texts[0]).toContain("no samples after 2026-12-01T11:55:00Z");
  });
  it("counts only values above zero, and never samples after the cutoff", async () => {
    answer([ran({ version: "v1" }, 60, 0), ran({ version: "old" }, 30, 0, "0"), ran({ version: "none" }, 30, 0, "NaN"), ran({ version: "future" }, -1, -5)]);
    const { step } = await read();
    expect(step.observation).toContain("No new version was seen");
    expect(step.observation).not.toMatch(/old|none|future/);
  });
  it("does not call a service without samples an empty deploy history", async () => {
    answer([]);
    const { step, texts } = await read();
    expect(texts).toEqual(["No version of this service has samples in the 60 minutes up to this time. Whether something was deployed is unknown."]);
    expect(foundData(step.evidence)).toBe(false);
  });
  it("lists the newest changes and counts the others when they do not fit", async () => {
    answer(Array.from({ length: 30 }, (_, i) => ran({ version: `build-${i}-${"x".repeat(40)}` }, 60 - i * 2, 60 - i * 2 - 1)));
    const { step, texts } = await read();
    expect(step.reason).toBeUndefined();
    expect(texts[0]).toMatch(new RegExp(`^29 new versions were seen .*Only ${texts.length - 1} of 29 changes are listed`));
    expect(texts[1]).toContain("build-29-");
  });
  it("keeps long version names apart, and removes credentials from labels", async () => {
    const long = "registry/".repeat(40);
    answer([ran({ image: `${long}:1` }, 60, 31), ran({ image: `${long}:2` }, 30, 0)]);
    expect((await read()).texts[0]).toContain("1 new version was ");
    answer([ran({ version: "v1", api_token: "hunter2secret" }, 60, 0)]);
    expect(JSON.stringify(await read())).not.toContain("hunter2secret");
  });
  it("keeps the number of points small for a long lookback", async () => {
    answer([ran({ version: "v1" }, 0, 0)]);
    await read({ ...config, deploys: { ...config.deploys!, lookback_minutes: 10_080 } });
    const params = new URL(fetchMock.mock.calls[0][0]).searchParams;
    expect([params.get("step"), (Number(params.get("end")) - Number(params.get("start"))) / 420]).toEqual(["420", 1440]);
  });
});

describe("a deploy source that does not work", () => {
  it.each([
    [{ pod: "a", version: "v1" }, "must not keep the pod label"],
    [{ service: "checkout" }, "must keep a label that names the version"],
  ])("refuses series that cannot show a version: %j", async (labels, message) => {
    answer([ran(labels as Record<string, string>, 60, 0)]);
    expect((await read()).step).toMatchObject({ status: "error", observation: expect.stringContaining(message) });
  });
  it("is an error, not an empty history, and only the operator sees the reason", async () => {
    fetchMock.mockImplementation(async () => Response.json({ status: "error", error: "parse error near secret-token" }, { status: 400 }));
    const { step, failures } = await read();
    expect(step).toMatchObject({ status: "error", observation: expect.stringContaining("Prometheus returned HTTP 400") });
    expect(JSON.stringify(step)).not.toMatch(/parse error|secret-token|prom\.internal/);
    expect(failures).toEqual([["deploys", "parse error near [REDACTED]"]]);
  });
  it("says that changes can be missing when Prometheus warns", async () => {
    answer([ran({ version: "v1" }, 60, 0)], { warnings: ["store c2 is Unavailable"] });
    const { step, warnings, texts } = await read();
    expect(texts[0]).toContain("Versions and changes can be missing or wrong");
    expect(step.observation).not.toContain("store c2");
    expect(warnings).toEqual([["deploys", ["store c2 is Unavailable"]]]);
  });
  it("refuses an unsafe service name before any request", async () => {
    expect((await read(config, 'x"} or up{a="')).step.status).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("deploy history settings", () => {
  const sources = (cfg: TelemetryConfig) => new LiveTelemetryAdapter(cfg, { at, allowInternalKb: true }).sources();
  it("changes nothing without a deploys query, or without Prometheus", async () => {
    for (const cfg of [off, { ...config, prometheus: undefined }]) {
      expect(sources(cfg).overview).not.toContain("get_deploy_history");
      expect(sources(cfg).unavailable).toMatchObject({ get_deploy_history: "No deploy history source is connected" });
      expect((await read(cfg)).step).toMatchObject({ status: "error", observation: expect.stringContaining("No deploy history source is connected") });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("is read before planning when it is configured", () => expect(sources(config)).toEqual({ overview: ["get_metrics", "get_deploy_history"], unavailable: { get_logs: "No log source is connected" } }));
  it("requires a query for exactly one service", () => {
    expect(TelemetryFileSchema.safeParse({ deploys: { query: "count by (version) (app_build_info)" } }).success).toBe(false);
  });
});
