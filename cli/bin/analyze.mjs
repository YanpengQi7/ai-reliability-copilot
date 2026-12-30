// sre analyze — pipe incident text to AI Reliability Copilot, read the analysis in your terminal.
// Loaded by sre.mjs.
//
// Usage:
//   pbpaste | sre analyze              # macOS — paste from clipboard
//   sre analyze < alert.json           # pipe a file
//   echo "redis OOM" | sre analyze     # quick free-form note
//   sre analyze --open                 # also open the web view in browser
//   sre analyze --json                 # print the raw analysis JSON instead of formatted text
//   sre analyze --no-wait              # POST and exit — print URL only, don't poll
//   sre analyze --no-save              # stream the analysis back without saving an incident
//
// Env:
//   SRE_COPILOT_URL     base URL (default: https://ai-reliability-copilot.vercel.app)
//   SRE_COPILOT_SECRET  webhook secret if the server has WEBHOOK_SECRET set

import { spawn } from "node:child_process";
import { text as readAll } from "node:stream/consumers";
import { parseArgs } from "node:util";

const DEFAULT_URL = "https://ai-reliability-copilot.vercel.app";
const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 90_000;

// Everything here is checked before the text leaves this computer. A mistyped
// --no-save must not save an incident.
let flags;
try {
  flags = parseArgs({ args: process.argv.slice(3), strict: true, allowPositionals: false, options: { open: { type: "boolean" }, json: { type: "boolean" }, "no-wait": { type: "boolean" }, "no-save": { type: "boolean" } } }).values;
} catch (e) {
  console.error(`error: ${e.message}\n       To send a file, use \`sre analyze < alert.json\`. Run \`sre analyze --help\` for usage.`);
  process.exit(1);
}
const openBrowser = flags.open;
const jsonOut = flags.json;
const noWait = flags["no-wait"];

const ownServer = process.env.SRE_COPILOT_URL?.trim();
const base = (ownServer || DEFAULT_URL).replace(/\/$/, "");
if (!/^https?:\/\//i.test(base) || !URL.canParse(base)) {
  console.error("error: SRE_COPILOT_URL must be a URL that starts with http:// or https://.");
  process.exit(1);
}
if (new URL(base).username || new URL(base).password) {
  console.error("error: leave user names and passwords out of SRE_COPILOT_URL. Set SRE_COPILOT_SECRET if the server needs a secret.");
  process.exit(1);
}
const secret = process.env.SRE_COPILOT_SECRET;
// Saving goes through the webhook, which the public demo keeps closed. Without
// a server or secret of your own, use the public analysis endpoint instead.
const noSave = flags["no-save"] || (!ownServer && !secret);

if (noSave && (openBrowser || noWait)) {
  console.error("error: --open and --no-wait need a saved incident. Set SRE_COPILOT_URL to your own server (and SRE_COPILOT_SECRET if it requires one).");
  process.exit(1);
}

const body = await readStdin();
if (!body || body.trim().length < 5) {
  console.error("error: no input on stdin. Pipe alert JSON or notes into `sre analyze`.");
  console.error("       example: pbpaste | sre analyze");
  process.exit(1);
}

if (noSave) {
  const analysis = await analyzeWithoutSaving(body);
  if (jsonOut) console.log(JSON.stringify(analysis, null, 2));
  else printAnalysis(analysis);
  process.exit(0);
}

const webhookUrl = new URL("/api/webhook/alert", base);

const submit = await fetch(webhookUrl, {
  method: "POST",
  headers: {
    "content-type": "text/plain",
    "x-copilot-force": "true", // a person asked, so analyze recoveries and repeats too
    ...(secret ? { authorization: `Bearer ${secret}` } : {}),
  },
  body,
  signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
}).catch((e) => {
  console.error(`error: ${e?.name === "TimeoutError" ? `no answer from ${base} within ${POLL_TIMEOUT_MS / 1000}s` : `cannot reach ${base}: ${e?.cause?.code ?? e?.message ?? e}`}`);
  process.exit(2);
});

if (!submit.ok) {
  const text = await submit.text().catch(() => "");
  console.error(`error: webhook returned ${submit.status}: ${printable(text.slice(0, 500))}`);
  if (submit.status === 401 || submit.status === 503) console.error("       Set SRE_COPILOT_SECRET to the server's WEBHOOK_SECRET, or use --no-save.");
  process.exit(2);
}

const submitted = await submit.json().catch(() => null);
const incidentId = submitted?.incident_id;
if (!incidentId) {
  console.error(`error: the answer of ${base} is not from a copilot server. Check SRE_COPILOT_URL.`);
  process.exit(2);
}
const incidentUrl = printable(submitted.url ?? `${base}/incidents/${incidentId}`);

console.error(`✓ submitted [${printable(String(submitted.source))}] → ${incidentUrl}`);

if (openBrowser) openUrl(incidentUrl);

if (noWait) {
  console.log(incidentUrl);
  process.exit(0);
}

// Poll for analysis
const startedAt = Date.now();
let analysis = null;
process.stderr.write("  analyzing");
while (Date.now() - startedAt < POLL_TIMEOUT_MS) {
  await sleep(POLL_INTERVAL_MS);
  process.stderr.write(".");
  const r = await fetch(new URL(`/api/incidents/${incidentId}`, base), {
    headers: secret ? { authorization: `Bearer ${secret}` } : {},
  }).catch(() => null);
  if (!r || !r.ok) continue;
  const j = await r.json().catch(() => null);
  if (j?.analysis?.summary) {
    analysis = j.analysis;
    break;
  }
}
process.stderr.write("\n");

if (!analysis) {
  console.error(`! timed out waiting for analysis. Check ${incidentUrl} in a moment.`);
  process.exit(3);
}

if (jsonOut) {
  console.log(JSON.stringify(analysis, null, 2));
  process.exit(0);
}

printAnalysis(analysis, incidentUrl);

// ─────────────────────────── helpers ───────────────────────────

async function analyzeWithoutSaving(text) {
  console.error(`  analyzing with ${base} (not saved)…`);
  const fail = (message) => { console.error(`error: ${message}`); process.exit(2); };
  let raw;
  try {
    const r = await fetch(new URL("/api/analyze", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ raw_context: text }),
      signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
    });
    raw = await r.text();
    if (!r.ok) {
      let message = raw.slice(0, 500);
      try { message = JSON.parse(raw).message ?? message; } catch { /* not JSON */ }
      fail(`server returned ${r.status}: ${printable(String(message))}`);
    }
  } catch (e) {
    fail(e?.name === "TimeoutError" ? `no complete answer within ${POLL_TIMEOUT_MS / 1000}s` : `request to ${base} failed: ${e?.cause?.code ?? e?.message ?? e}`);
  }
  // Token usage follows the JSON after an ASCII record separator (src/lib/streamUsage.ts).
  try { return JSON.parse(raw.split("\x1e")[0]); }
  catch { return fail("the server's answer was incomplete. Try again."); }
}

/** Waits for the end of the input: a command such as `kubectl logs` can take a while to print. */
async function readStdin() {
  return process.stdin.isTTY ? "" : readAll(process.stdin);
}

/** Text from the server or its model must not be able to control the terminal. */
function printable(text) {
  return text.replace(/\t/g, " ").replace(/[^\P{Cc}\n]/gu, "");
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function openUrl(u) {
  const cmd =
    process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "start"
    : "xdg-open";
  const child = spawn(cmd, [u], { detached: true, stdio: "ignore" });
  child.on("error", () => console.error("note: could not open a browser."));
  child.unref();
}

function printAnalysis(answer, url) {
  const a = JSON.parse(JSON.stringify(answer), (_key, value) => (typeof value === "string" ? printable(value) : value));
  const color = (code) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m` : "");
  const sev = a.severity ?? "?";
  const sevColor = color(sev === "SEV1" ? 31 : sev === "SEV2" ? 33 : 36);
  const dim = color(2);
  const bold = color(1);
  const reset = color(0);

  console.log(`${sevColor}${bold}[${sev}]${reset} ${a.summary ?? ""}`);
  if (a.severity_reasoning) console.log(`${dim}${a.severity_reasoning}${reset}`);
  console.log();

  const rcs = asArray(a.root_causes);
  if (rcs.length) {
    console.log(`${bold}Root causes (ranked)${reset}`);
    rcs.forEach((rc, i) => {
      console.log(`  ${i + 1}. ${rc.hypothesis ?? rc.title ?? "?"}  ${dim}(likelihood: ${rc.likelihood ?? "?"})${reset}`);
      if (rc.evidence) console.log(`     ${dim}evidence:${reset} ${truncate(rc.evidence, 200)}`);
    });
    console.log();
  }

  const checklist = asArray(a.investigation_checklist);
  if (checklist.length) {
    console.log(`${bold}Investigation checklist${reset}`);
    checklist.slice(0, 6).forEach((step, i) => {
      const cmd = step.command ?? step.cmd ?? "";
      const why = step.step ?? step.why ?? step.purpose ?? "";
      console.log(`  ${i + 1}. ${why || step.title || "step"}`);
      if (cmd) console.log(`     ${dim}$ ${cmd}${reset}`);
    });
    if (checklist.length > 6) console.log(`  ${dim}… +${checklist.length - 6} more${reset}`);
    console.log();
  }

  const plan = asArray(a.mitigation_plan);
  if (plan.length) {
    console.log(`${bold}Mitigation plan${reset}`);
    plan.slice(0, 5).forEach((step, i) => {
      console.log(`  ${i + 1}. ${step.action ?? step.title ?? "?"}  ${dim}[risk: ${step.risk ?? "?"}]${reset}`);
      if (step.rollback) console.log(`     ${dim}rollback:${reset} ${truncate(step.rollback, 160)}`);
    });
    console.log();
  }

  if (url) console.log(`${dim}full analysis → ${url}${reset}`);
}

function asArray(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p : [];
    } catch { return []; }
  }
  return [];
}

function truncate(s, n) {
  s = String(s);
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
