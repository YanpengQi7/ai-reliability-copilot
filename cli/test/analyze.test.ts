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
function sre(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string }>(done => {
    const clean = { ...process.env };
    delete clean.SRE_COPILOT_URL; delete clean.SRE_COPILOT_SECRET;
    const child = spawn(process.execPath, ["cli/bin/sre.mjs", "analyze", ...args], { env: { ...clean, ...env } });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("close", code => done({ code, out, err }));
    child.stdin.end("checkout p99 latency is 8s since 14:02 UTC");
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
});
