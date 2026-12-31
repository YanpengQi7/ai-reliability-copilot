// Runs the commands from the packed and installed npm package, not from the source.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEPLOYS_CONFIG, FAKE_SECRET, startFakes, TELEMETRY_CONFIG, type Fakes } from "./fakes";

let fakes: Fakes, dir: string;
/** Neither npm's settings for this run nor real keys may reach the commands. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_|_API_KEY$|^(PROMETHEUS|LOKI|OLLAMA|SRE_COPILOT)_|^TELEMETRY_CONFIG$|^ANALYSIS_MODEL$/i.test(name)));

beforeAll(async () => {
  fakes = await startFakes();
  dir = mkdtempSync(join(tmpdir(), "sre-package-"));
  mkdirSync(join(dir, "app"));
  const npm = (args: string[], cwd: string) => execFileSync("npm", args, { cwd, env: cleanEnv() as NodeJS.ProcessEnv, stdio: "pipe" });
  npm(["pack", "--pack-destination", dir], resolve("cli"));
  const tarball = readdirSync(dir).find(file => file.endsWith(".tgz"))!;
  writeFileSync(join(dir, "app/package.json"), "{}");
  // Offline, because the package must not need any other package.
  npm(["install", "--offline", "--no-audit", "--no-fund", "--prefix", join(dir, "app"), join(dir, tarball)], join(dir, "app"));
  writeFileSync(join(dir, "app/telemetry.json"), JSON.stringify(TELEMETRY_CONFIG));
  writeFileSync(join(dir, "app/deploys.json"), JSON.stringify(DEPLOYS_CONFIG));
}, 60_000);
afterAll(async () => { await fakes.close(); rmSync(dir, { recursive: true }); });
beforeEach(() => fakes.reset());

function sre(args: string[], env: Record<string, string> = {}, input = "") {
  return new Promise<{ code: number | null; out: string; err: string }>(done => {
    const child = spawn(join(dir, "app/node_modules/.bin/sre"), args, { cwd: join(dir, "app"), env: { ...cleanEnv(), ...env } as NodeJS.ProcessEnv });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("close", code => done({ code, out, err }));
    child.stdin.end(input);
  });
}
const live = () => ({ ...fakes.env, TELEMETRY_CONFIG: "telemetry.json" });

describe("installed package", () => {
  it("contains only what it needs", () => {
    expect(readdirSync(join(dir, "app/node_modules")).filter(name => !name.startsWith("."))).toEqual(["sre-copilot-cli"]);
    expect(readdirSync(join(dir, "app/node_modules/sre-copilot-cli")).sort()).toEqual(["LICENSE", "README.md", "bin", "dist", "package.json"]);
  });
  it("runs under its package name, as `npx sre-copilot-cli` does", () => {
    const out = execFileSync("npx", ["--offline", "--no", "--", "sre-copilot-cli", "--help"], { cwd: join(dir, "app"), env: cleanEnv() as NodeJS.ProcessEnv, encoding: "utf8", stdio: "pipe" });
    expect(out).toContain("sre investigate");
  });
  it("prints the version of the package", async () => {
    const { version } = JSON.parse(readFileSync("cli/package.json", "utf8"));
    expect(await sre(["--version"])).toEqual({ code: 0, out: `${version}\n`, err: "" });
  });
  it("explains its commands, and refuses unknown ones", async () => {
    expect(await sre(["--help"])).toMatchObject({ code: 0, out: expect.stringMatching(/^sre: .*\n\n.*vLLM.*\n {2}sre vllm http[\s\S]*sre investigate[\s\S]*sre check[\s\S]*sre mcp[\s\S]*sre analyze/) });
    expect(await sre(["investigate", "--help"])).toMatchObject({ code: 0, out: expect.stringContaining("--service") });
    expect(await sre(["analyze", "--help"])).toMatchObject({ code: 0, out: expect.stringContaining("SRE_COPILOT_URL") });
    expect(await sre(["restart"])).toMatchObject({ code: 1, err: expect.stringContaining("unknown command: restart") });
  });
});

describe("sre investigate", () => {
  it("prints a diagnosis whose references are in the evidence list", async () => {
    const { code, out } = await sre(["investigate", "--service", "checkout", "--context", "-"], live(), `p99 is 8s, password=${FAKE_SECRET}`);
    expect(code).toBe(0);
    expect(out).toContain("[SEV2] supported");
    const cited = /supported by: (.*)/.exec(out)![1].split(", ");
    expect(cited).toHaveLength(2);
    for (const id of cited) expect(out).toContain(`\n  [${id}] `);
    expect(out + JSON.stringify(fakes.modelRequests)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(fakes.modelRequests)).toContain("p99 is 8s");
    expect(out).not.toContain("\u001b");
  });
  it("prints only JSON on standard output with --json", async () => {
    const { code, out } = await sre(["investigate", "--service", "checkout", "--json", "--lang", "zh"], live());
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ language: "zh", validation: "passed", diagnosis: { conclusion_status: "supported" }, trace: [{ tool: "get_metrics", status: "ok" }, { tool: "get_logs", status: "ok" }] });
  });
  it("stops quietly when the reader of its output stops", async () => {
    const answer = fakes.state.answer;
    fakes.state.answer = request => ({ ...answer(request) as object, ...(Array.isArray(request.input.evidence) ? {} : { missing_information: Array(20_000).fill("deploy history") }) });
    const { err } = await new Promise<{ err: string }>(done => {
      const child = spawn(join(dir, "app/node_modules/.bin/sre"), ["investigate", "--service", "checkout"], { cwd: join(dir, "app"), env: { ...cleanEnv(), ...live() } as unknown as NodeJS.ProcessEnv });
      let err = "";
      child.stderr.on("data", d => { err += d; });
      child.stdout.once("data", () => child.stdout.destroy());
      child.on("close", () => done({ err }));
    });
    expect(err).toContain("investigating checkout");
    expect(err).not.toContain("EPIPE");
  });
  it("reads a past incident at one fixed time", async () => {
    const { out } = await sre(["investigate", "--service", "checkout", "--at", "2026-12-01T12:00:00Z", "--json"], live());
    expect(new Set(JSON.parse(out).evidence.filter((e: { kind: string }) => e.kind === "metric").map((e: { observed_at: string }) => e.observed_at))).toEqual(new Set(["2026-12-01T12:00:00.000Z"]));
  });
  it.each([
    ["no service", [], {}, "Name the service"],
    ["PromQL as the service", ["--service", 'x"} or up{a="'], {}, "not allowed in telemetry queries"],
    ["a raw query option", ["--service", "checkout", "--query", "up"], {}, "Unknown option '--query'"],
    ["a time that is not ISO 8601", ["--service", "checkout", "--at", "5"], {}, "must be ISO 8601"],
    ["a future time", ["--service", "checkout", "--at", "2999-01-01T00:00:00Z"], {}, "future"],
    ["no source", ["--service", "checkout"], { PROMETHEUS_URL: "", LOKI_URL: "" }, "Set PROMETHEUS_URL, LOKI_URL or both"],
    ["no config", ["--service", "checkout"], { TELEMETRY_CONFIG: "" }, "--config <file>"],
    ["an unreadable config", ["--service", "checkout", "--config", "missing.json"], {}, "could not be read"],
    ["no model key", ["--service", "checkout", "--model", "anthropic:claude-sonnet-5-6"], {}, "ANTHROPIC_API_KEY is not configured."],
  ])("explains %s before any request", async (_case, args, env, message) => {
    expect(await sre(["investigate", ...args], { ...live(), ...env })).toMatchObject({ code: 1, out: "", err: expect.stringContaining(message) });
    expect([...fakes.metricQueries, ...fakes.logQueries, ...fakes.modelRequests]).toEqual([]);
  });
  it("reads settings from an env file without replacing existing ones", async () => {
    const { PROMETHEUS_URL, ...rest } = live();
    writeFileSync(join(dir, "app/settings.env"), `PROMETHEUS_URL=${PROMETHEUS_URL}\nANALYSIS_MODEL=wrong\n`);
    expect((await sre(["investigate", "--service", "checkout", "--env-file", "settings.env"], rest)).code).toBe(0);
  });
  it("separates a failed run, unreadable telemetry and a missing diagnosis by exit code", async () => {
    fakes.state.modelStatus = 401;
    expect(await sre(["investigate", "--service", "checkout"], live())).toMatchObject({ code: 2, out: "", err: expect.stringContaining("rejected the API key") });
    fakes.reset();
    expect(await sre(["investigate", "--service", "checkout"], { ...live(), PROMETHEUS_URL: "http://127.0.0.1:9", LOKI_URL: "" })).toMatchObject({ code: 2, err: expect.stringContaining("No metrics or logs could be read") });
    expect(await sre(["investigate", "--service", "chekout"], live())).toMatchObject({ code: 4, err: expect.stringContaining("Check the service name") });
  });
  it("says why a query failed, but not to the model", async () => {
    fakes.state.brokenQuery = "errors";
    const { code, err } = await sre(["investigate", "--service", "checkout"], live());
    expect(code).toBe(0);
    expect(err).toContain("could not read error_ratio: Prometheus returned HTTP 400: invalid parameter");
    expect(JSON.stringify(fakes.modelRequests)).toContain("error_ratio: query failed");
    expect(JSON.stringify(fakes.modelRequests)).not.toContain("parse error");
  });
  it("tells the model that metrics can be incomplete, and shows the warning itself only to the operator", async () => {
    fakes.state.warning = "store c2 is Unavailable";
    const { code, out, err } = await sre(["investigate", "--service", "checkout"], live());
    expect(code).toBe(0);
    expect(err).toMatch(/warning for .*pool_in_use.*: store c2 is Unavailable/);
    expect(out).toContain("Prometheus answered with a warning for every metric");
    expect(JSON.stringify(fakes.modelRequests)).toContain("Prometheus answered with a warning for every metric");
    expect(out + JSON.stringify(fakes.modelRequests)).not.toContain("store c2");
    expect(await sre(["investigate", "--service", "chekout"], { ...live(), LOKI_URL: "" })).toMatchObject({ err: expect.stringContaining("rests on the alert text alone") });
  });
  it("withholds a diagnosis that cites evidence it was not given", async () => {
    const answer = fakes.state.answer;
    fakes.state.answer = request => JSON.parse(JSON.stringify(answer(request)).replaceAll(/prom-[0-9a-f]+/g, "prom-invented"));
    const { code, out } = await sre(["investigate", "--service", "checkout"], live());
    expect(code).toBe(4);
    expect(out).toContain("failed the evidence checks");
    expect(out).toContain("error_ratio = 24 %");
    expect(out).not.toContain("pool is exhausted");
  });
});

describe("sre check", () => {
  const sources = () => { const { PROMETHEUS_URL, LOKI_URL, TELEMETRY_CONFIG } = live(); return { PROMETHEUS_URL, LOKI_URL, TELEMETRY_CONFIG }; };

  it("prints what the model would see, without a model key", async () => {
    const { code, out } = await sre(["check", "--service", "checkout"], sources());
    expect(code).toBe(0);
    expect(out).toContain("error_ratio = 24 %");
    expect(out).toContain("timeout acquiring connection");
    expect(out).not.toContain(FAKE_SECRET);
    expect(fakes.modelRequests).toEqual([]);
  });
  it("reads the deploy history only when the config has a query for it", async () => {
    expect((await sre(["check", "--service", "checkout"], sources())).out).not.toContain("get_deploy_history");
    const { code, out } = await sre(["check", "--service", "checkout", "--config", "deploys.json"], sources());
    expect(code).toBe(0);
    expect(out).toMatch(/get_deploy_history: 2 records\n {2}- 1 new version was seen/);
    expect(await sre(["check", "--service", "chekout", "--config", "deploys.json"], { ...sources(), LOKI_URL: "" })).toMatchObject({ code: 4, out: expect.stringContaining("Whether something was deployed is unknown") });
    fakes.state.brokenQuery = "count by";
    expect(await sre(["check", "--service", "checkout", "--config", "deploys.json"], sources())).toMatchObject({ code: 2, err: expect.stringMatching(/^error: deploys: Prometheus returned HTTP 400: /) });
  });
  it("fails when one of several queries is wrong, and says why", async () => {
    fakes.state.brokenQuery = "errors";
    const { code, out, err } = await sre(["check", "--service", "checkout"], sources());
    expect(code).toBe(2);
    expect(out).toContain("pool_in_use = 100 connections");
    expect(err).toBe('error: error_ratio: Prometheus returned HTTP 400: invalid parameter "query": 1:9: parse error: unclosed left parenthesis\n');
  });
  it("shows a warning without failing, and still says when nothing was found", async () => {
    fakes.state.warning = "store c2 is Unavailable";
    const found = await sre(["check", "--service", "checkout"], sources());
    expect(found).toMatchObject({ code: 0, out: expect.stringContaining("can be incomplete or wrong"), err: expect.stringMatching(/^warning: .*: store c2 is Unavailable\n$/) });
    expect(found.out).not.toContain("store c2");
    expect(await sre(["check", "--service", "chekout"], { ...sources(), LOKI_URL: "" })).toMatchObject({ code: 4, out: expect.stringContaining("samples can be missing"), err: expect.stringContaining("Check the service name") });
  });
  it("gives one reason once for all queries it stopped, and names a refused redirect", async () => {
    expect((await sre(["check", "--service", "checkout"], { ...sources(), PROMETHEUS_URL: "http://127.0.0.1:9", LOKI_URL: "" })).err).toMatch(/^error: error_ratio, pool_in_use: Prometheus could not be reached.*\n$/);
    const login = createServer((_req, res) => { res.writeHead(302, { location: "/login" }); res.end(); });
    await new Promise<void>(done => login.listen(0, "127.0.0.1", done));
    const { err } = await sre(["check", "--service", "checkout"], { ...sources(), PROMETHEUS_URL: `http://127.0.0.1:${(login.address() as AddressInfo).port}` });
    login.close();
    expect(err).toContain("redirects to another address");
  });
  it("separates a source without data from one that cannot be read", async () => {
    expect(await sre(["check", "--service", "chekout"], sources())).toMatchObject({ code: 4, err: expect.stringContaining("Check the service name") });
    expect(await sre(["check", "--service", "checkout"], { ...sources(), PROMETHEUS_URL: "http://127.0.0.1:9" })).toMatchObject({ code: 2 });
  });
});

describe("sre vllm", () => {
  it("is in the package", async () => {
    expect(await sre(["vllm", "--help"])).toMatchObject({ code: 0, out: expect.stringContaining("/health_generate") });
  });
});

describe("sre mcp", () => {
  const messages = (...calls: { method: string; params?: unknown }[]) => [
    { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    ...calls.map((call, i) => ({ jsonrpc: "2.0", id: i + 1, ...call })),
  ].map(message => `${JSON.stringify(message)}\n`).join("");

  it("answers initialize, tools/list and a read over standard input and output, without a model key", async () => {
    const { PROMETHEUS_URL, LOKI_URL, TELEMETRY_CONFIG } = live();
    const { code, out } = await sre(["mcp"], { PROMETHEUS_URL, LOKI_URL, TELEMETRY_CONFIG }, messages({ method: "tools/list" }, { method: "tools/call", params: { name: "get_metrics", arguments: { service: "checkout" } } }));
    expect(code).toBe(0);
    const replies = new Map(out.trim().split("\n").map(line => JSON.parse(line)).map(reply => [reply.id, reply.result]));
    expect(replies.get(0)).toMatchObject({ serverInfo: { name: "sre-copilot" }, instructions: expect.stringContaining("PromQL and LogQL are not accepted") });
    expect(replies.get(1).tools.map((tool: { name: string }) => tool.name)).toEqual(["list_sources", "get_metrics", "get_logs"]);
    expect(replies.get(2).content[0].text).toContain("error_ratio = 24 %");
  });
  it("explains missing settings and keeps standard output empty", async () => {
    expect(await sre(["mcp"])).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Set PROMETHEUS_URL") });
  });
});
