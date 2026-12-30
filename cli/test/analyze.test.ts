import { spawn } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

const analysis = { summary: "Pool exhausted", severity: "SEV1", root_causes: [], investigation_checklist: [{ step: "Count connections", command: "psql", expected: "500" }], mitigation_plan: [] };
let close = () => {};
afterEach(() => close());

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  close = () => { server.close(); };
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function sre(args: string[], env: Record<string, string> = {}, inputAfterMs = 0) {
  return new Promise<{ code: number | null; out: string; err: string }>(done => {
    const clean = { ...process.env };
    delete clean.SRE_COPILOT_URL; delete clean.SRE_COPILOT_SECRET;
    const child = spawn(process.execPath, ["cli/bin/sre.mjs", "analyze", ...args], { env: { ...clean, ...env } });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("close", code => done({ code, out, err }));
    child.stdin.on("error", () => {}); // it may exit without reading
    setTimeout(() => child.stdin.end("checkout p99 latency is 8s since 14:02 UTC"), inputAfterMs);
  });
}

describe("sre analyze", () => {
  it("prints a streamed analysis without saving it", async () => {
    let path = "", sent = "";
    const url = await serve((req, res) => { path = req.url!; req.on("data", d => { sent += d; }); req.on("end", () => res.end(`${JSON.stringify(analysis)}\x1e{"tokens_in":1}`)); });
    const { code, out } = await sre(["--no-save"], { SRE_COPILOT_URL: url });
    expect(code).toBe(0);
    expect(path).toBe("/api/analyze");
    expect(JSON.parse(sent).raw_context).toContain("checkout p99");
    expect(out).toContain("Pool exhausted");
    expect(out).toContain("Count connections");
    expect(out).not.toContain("undefined");
  });
  it("prints valid JSON with --json", async () => {
    const url = await serve((_req, res) => res.end(`${JSON.stringify(analysis)}\x1e{}`));
    expect(JSON.parse((await sre(["--no-save", "--json"], { SRE_COPILOT_URL: url })).out)).toEqual(analysis);
  });
  it("fails on a truncated answer and shows server errors", async () => {
    let url = await serve((_req, res) => res.end('{"summary":"Poo'));
    expect(await sre(["--no-save"], { SRE_COPILOT_URL: url })).toMatchObject({ code: 2, out: "", err: expect.stringContaining("incomplete") });
    close();
    url = await serve((_req, res) => { res.statusCode = 429; res.end(JSON.stringify({ message: "Retry in 20s." })); });
    expect(await sre(["--no-save"], { SRE_COPILOT_URL: url })).toMatchObject({ code: 2, err: expect.stringContaining("429: Retry in 20s.") });
  });
  it("explains that the public demo cannot save incidents", async () => {
    expect(await sre(["--no-wait"])).toMatchObject({ code: 1, err: expect.stringContaining("SRE_COPILOT_URL") });
  });
  it("still saves through the webhook on your own server, and explains a missing secret", async () => {
    let path = "";
    const url = await serve((req, res) => { path = req.url!; res.statusCode = 503; res.end("{}"); });
    expect(await sre([], { SRE_COPILOT_URL: url })).toMatchObject({ code: 2, err: expect.stringContaining("SRE_COPILOT_SECRET") });
    expect(path).toBe("/api/webhook/alert");
  });
  it("waits for a command that prints its text late", async () => {
    const url = await serve((_req, res) => res.end(JSON.stringify(analysis)));
    expect(await sre(["--no-save"], { SRE_COPILOT_URL: url }, 700)).toMatchObject({ code: 0, out: expect.stringContaining("Pool exhausted") });
  });
  it.each([
    ["--help", ["--help"], 0, "--no-save"],
    ["a mistyped option", ["--no-sav"], 1, "Unknown option '--no-sav'"],
    ["a file name", ["alert.json"], 1, "sre analyze < alert.json"],
  ])("sends nothing for %s", async (_case, args, code, message) => {
    let requests = 0;
    const url = await serve((_req, res) => { requests++; res.end("{}"); });
    const result = await sre(args, { SRE_COPILOT_URL: url });
    expect(result.code).toBe(code);
    expect(result.out + result.err).toContain(message);
    expect(requests).toBe(0);
  });
  it.each(["localhost:3000", "copilot.example.com"])("explains the wrong server address %s", async url => {
    expect(await sre([], { SRE_COPILOT_URL: url })).toMatchObject({ code: 1, out: "", err: expect.stringMatching(/^error: SRE_COPILOT_URL must be a URL.*\n$/) });
  });
  it("explains an answer that is not from a copilot server", async () => {
    const url = await serve((_req, res) => res.end("<html>Log in</html>"));
    expect(await sre([], { SRE_COPILOT_URL: url })).toMatchObject({ code: 2, out: "", err: expect.stringMatching(/^error: .*Check SRE_COPILOT_URL\.\n$/) });
  });
  it("prints no control characters when its output is not a terminal", async () => {
    const url = await serve((_req, res) => res.end(JSON.stringify({ ...analysis, summary: "Pool \u001b]0;title\u0007exhausted" })));
    const { out } = await sre(["--no-save"], { SRE_COPILOT_URL: url });
    expect(out).toContain("Pool ]0;titleexhausted");
    expect(out).not.toMatch(/[\u001b\u0007]/);
  });
  it("keeps the result when no browser can be opened", async () => {
    let base = "";
    base = await serve((req, res) => { res.end(JSON.stringify(req.method === "POST" ? { incident_id: "i1", source: "raw", url: `${base}/incidents/i1` } : { analysis })); });
    expect(await sre(["--open"], { SRE_COPILOT_URL: base, PATH: "/nonexistent" })).toMatchObject({ code: 0, out: expect.stringContaining("Pool exhausted"), err: expect.stringContaining("could not open a browser") });
  });
});
