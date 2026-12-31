// Claude Code as the model for evaluations, through the signed-in `claude` command.
// Every call is isolated: no tools, no settings, no project files, no provider key.

import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export class UsageLimitError extends Error {}

let emptyDir = "";
/** `meter.usd` grows by the list price that Claude Code reports. A subscription is not billed per call. */
export async function claude<T>(schema: z.ZodType<T>, system: string, prompt: string, modelId: string, meter?: { usd: number }): Promise<T> {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  void _dialect;
  const env = { ...process.env };
  // Use the signed-in Claude Code account, never a provider key from the shell.
  for (const key of ["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) delete env[key];
  emptyDir ||= mkdtempSync(join(tmpdir(), "work-"));
  const child = spawn("claude", ["-p", "--model", modelId, "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
    "--no-session-persistence", "--output-format", "json", "--system-prompt", system, "--json-schema", JSON.stringify(json)],
  { cwd: emptyDir, env, stdio: ["pipe", "pipe", "pipe"], timeout: 240_000 });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { err += d; });
  child.stdin.end(prompt);
  const code = await new Promise<number | null>((done, fail) => { child.on("close", done); child.on("error", fail); });
  if (/"api_error_status":429/.test(out)) throw new UsageLimitError("Claude usage limit reached");
  if (code !== 0) throw new Error(`claude exited with ${code}: ${(err || out).slice(0, 300)}`);
  const reply = JSON.parse(out) as { is_error?: boolean; structured_output?: unknown; total_cost_usd?: number };
  if (meter) meter.usd += reply.total_cost_usd ?? 0;
  if (reply.is_error || reply.structured_output === undefined) throw new Error("claude returned no structured answer");
  return schema.parse(reply.structured_output);
}
