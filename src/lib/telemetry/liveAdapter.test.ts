import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchTool, type DispatchContext } from "../agent/tools";
import { loadTelemetryConfig, TelemetryFileSchema, type TelemetryConfig } from "./config";
import type { TelemetryReadError } from "./http";
import { LiveTelemetryAdapter } from "./liveAdapter";
import { foundData } from "./partial";
import { redactTelemetry } from "./redact";

vi.mock("../kb", () => ({ retrieveContext: vi.fn(async () => ({ mode: "none", chunks: [] })) }));

const at = "2026-12-01T12:00:00.000Z", atNs = BigInt(Date.parse(at)) * BigInt(1_000_000);
const config: TelemetryConfig = {
  ...TelemetryFileSchema.parse({
    metrics: [
      { name: "error_ratio", unit: "%", window: "5m", query: 'errors{service="$service"}' },
      { name: "latency_p99", description: "request duration", unit: "s", window: "5m", query: 'p99{service="$service"}' },
    ],
    logs: { selector: '{service_name="$service"}' },
  }),
  prometheus: { url: "http://prom.internal", authorization: "Bearer secret-token" },
  loki: { url: "http://loki.internal" },
};
const vector = (...values: [Record<string, string>, string][]) => Response.json({ status: "success", data: { resultType: "vector", result: values.map(([metric, value]) => ({ metric, value: [1, value] })) } });
const streams = (...values: [string, string][]) => Response.json({ status: "success", data: { resultType: "streams", result: [{ stream: {}, values }] } });
const run = (tool: string, input: Record<string, unknown>, cfg = config, allowInternalKb = true) => {
  const context: DispatchContext = { ctx: { raw_context: "" }, callCounts: {}, evidenceAt: at, adapter: new LiveTelemetryAdapter(cfg, { at, allowInternalKb }) };
  return dispatchTool(1, tool, input, context);
};
const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const params = (call: number) => new URL(fetchMock.mock.calls[call][0]).searchParams;

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal("fetch", fetchMock); });
afterEach(() => vi.unstubAllGlobals());

describe("live Prometheus reads", () => {
  it("returns a structured current value with its baseline at the fixed cutoff", async () => {
    fetchMock.mockImplementation(async url => vector([{ pod: "a" }, new URL(url).searchParams.get("time") === String(Date.parse(at) / 1000) ? "12.5" : "0.4"]));
    const step = await run("get_metrics", { service: "checkout", filter: "error" });
    expect(step.status).toBe("ok");
    expect(step.evidence).toHaveLength(1);
    expect(step.evidence![0]).toMatchObject({ service: "checkout", observed_at: at, measurement: { metric: 'error_ratio{pod="a"}', value: 12.5, unit: "%", window: "5m" } });
    expect(step.evidence![0].text).toContain("60m earlier: 0.4");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(params(0).get("query")).toBe('errors{service="checkout"}');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "error", headers: { authorization: "Bearer secret-token" } });
  });
  it("reads a service whose name contains a slash", async () => {
    fetchMock.mockImplementation(async () => vector([{ service: "shop/checkout" }, "3"]));
    expect((await run("get_metrics", { service: "shop/checkout", filter: "error" })).evidence![0]).toMatchObject({ service: "shop/checkout", measurement: { metric: "error_ratio", value: 3 } });
    expect(params(0).get("query")).toBe('errors{service="shop/checkout"}');
  });
  it("names the tenant only to a backend that has one", async () => {
    fetchMock.mockImplementation(async url => url.includes("prom") ? vector([{}, "3"]) : streams());
    const cfg = { ...config, loki: { url: "http://loki.internal", orgId: "team-a" } };
    await run("get_logs", { service: "checkout" }, cfg);
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({ "x-scope-orgid": "team-a" });
    await run("get_metrics", { service: "checkout" }, cfg);
    expect(fetchMock.mock.calls[1][1].headers).not.toHaveProperty("x-scope-orgid");
  });
  it("keeps a failed query and a missing metric visible next to successful ones", async () => {
    fetchMock.mockImplementation(async url => url.includes("errors") ? new Response("private backend detail", { status: 422 }) : vector([{}, "2"]));
    const failed = await run("get_metrics", { service: "checkout" });
    expect(failed.status).toBe("ok");
    expect(failed.observation).toContain("error_ratio: query failed");
    expect(failed.observation).not.toContain("private backend detail");
    fetchMock.mockImplementation(async url => url.includes("errors") ? vector() : vector([{}, "2"]));
    expect((await run("get_metrics", { service: "checkout" })).observation).toContain("error_ratio: no samples");
  });
  it("rounds float noise identically in text and measurement", async () => {
    fetchMock.mockImplementation(async () => vector([{}, "9.999999999999998"]));
    const step = await run("get_metrics", { service: "checkout", filter: "error" });
    expect(step.evidence![0].measurement!.value).toBe(10);
    expect(step.evidence![0].text).toContain("error_ratio = 10 %");
  });
  it("omits the scoping label so a claim can cite the plain metric name", async () => {
    fetchMock.mockImplementation(async () => vector([{ service: "checkout", pod: "a" }, "3"]));
    expect((await run("get_metrics", { service: "checkout", filter: "error" })).evidence![0].measurement!.metric).toBe('error_ratio{pod="a"}');
    fetchMock.mockImplementation(async () => vector([{ service: "checkout" }, "3"]));
    expect((await run("get_metrics", { service: "checkout", filter: "error" })).evidence![0].measurement!.metric).toBe("error_ratio");
  });
  it("never records NaN as a measurement", async () => {
    fetchMock.mockImplementation(async () => vector([{}, "NaN"]));
    const step = await run("get_metrics", { service: "checkout", filter: "error" });
    expect(step.evidence![0].measurement).toBeUndefined();
    expect(step.evidence![0].text).toContain("not a usable number");
  });
  it("reports total failure without leaking the URL or credentials", async () => {
    fetchMock.mockRejectedValue(new TypeError("connect http://prom.internal Bearer secret-token"));
    const step = await run("get_metrics", { service: "checkout" });
    expect(step.status).toBe("error");
    expect(step.observation).toContain("Prometheus could not be reached");
    expect(step.observation).not.toMatch(/prom\.internal|secret-token/);
  });
  it("tells only the operator what the backend said, without the credentials", async () => {
    const failures: [string, string | undefined][] = [];
    const adapter = new LiveTelemetryAdapter(config, { at, allowInternalKb: false, onFailure: (query, error) => failures.push([query, (error as TelemetryReadError).detail]) });
    fetchMock.mockImplementation(async url => url.includes("errors") ? Response.json({ status: "error", error: "parse error: unclosed left parenthesis, sent with secret-token" }, { status: 400 }) : vector([{}, "2"]));
    expect(JSON.stringify(await adapter.read("get_metrics", { service: "checkout" }))).not.toContain("parse error");
    fetchMock.mockImplementation(async () => new Response("no org id\n", { status: 401 }));
    await expect(adapter.read("get_logs", { service: "checkout" })).rejects.toThrow(/^Loki returned HTTP 401$/);
    fetchMock.mockImplementation(async () => new Response("<html>Log in</html>", { status: 403 }));
    await expect(adapter.read("get_logs", { service: "checkout" })).rejects.toThrow("HTTP 403");
    fetchMock.mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND loki.internal"), { code: "ENOTFOUND" }) }));
    await expect(adapter.read("get_logs", { service: "checkout" })).rejects.toThrow(/^Loki could not be reached$/);
    expect(failures).toEqual([["error_ratio", "parse error: unclosed left parenthesis, sent with [REDACTED]"], ["logs", "no org id"], ["logs", undefined], ["logs", "ENOTFOUND"]]);
  });
  it("does not get stuck on a very long error text", async () => {
    const details: (string | undefined)[] = [], started = Date.now();
    const adapter = new LiveTelemetryAdapter(config, { at, allowInternalKb: false, onFailure: (_query, error) => details.push((error as TelemetryReadError).detail) });
    fetchMock.mockImplementation(async () => new Response(`upstream failed: ${"a.".repeat(50_000)}`, { status: 500 }));
    await expect(adapter.read("get_logs", { service: "checkout" })).rejects.toThrow("HTTP 500");
    expect(details).toEqual([expect.stringMatching(/^upstream failed: .{283}…$/)]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
  it.each(['x"} or up{a="', "a b", ".*", "$service"])("refuses unsafe service name %s before any request", async service => {
    expect((await run("get_metrics", { service })).status).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("wide metric catalogs", () => {
  const wide: TelemetryConfig = { ...config, metrics: Array.from({ length: 11 }, (_, i) => ({ name: `metric_${i}`, unit: "%", window: "5m", query: `m${i}{service="$service"}` })) };
  it("shows a changed metric listed last and still accounts for every steady one", async () => {
    fetchMock.mockImplementation(async url => {
      const q = new URL(url).searchParams, now = q.get("time") === String(Date.parse(at) / 1000);
      return vector([{}, q.get("query")!.startsWith("m10{") && now ? "2" : "94"]);
    });
    const step = await run("get_metrics", { service: "checkout" }, wide);
    expect(step.reason).toBeUndefined();
    expect(step.evidence).toHaveLength(2);
    expect(step.evidence![1].measurement).toMatchObject({ metric: "metric_10", value: 2 });
    for (let i = 0; i < 10; i++) expect(step.observation).toContain(`metric_${i} 94 %`);
  });
  // Now and one hour earlier. The logs of this incident would name only the pool.
  const incident: Record<string, [string, string, string]> = {
    error_ratio: ["%", "6.98704", "0.200295"], latency_p99: ["s", "2.40661", "0.298503"], db_pool_utilization: ["%", "87.4721", "30.1402"],
    db_query_latency_p99: ["s", "0.0899724", "0.0199001"], cache_hit_ratio: ["%", "34.9422", "93.2351"], request_rate: ["req/s", "119.903", "119.592"],
  };
  const readIncident = (changes: typeof incident = {}, service = "invoices-api") => {
    const values = { ...incident, ...changes };
    fetchMock.mockImplementation(async url => {
      const q = new URL(url).searchParams, [, now, before] = values[q.get("query")!.split("{")[0]];
      return vector([{}, q.get("time") === String(Date.parse(at) / 1000) ? now : before]);
    });
    return run("get_metrics", { service }, { ...config, metrics: Object.entries(values).map(([name, [unit]]) => ({ name, unit, window: "5m", query: `${name}{service="$service"}` })) });
  };
  const measured = (step: Awaited<ReturnType<typeof run>>) => step.evidence!.flatMap(e => e.measurement?.metric ?? []);
  it("counts a falling hit ratio by its misses, so it keeps a value that a claim can cite", async () => {
    const step = await readIncident({}, "invoices-api-production-eu-west-1-blue-deployment-primary");
    // The budget has no room for every detail here, so the order decides which one is only listed.
    expect(step.observation).toContain("Also changed");
    expect(measured(step).slice(0, 2)).toEqual(["error_ratio", "cache_hit_ratio"]);
  });
  it("does not call a clear fall from near 100% steady, but ignores a small one", async () => {
    // Misses went from 6% to 20%, which is still less than 20% of the hit ratio itself.
    expect(measured(await readIncident({ cache_hit_ratio: ["%", "80", "94"] }))).toContain("cache_hit_ratio");
    const small = await readIncident({ cache_hit_ratio: ["%", "91", "94"] });
    expect(measured(small)).not.toContain("cache_hit_ratio");
    expect(small.observation).toContain("cache_hit_ratio 91 % (was 94)");
  });
  it("does not raise a filling resource, or a value that is not a share of 100", async () => {
    const step = await readIncident({ db_pool_utilization: ["%", "40", "33"], cache_hit_ratio: ["%", "260", "300"], request_rate: ["req/s", "80", "94"] });
    expect(measured(step)).toEqual(["error_ratio", "latency_p99", "db_query_latency_p99"]);
  });
  it("treats a metric without a baseline as changed", async () => {
    fetchMock.mockImplementation(async url => new URL(url).searchParams.get("time") === String(Date.parse(at) / 1000) || !url.includes("m3%7B") ? vector([{}, "50"]) : vector());
    const step = await run("get_metrics", { service: "checkout" }, wide);
    expect(step.evidence!.find(e => e.measurement)?.measurement!.metric).toBe("metric_3");
  });
  it("accounts for every metric when none has a baseline and details do not fit", async () => {
    const cfg = { ...config, ...TelemetryFileSchema.parse({ metrics: Array.from({ length: 12 }, (_, i) => ({ name: `signal_number_${i}`, unit: "requests", window: "1m", query: `m${i}{service="$service"}` })) }) };
    fetchMock.mockImplementation(async url => new URL(url).searchParams.get("time") === String(Date.parse(at) / 1000) ? vector([{}, "7"]) : vector());
    const step = await run("get_metrics", { service: "checkout" }, cfg);
    expect(step.reason).toBeUndefined();
    for (let i = 0; i < 12; i++) expect(step.observation).toContain(`signal_number_${i} `);
  });
});

describe("live Loki reads", () => {
  it("groups similar lines and ranks a rare error above routine noise", async () => {
    fetchMock.mockResolvedValue(streams(
      [String(atNs - BigInt(1)), "GET /cart 200 in 12ms"], [String(atNs - BigInt(2)), "GET /cart 200 in 15ms"],
      [String(atNs - BigInt(5)), "ERROR pool exhausted after 30s"],
    ));
    const step = await run("get_logs", { service: "checkout" });
    expect(step.evidence).toHaveLength(2);
    expect(step.evidence![0]).toMatchObject({ kind: "log", observed_at: "2026-12-01T11:59:59.999999995Z", text: "ERROR pool exhausted after 30s" });
    expect(step.evidence![1].text).toContain("2 similar lines");
  });
  it("groups lines that differ only in an ID, not those that differ in words like it", async () => {
    fetchMock.mockResolvedValue(streams(...["job 3f2a-bead-01 done", "job 77aa-cafe-9c done", "job a-b-a-b-a-b done", "job b-a-b-a-b-a done"].map((text, i): [string, string] => [String(atNs - BigInt(i)), text])));
    expect((await run("get_logs", { service: "checkout" })).evidence!.map(e => e.text.replace(/ \[2 similar.*/, " x2"))).toEqual(["job 3f2a-bead-01 done x2", "job a-b-a-b-a-b done", "job b-a-b-a-b-a done"]);
  });
  it("escapes the search text so it stays a literal", async () => {
    fetchMock.mockResolvedValue(streams());
    const step = await run("get_logs", { service: "checkout", query: 'a.b" |= "x' });
    expect(step.status).toBe("empty");
    expect(params(0).get("query")).toBe('{service_name="checkout"} |~ "(?i)a\\\\.b\\" \\\\|= \\"x"');
    expect(params(0).get("end")).toBe(String(atNs));
  });
});

describe("busy and varied logs", () => {
  const line = (n: number, text: string): [string, string] => [String(atNs - BigInt(n)), text];
  it("finds an older error that the newest lines do not reach", async () => {
    const newest = Array.from({ length: 500 }, (_, i) => line(i, `INFO request ${i} done`));
    fetchMock.mockImplementation(async url => new URL(url).searchParams.get("query")!.includes("fatal") ? streams(line(9_000, "ERROR engine died")) : streams(...newest));
    const step = await run("get_logs", { service: "checkout" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(step.evidence!.map(e => e.text)).toEqual(["ERROR engine died", expect.stringContaining("500 similar lines")]);
  });
  it("keeps the newest lines when the error read fails, and skips it when all lines fit", async () => {
    const newest = Array.from({ length: 500 }, (_, i) => line(i, `ERROR request ${i} failed`));
    fetchMock.mockImplementation(async url => new URL(url).searchParams.get("query")!.includes("fatal") ? new Response("", { status: 500 }) : streams(...newest));
    expect((await run("get_logs", { service: "checkout" })).observation).toContain("counts cover only the newest 500 lines");
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => streams(line(1, "INFO ok")));
    await run("get_logs", { service: "checkout" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("accounts for every pattern when details do not fit", async () => {
    const names = ["alpha", "bravo", "cargo", "delta", "eagle", "forge", "glide", "hotel", "index", "joker", "kappa", "lemon"];
    fetchMock.mockImplementation(async () => streams(...names.map((name, i) => line(i, `ERROR component ${name} failed ${"while handling a request ".repeat(8)}`))));
    const step = await run("get_logs", { service: "checkout" });
    expect(step.reason).toBeUndefined();
    for (const name of names) expect(step.observation).toContain(`component ${name}`);
  });
});

describe("incomplete answers", () => {
  // Seen from Thanos 0.39.2 with one of two stores stopped, shortened.
  const STORE_DOWN = "fetch series for {cluster=\"c2\"}: rpc error: code = Unavailable, sent with secret-token";
  const INFO = 'PromQL info: metric might not be a counter, name does not end in _total/_sum/_count/_bucket: "queue"';
  const withNotes = async (answer: Response, notes: object) => Response.json({ ...(await answer.json()), ...notes });
  const read = async (tool: string, cfg = config) => {
    const warnings: [string, string[]][] = [], failures: string[] = [];
    const adapter = new LiveTelemetryAdapter(cfg, { at, allowInternalKb: false, onWarning: (query, texts) => warnings.push([query, texts]), onFailure: query => failures.push(query) });
    const step = await dispatchTool(1, tool, { service: "checkout" }, { ctx: { raw_context: "" }, callCounts: {}, evidenceAt: at, adapter });
    return { step, warnings, failures };
  };

  it("says that metrics can be incomplete, and shows the backend's words only to the operator", async () => {
    fetchMock.mockImplementation(async url => withNotes(vector([{}, "2"]), url.includes("p99") ? { warnings: [STORE_DOWN] } : {}));
    const { step, warnings } = await read("get_metrics");
    expect(step.evidence).toHaveLength(3);
    expect(step.evidence![0]).toMatchObject({ kind: "metric", service: "checkout", text: "Prometheus answered with a warning for latency_p99. Current or earlier values can be incomplete or wrong, and series can be missing." });
    expect(JSON.stringify(step)).not.toContain("rpc error");
    expect(warnings).toEqual([["latency_p99", [expect.stringMatching(/rpc error.*sent with \[REDACTED\]$/)]]]);
  });
  it("does not call a warned answer without samples or lines an empty read", async () => {
    fetchMock.mockImplementation(async () => withNotes(vector(), { warnings: [STORE_DOWN] }));
    const metrics = (await read("get_metrics")).step;
    expect(metrics.observation).toContain("samples can be missing");
    expect(foundData(metrics.evidence)).toBe(false);
    fetchMock.mockImplementation(async () => withNotes(streams(), { warnings: ["returning partial results"] }));
    const logs = await read("get_logs");
    expect(logs.step.evidence!.map(e => e.text)).toEqual(["No log lines matched, but Loki answered with a warning, so log lines can be missing."]);
    expect(logs.warnings).toEqual([["logs", ["returning partial results"]]]);
  });
  it("ignores info annotations, also where Thanos and older Prometheus versions put them", async () => {
    fetchMock.mockImplementation(async () => vector([{}, "2"]));
    const plain = (await read("get_metrics")).step.observation;
    for (const notes of [{ infos: [INFO] }, { warnings: [INFO] }, { warnings: [] }, { warnings: null }]) {
      fetchMock.mockImplementation(async () => withNotes(vector([{}, "2"]), notes));
      expect(await read("get_metrics")).toMatchObject({ step: { observation: plain }, warnings: [] });
    }
  });
  it("keeps the number of hidden series when a metric is only summarized", async () => {
    const pods = Array.from({ length: 9 }, (_, i): [Record<string, string>, string] => [{ pod: `p${i}` }, "4"]);
    fetchMock.mockImplementation(async () => vector(...pods));
    expect((await read("get_metrics")).step.observation.match(/Showing 5 of 9 series/g)).toHaveLength(2);
  });
  it("says how many log patterns are not shown", async () => {
    const lines = Array.from({ length: 20 }, (_, i): [string, string] => [String(atNs - BigInt(i)), `job ${String.fromCharCode(97 + i)}x done`]);
    fetchMock.mockImplementation(async () => streams(...lines));
    expect((await read("get_logs")).step.evidence!.at(-1)!.text).toContain("[12 of 20 log patterns shown]");
    fetchMock.mockImplementation(async () => streams(...lines.slice(0, 12)));
    expect((await read("get_logs")).step.observation).not.toContain("patterns shown");
  });
  it("reports a failed search for older errors", async () => {
    const newest = Array.from({ length: 500 }, (_, i): [string, string] => [String(atNs - BigInt(i)), `INFO request ${i} done`]);
    fetchMock.mockImplementation(async url => new URL(url).searchParams.get("query")!.includes("fatal") ? new Response("", { status: 500 }) : streams(...newest));
    const { step, failures } = await read("get_logs");
    expect(step.observation).toContain("the search for older errors failed");
    expect(failures).toEqual(["logs (older errors)"]);
  });
});

describe("credential redaction", () => {
  it.each([
    "ERROR login failed password=hunter2secret user=a",
    '{"level":"error","db_password":"hunter2secret","pool":80}',
    "config api_key: hunter2secret, retries: 3",
    "Authorization: Basic hunter2secret",
    "Authorization: Bearer hunter2secret",
    "dial postgres://app:hunter2secret@db:5432/orders failed",
    "GET /callback?access_token=hunter2secret&state=1",
  ])("removes the credential from: %s", line => {
    expect(redactTelemetry(line)).not.toContain("hunter2secret");
    expect(redactTelemetry(line)).toContain("[REDACTED");
  });
  it.each(["tokens=512 model=x", "GET http://api:8080/cart 200", "connection pool exhausted: active=80 max=80"])("keeps diagnostic text: %s", line => {
    expect(redactTelemetry(line)).toBe(line);
  });
  it.each([
    ["spring.datasource.password=hunter2secret", "spring.datasource.password=[REDACTED]"],
    ["--set auth-token='hunter2 secret' x", "--set auth-token=[REDACTED] x"],
    ['{"-x.api-key" : "hunter2\\"secret"}', '{"-x.api-key" : [REDACTED]}'],
    ["dial amqp+ssl://app:hunter2secret@mq", "dial amqp+ssl://app:[REDACTED]@mq"],
  ])("keeps the whole name, also at the end of a long text: %s", (line, clean) => {
    for (const before of ["", "a.b-".repeat(5_000)]) expect(redactTelemetry(before + line)).toBe(before + clean);
  });
  it.each(["a.", "a-", "com.example-"])("stays fast on a very long log line of %s", async text => {
    fetchMock.mockResolvedValue(streams([String(atNs), `ERROR ${text.repeat(100_000 / text.length)} password=hunter2secret`]));
    const started = Date.now();
    expect((await run("get_logs", { service: "checkout" })).evidence![0].text).toMatch(/^ERROR .*… \[truncated\]$/);
    expect(Date.now() - started).toBeLessThan(1_500);
  });
  it("applies to log evidence before it can reach a model", async () => {
    fetchMock.mockResolvedValue(streams([String(atNs), "ERROR pool exhausted password=hunter2secret"]));
    const step = await run("get_logs", { service: "checkout" });
    expect(step.observation).toContain("pool exhausted password=[REDACTED]");
    expect(JSON.stringify(step)).not.toContain("hunter2secret");
  });
});

describe("unavailable sources", () => {
  it("reports unconnected sources as failed checks, not empty results", async () => {
    for (const [tool, input] of [["get_deploy_history", { service: "checkout" }], ["get_logs", { service: "checkout" }]] as const) {
      const step = await run(tool, input, { ...config, loki: undefined });
      expect(step.status).toBe("error");
      expect(step.observation).toContain("is connected");
    }
  });
  it("keeps the private knowledge base closed to unauthorized callers", async () => {
    const step = await run("search_runbooks", { query: "pool" }, config, false);
    expect(step.status).toBe("error");
    expect(step.observation).toContain("unavailable for this caller");
  });
});

describe("telemetry configuration", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "telemetry-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (value: unknown) => { const path = join(dir, "t.json"); writeFileSync(path, JSON.stringify(value)); return path; };

  it("stays disabled without a source", () => expect(loadTelemetryConfig({ TELEMETRY_CONFIG: "missing.json" })).toBeNull());
  it("accepts the vLLM example, which includes a check the engine must answer", () => {
    const loaded = loadTelemetryConfig({ PROMETHEUS_URL: "http://prom.internal", TELEMETRY_CONFIG: "telemetry.vllm.example.json" });
    expect(loaded?.metrics.map(m => m.name)).toContain("generate_check");
  });
  it("accepts the published example", () => {
    expect(loadTelemetryConfig({ PROMETHEUS_URL: "http://localhost:9090/", LOKI_URL: "http://localhost:3100", TELEMETRY_CONFIG: "telemetry.config.example.json" })?.prometheus?.url).toBe("http://localhost:9090");
  });
  it("reads one tenant for each source", () => {
    const loaded = loadTelemetryConfig({ PROMETHEUS_URL: "http://localhost:9090", PROMETHEUS_ORG_ID: "a", LOKI_URL: "http://localhost:3100", LOKI_ORG_ID: " b|c ", TELEMETRY_CONFIG: "telemetry.config.example.json" });
    expect([loaded?.prometheus?.orgId, loaded?.loki?.orgId]).toEqual(["a", "b|c"]);
  });
  it.each(["up", 'up{job=~"$service"}', 'up{job="$service"} or up{job=~"$service.*"}'])("rejects query that is not scoped to one service: %s", query => {
    const path = file({ metrics: [{ name: "up", unit: "bool", window: "instant", query }] });
    expect(() => loadTelemetryConfig({ PROMETHEUS_URL: "http://localhost:9090", TELEMETRY_CONFIG: path })).toThrow("exact label match");
  });
  it("rejects credentials embedded in a URL without echoing them", () => {
    expect(() => loadTelemetryConfig({ PROMETHEUS_URL: "http://user:hunter2@localhost" })).toThrow(/^Put PROMETHEUS credentials in PROMETHEUS_AUTHORIZATION, not in the URL\.$/);
  });
});
