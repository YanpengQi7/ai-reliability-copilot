import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { everyAddress, judge, readMetrics, serverUrl } from "../bin/vllm.mjs";

const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) { server.close(); server.closeAllConnections(); } });
async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function sre(args: string[], env: Record<string, string> = {}, script = ["cli/bin/sre.mjs", "vllm"]) {
  return new Promise<{ code: number | null; out: string; err: string }>(done => {
    const child = spawn(process.execPath, [...script, ...args], { env: { ...process.env, ...env } });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("close", code => done({ code, out, err }));
  });
}
const QUICK = ["--interval", "0.2", "--timeout", "1"];

/** A stand-in for a vLLM server. `tokens` is called for every read of /metrics. */
type Answer = [number, unknown];
type Fake = { generate?: () => Answer | null; running?: number; waiting?: number | (() => number); tokens?: () => number; oneToken?: () => Answer | null; seen?: string[] };
const vllm = ({ generate = () => [200, ""], running = 0, waiting = 0, tokens = () => 100, oneToken = () => [200, {}], seen = [] }: Fake): RequestListener => (req, res) => {
  const path = req.url!.split("?")[0];
  seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`.trim());
  const answer: Answer | null = path === "/health" ? [200, ""]
    : path === "/health_generate" ? generate()
    : path === "/v1/models" ? [200, { data: [{ id: "m" }] }]
    : path === "/v1/completions" ? oneToken()
    : path === "/metrics" ? [200, `# HELP vllm:num_requests_running x\nvllm:num_requests_running{engine="0",model_name="m"} ${running}.0\nvllm:num_requests_waiting{engine="0",model_name="m"} ${typeof waiting === "function" ? waiting() : waiting}.0\nvllm:num_requests_waiting_by_reason{engine="0",reason="capacity"} 99.0\nvllm:generation_tokens_total{engine="0",model_name="m"} ${tokens()}\n`]
    : [404, ""];
  if (!answer) return; // never answers, like a stuck engine
  res.writeHead(answer[0]);
  res.end(typeof answer[1] === "string" ? answer[1] : JSON.stringify(answer[1]));
};
const timedOut = (): Answer => [503, { status: "not_ready", reason: "probe_timeout", message: "x", engine_ranks: [0], timeout_s: 1 }];
const counting = () => { let n = 100; return () => (n += 50); };

describe("the rules, on recordings of a real vLLM 0.35.0 server", () => {
  const { recordings } = JSON.parse(readFileSync("cli/test/vllm-recordings.json", "utf8")) as { recordings: Record<string, { fault_at: number; fault_end: number; expected: string; rows: (number | null)[][] }> };
  // The recorded check ran every 5 seconds with its own time limit, so it shows a fault up to 10 seconds late.
  const LATE = 10;
  it.each(Object.entries(recordings))("%s", (_name, { fault_at, fault_end, expected, rows }) => {
    const metrics = ([, , , running, waiting, tokens, prompt_tokens, kv_cache, preemptions]: (number | null)[]) =>
      running === null ? undefined : { running, waiting: waiting!, tokens: tokens!, prompt_tokens: prompt_tokens!, kv_cache: kv_cache ?? undefined, preemptions: preemptions ?? undefined, tokens_by_engine: {} };
    const verdicts = rows.slice(1).flatMap((row, i) => {
      const last = rows[i], [t, health, generated] = row as number[];
      if (last[0]! < fault_at + LATE || t >= fault_end) return [];
      const none = { path: "", status: 0, seconds: 5, body: "", error: "no answer" };
      return [judge({
        health: health ? { path: "", status: health, seconds: 0, body: "" } : none,
        generate: generated ? { path: "", status: 200, seconds: 0, body: "" } : health ? { path: "", status: 503, seconds: 5, body: '{"reason":"probe_timeout"}' } : none,
        oneToken: undefined, before: metrics(last), after: metrics(row),
      }).verdict];
    });
    expect(verdicts.length).toBeGreaterThan(3);
    expect(new Set(verdicts)).toEqual(new Set([expected]));
  });
});

describe("sre vllm", () => {
  it("finds a stuck engine behind a server that says it is healthy", async () => {
    const { code, out } = await sre([await serve(vllm({ generate: timedOut })), ...QUICK]);
    expect(code).toBe(2);
    expect(out).toMatch(/^ENGINE STUCK/);
    expect(out).toContain("/health still says 200");
    expect(out).toContain("503 probe_timeout");
    expect(out).toContain("0 tokens made");
  });
  it("finds it too when /health_generate never answers", async () => {
    expect(await sre([await serve(vllm({ generate: () => null })), ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^ENGINE STUCK/) });
  });
  it("does not call an engine stuck while it makes tokens", async () => {
    expect(await sre([await serve(vllm({ generate: timedOut, tokens: counting() })), ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^ENGINE SLOW/) });
  });
  it("is not misled by the other engines of the same server", () => {
    const metrics = (one: number) => readMetrics(`vllm:generation_tokens_total{engine="0"} ${one}\nvllm:generation_tokens_total{engine="1"} 7`);
    const ok = { path: "", status: 200, seconds: 0, body: "" };
    expect(judge({ health: ok, generate: { ...ok, status: 503, body: '{"reason":"probe_timeout","engine_ranks":[1]}' }, oneToken: undefined, before: metrics(1), after: metrics(500) })).toMatchObject({ verdict: "engine_stuck", summary: expect.stringContaining("without an answer: 1.") });
  });
  it.each([
    ["ENGINE DEAD", { generate: () => [503, { reason: "engine_dead" }] }],
    ["SLEEPING", { generate: () => [503, { reason: "sleeping" }] }],
    ["ENGINE FAILING", { generate: () => [503, { reason: "probe_failed", message: "CUDA error" }] }],
    ["NOT READY", { generate: () => [503, { error: "scaling" }] }],
    ["OVERLOAD", { running: 4, waiting: 9, tokens: counting() }],
    ["QUEUE NOT MOVING", { running: 0, waiting: 9 }],
  ] as [string, Fake][])("reports %s", async (title, fake) => {
    expect(await sre([await serve(vllm(fake)), ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(new RegExp(`^${title}`)) });
  });
  it("does not hide a queue that appeared during the check", () => {
    const ok = { path: "", status: 200, seconds: 0, body: "" };
    const metrics = (waiting: number, tokens: number) => readMetrics(`vllm:num_requests_waiting{engine="0"} ${waiting}\nvllm:generation_tokens_total{engine="0"} ${tokens}`);
    expect(judge({ health: ok, generate: ok, oneToken: undefined, before: metrics(0, 1), after: metrics(5, 9) })).toMatchObject({ verdict: "no_problem_found", summary: expect.stringContaining("5 requests wait now") });
  });
  // Seen on a slow CI machine: a new vLLM 0.34.0 took 59 seconds for its first token and more than 20 for the second.
  it.each([[0, "no token since"], [1, "only 1 token since"], [9, "only 9 tokens since"]])("does not tell people to restart a new server that has made %i tokens", async (made, text) => {
    const fresh = { tokens: () => made };
    for (const [fake, options] of [[{ ...fresh, generate: timedOut }, []], [{ ...fresh, generate: () => [404, ""], oneToken: () => null }, ["--one-token"]]] as [Fake, string[]][]) {
      const { code, out } = await sre([await serve(vllm(fake)), ...options, ...QUICK]);
      expect(code).toBe(2);
      expect(out).toMatch(/^NOT READY[\s\S]*wait and run this again with --timeout 120/);
      expect(out).toContain(text);
    }
  });
  // Seen on an RTX 5080: while vLLM reads one long prompt, the next one waits for about 0.3 seconds.
  it("does not call short waits a queue, even if the first reads hit them", async () => {
    const waiting = (...reads: number[]) => () => reads.shift() ?? 0;
    const answer = await sre([await serve(vllm({ running: 3, waiting: waiting(1, 1, 1, 0), tokens: counting() })), "--json", ...QUICK]);
    expect(answer.code).toBe(0);
    expect(JSON.parse(answer.out)[0]).toMatchObject({ verdict: "no_problem_found", metrics: { waiting_at_each_read: [1, 1, 1, 0] } });
    expect(await sre([await serve(vllm({ running: 3, waiting: waiting(1, 2, 3, 2, 1), tokens: counting() })), ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^OVERLOAD/) });
  });
  it("does not trust a passing health check when a real token never comes", async () => {
    expect(await sre([await serve(vllm({ oneToken: () => null })), "--one-token", ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^ENGINE SLOW[\s\S]*passes its health check/) });
  });
  it("sends only GET requests to a healthy server, and never the API key", async () => {
    const seen: string[] = [];
    expect(await sre([await serve(vllm({ running: 1, tokens: counting(), seen })), ...QUICK], { VLLM_API_KEY: "k" })).toMatchObject({ code: 0, out: expect.stringMatching(/^NO PROBLEM FOUND/) });
    expect(seen.sort()).toEqual(["GET /health", "GET /health_generate?timeout_s=1", "GET /metrics", "GET /metrics"]);
  });

  describe("without /health_generate, as before vLLM 0.35.0", () => {
    const old = (fake: Fake) => vllm({ generate: () => [404, ""], ...fake });
    it("says that it cannot tell when the server is idle", async () => {
      expect(await sre([await serve(old({})), ...QUICK])).toMatchObject({ code: 4, out: expect.stringContaining("--one-token") });
    });
    it("uses the token counter when requests are running", async () => {
      expect((await sre([await serve(old({ running: 2 })), ...QUICK])).out).toMatch(/^MAYBE STUCK/);
      expect((await sre([await serve(old({ running: 2, waiting: 5 })), ...QUICK])).out).toMatch(/^MAYBE STUCK/);
      expect((await sre([await serve(old({ running: 2, waiting: 5, tokens: counting() })), ...QUICK])).out).toMatch(/^OVERLOAD/);
      expect((await sre([await serve(old({ running: 2, tokens: counting() })), ...QUICK])).out).toMatch(/^NO PROBLEM FOUND/);
    });
    it("asks for one real token on request", async () => {
      const seen: string[] = [];
      expect((await sre([await serve(old({ seen })), "--one-token", ...QUICK], { VLLM_API_KEY: "k" })).out).toMatch(/^NO PROBLEM FOUND/);
      expect(seen).toContain("POST /v1/completions Bearer k");
      expect((await sre([await serve(old({ oneToken: () => null })), "--one-token", ...QUICK])).out).toMatch(/^ENGINE STUCK/);
      expect(await sre([await serve(old({ oneToken: () => [401, "no"] })), "--one-token", ...QUICK])).toMatchObject({ code: 4, out: expect.stringContaining("VLLM_API_KEY") });
    });
  });

  it("tells a server that is down from one that does not answer and from another program", async () => {
    const down = await serve(() => {}), silent = await serve(() => {}), other = await serve((_req, res) => { res.writeHead(404); res.end(); });
    servers.shift()!.close();
    expect(await sre([down, ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^SERVER DOWN/) });
    expect(await sre([silent, ...QUICK])).toMatchObject({ code: 2, out: expect.stringMatching(/^SERVER NOT ANSWERING[\s\S]*\/metrics +no answer/) });
    expect(await sre([other, ...QUICK])).toMatchObject({ code: 4, out: expect.stringMatching(/^NOT VLLM/) });
  });
  it("does not call a web interface that answers every path a healthy server", async () => {
    // Open WebUI has its own /health and shows its page for every path that it does not know.
    const page = await serve((req, res) => { res.end(req.url === "/health" ? '{"status":true}' : "<!doctype html><title>Chat</title>"); });
    expect(await sre([page, ...QUICK])).toMatchObject({ code: 4, out: expect.stringMatching(/^NOT VLLM[\s\S]*not of a web interface/) });
    expect(await sre([page, "--one-token", ...QUICK])).toMatchObject({ code: 4, out: expect.stringMatching(/^NOT VLLM/) });
  });
  it("does not say that nothing waits when it cannot see that", async () => {
    const quiet = await serve((_req, res) => { res.end(); });
    const { code, out } = await sre([quiet, ...QUICK]);
    expect(code).toBe(0);
    expect(out).toContain("cannot see a queue");
    expect(out).not.toContain("No requests are waiting");
  });
  it("checks several replicas and prints JSON", async () => {
    const { code, out } = await sre([await serve(vllm({})), await serve(vllm({ generate: timedOut })), "--json", ...QUICK]);
    expect(code).toBe(2);
    expect(JSON.parse(out)).toMatchObject([{ verdict: "no_problem_found", problem: false }, { verdict: "engine_stuck", problem: true, checks: { health: { status: 200 }, health_generate: { reason: "probe_timeout" } } }]);
  });
  it("runs as a single file, without the rest of the package", async () => {
    expect(await sre([await serve(vllm({})), ...QUICK], {}, ["cli/bin/vllm.mjs"])).toMatchObject({ code: 0, err: "" });
  });
  it("runs from standard input, as in a container that only has Node.js", async () => {
    const url = await serve(vllm({}));
    const result = await new Promise(done => {
      const child = spawn(process.execPath, ["--input-type=module", "-", url, ...QUICK]);
      let out = "";
      child.stdout.on("data", d => { out += d; });
      child.on("close", code => done({ code, out }));
      child.stdin.end(readFileSync("cli/bin/vllm.mjs"));
    });
    expect(result).toMatchObject({ code: 0, out: expect.stringMatching(/^NO PROBLEM FOUND/) });
  });
  it("checks every address of a name", async () => {
    const find = (async () => [{ address: "10.0.0.2", family: 4 }, { address: "10.0.0.1", family: 4 }, { address: "10.0.0.1", family: 4 }, { address: "fd00::1", family: 6 }]) as unknown as Parameters<typeof everyAddress>[1];
    expect(await everyAddress("http://pods:8000", find)).toEqual(["http://10.0.0.1:8000", "http://10.0.0.2:8000", "http://[fd00::1]:8000"]);
    await expect(everyAddress("https://pods", find)).rejects.toThrow("only with http");
    const port = (await serve(vllm({}))).split(":").at(-1);
    expect(await sre([`http://127.0.0.1:${port}`, "--every-address", ...QUICK])).toMatchObject({ code: 0 });
    expect(await sre(["http://no-such-name.invalid", "--every-address", ...QUICK])).toMatchObject({ code: 4, out: expect.stringMatching(/^UNREACHABLE/) });
  });
  it("does not let a server send control sequences to the terminal", async () => {
    const { out } = await sre([await serve(vllm({ generate: () => [503, { reason: "probe_failed", message: "\u001b[2Jx" }] })), ...QUICK]);
    expect(out).toContain("[2Jx");
    expect(out).not.toContain("\u001b");
  });
  it.each([[[], "Give the address"], [["http://x", "--timeout", "0"], "--timeout must be"], [["http://u:p@x"], "Leave user names"], [["http://x", "--nope"], "Unknown option"]])("refuses %j", async (args, message) => {
    expect(await sre(args as string[])).toMatchObject({ code: 1, out: "", err: expect.stringContaining(message as string) });
  });
  it.each([["localhost:8000", "http://localhost:8000"], ["http://h:1/v1/", "http://h:1"], ["https://h/a/metrics", "https://h/a"], ["10.0.0.1:8000", "http://10.0.0.1:8000"]])("reads %s as %s", (input, url) => expect(serverUrl(input)).toBe(url));
});
