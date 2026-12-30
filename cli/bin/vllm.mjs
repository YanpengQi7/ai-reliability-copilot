#!/usr/bin/env node
// sre vllm — ask one or more vLLM servers whether their engine still works.
//
// It sends a few GET requests and applies fixed rules. No model, Prometheus,
// config file or npm package is needed, so this file also runs on its own:
//
//   node vllm.mjs http://localhost:8000
//   node --input-type=module - http://localhost:8000 < vllm.mjs

import { lookup } from "node:dns/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HELP = `sre vllm: check whether a vLLM server's engine still works

Usage:
  sre vllm http://localhost:8000
  sre vllm http://10.0.0.1:8000 http://10.0.0.2:8000    several replicas
  node vllm.mjs http://localhost:8000                   this file on its own

It reads /health, /health_generate and, twice, /metrics. If requests wait at both
reads, it reads /metrics up to 3 more times. It changes nothing.
Point it at each server, not at a gateway in front of several.

Options:
  --timeout <s>    how long the engine may take to answer (default: 20, as in vLLM).
                   The first step of a new server can take many seconds
  --interval <s>   shortest time between the two /metrics reads (default: 5)
  --one-token      also request one token. For vLLM before 0.35.0, which has no
                   /health_generate. A stuck engine keeps this request
  --every-address  check every address that the name stands for, for example
                   every pod behind a headless Kubernetes Service
  --json           print the result as JSON

Environment:
  VLLM_API_KEY     used only by --one-token, if the server needs a key

Exit codes:
  0  no problem found
  1  wrong arguments
  2  a problem was found
  4  it could not tell
`;

const NONE = 0; // status of a request that got no HTTP answer

async function ask(base, path, limitMs, init = {}) {
  const started = performance.now();
  const done = (result) => ({ path: path.split("?")[0], ...result, seconds: Math.round(performance.now() - started) / 1000 });
  try {
    // A redirect would answer for another server.
    const response = await fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(limitMs), ...init });
    return done({ status: response.status, body: await response.text() });
  } catch (error) {
    const code = error?.cause?.code ?? error?.cause?.errors?.[0]?.code ?? error?.cause?.message;
    return done({ status: NONE, body: "", error: error?.name === "TimeoutError" ? "no answer" : code === "ECONNREFUSED" ? "connection refused" : `cannot connect${code ? ` (${code})` : ""}` });
  }
}

/** Totals over all engines and models of one server; undefined when the metric is absent. */
export function readMetrics(text) {
  const lines = [...text.matchAll(/^(vllm:\w+)(\{.*\})?\s+(\S+)/gm)];
  const samples = lines.map(([, name, , value]) => [name, Number(value)]);
  const byEngine = {};
  for (const [, name, labels, value] of lines) {
    const engine = name === "vllm:generation_tokens_total" || name === "vllm:prompt_tokens_total" ? /\bengine="([^"]*)"/.exec(labels ?? "")?.[1] : undefined;
    if (engine !== undefined) byEngine[engine] = (byEngine[engine] ?? 0) + Number(value);
  }
  const values = (...names) => samples.filter(([name, value]) => names.includes(name) && Number.isFinite(value)).map(([, value]) => value);
  const sum = (...names) => { const found = values(...names); return found.length ? found.reduce((a, b) => a + b, 0) : undefined; };
  if (!samples.length) return undefined;
  const kv = values("vllm:kv_cache_usage_perc", "vllm:gpu_cache_usage_perc");
  return {
    running: sum("vllm:num_requests_running"),
    waiting: sum("vllm:num_requests_waiting"),
    tokens: sum("vllm:generation_tokens_total"),
    prompt_tokens: sum("vllm:prompt_tokens_total"),
    preemptions: sum("vllm:num_preemptions_total"),
    kv_cache: kv.length ? Math.max(...kv) : undefined,
    tokens_by_engine: byEngine,
  };
}

const STUCK_STEPS = [
  "Stop sending it requests. The ones it already holds may never finish.",
  "Before you restart it, save what it is doing: `py-spy dump --pid <pid of the EngineCore process>`, `nvidia-smi`, and the end of the server log.",
  "Restart it, then use /health_generate (vLLM 0.35.0 or later) as its readiness check. /health can miss this.",
];

const longStep = (timeout) => `One very long step can look the same. If you are not sure, run this again with --timeout ${Math.min(300, timeout * 3)}.`;

/**
 * The first few requests of a new engine can each take much longer than later ones: on a slow machine 59 seconds for the
 * first token and more than 20 for the second. So do not call it stuck, or advise a restart, before it has made this many.
 */
const WARM_TOKENS = 10;
const notYet = (timeout) => [
  `If it started a short time ago, wait and run this again with --timeout ${Math.max(120, Math.min(300, timeout * 3))}. A restart would begin the slow first steps again.`,
  "If it still does not answer then, treat it as stuck: save `py-spy dump --pid <pid of the EngineCore process>` and the end of the server log, then restart it.",
];

/** Web interfaces such as Open WebUI answer every path with status 200 and their own page. vLLM never answers with a page. */
const isPage = (answer) => answer?.status === 200 && /^\s*</.test(answer.body);

/**
 * The first rule that matches decides. `health`, `generate` and `oneToken` are
 * answers from ask(), `before` and `after` are readMetrics() results, and
 * `waits` is the number of waiting requests at every read.
 */
export function judge({ health, generate, oneToken, before, after, waits = [before?.waiting, after?.waiting], timeout = 20 }) {
  const reason = generate.status === 503 ? parseReason(generate.body) : {};
  const change = (name) => (before?.[name] === undefined || after?.[name] === undefined ? undefined : after[name] - before[name]);
  const made = change("tokens"), read = change("prompt_tokens");
  // With several engines, a healthy one must not hide the one that is stuck.
  const silent = Array.isArray(reason.engine_ranks) ? reason.engine_ranks.map(String).filter(rank => rank in (after?.tokens_by_engine ?? {})) : [];
  const progress = silent.length ? silent.some(rank => after.tokens_by_engine[rank] > (before?.tokens_by_engine[rank] ?? 0)) : (made ?? 0) > 0 || (read ?? 0) > 0;
  const result = (verdict, exit, summary, next = []) => ({ verdict, exit, summary, next });

  const answers = [health, generate, ...(oneToken ? [oneToken] : [])];
  if (answers.every(a => a.status === NONE) && !after) {
    if (answers.some(a => a.error === "no answer")) return result("server_not_answering", 2, `Nothing on this server answered within ${timeout} seconds. The whole server may be frozen, or the network may drop packets on the way.`, ["Check that the address is right and that you can reach it from here.", "Look at the process and its host: a stopped process, no free memory, or a GPU driver error in `dmesg`."]);
    if (answers.every(a => a.error === "connection refused")) return result("server_down", 2, "The connection was refused, so nothing listens on this address. The server is down, still starting, or the address is wrong.", ["Read the end of the server log. A crash usually leaves its reason there."]);
    return result("unreachable", 4, "Could not connect to this address.", ["Check the name and the port."]);
  }
  if (!after && !before && [health, generate].every(a => a.status === 404)) return result("not_vllm", 4, "This does not look like a vLLM server: it has no /health and no vLLM metrics.", ["Give the address of the vLLM server itself, without a path."]);
  if (!after && !before && [health, generate, oneToken].some(isPage)) return result("not_vllm", 4, "This does not look like a vLLM server: it answers with a web page and has no vLLM metrics.", ["Give the address of the vLLM server itself, not of a web interface or a gateway in front of it."]);
  if (reason.reason === "engine_dead" || (health.status === 503 && !reason.reason)) return result("engine_dead", 2, "The API server answers, but it reports that its engine has died.", ["Read the server log above the first EngineDeadError. The cause is usually there.", "Restart the server."]);
  if (reason.reason === "sleeping") return result("sleeping", 2, "The engine is asleep or paused, so it serves nothing. That is normal if somebody did it on purpose, for example for a weight update.", ["If nobody did, wake it up or restart it."]);
  if (reason.reason === "probe_failed") return result("engine_failing", 2, `The engine answers, but its test run on the GPU failed${reason.message ? `: ${reason.message}` : "."}`, ["Read the server log and `dmesg` for GPU errors.", "Stop sending it requests until the test passes."]);

  const isNew = after?.tokens < WARM_TOKENS && !progress;
  const soFar = `it has made ${after?.tokens ? `only ${after.tokens}` : "no"} token${after?.tokens > 1 ? "s" : ""} since it started. It may still be warming up, or it is stuck.`;
  const noGenerate = generate.status === NONE || reason.reason === "probe_timeout";
  if (noGenerate && progress) return result("engine_slow", 2, `The engine did not answer within ${timeout} seconds, but it was still working through tokens. A single step may take longer than that, or it stopped during this check.`, ["Run this again, with a longer --timeout. If the tokens stop too, the engine is stuck."]);
  if (noGenerate && isNew) return result("not_ready", 2, `The engine did not answer within ${timeout} seconds, and ${soFar}${health.status === 200 ? " /health already says 200, so it may get requests that it cannot answer yet." : ""}${ranks(reason)}`, notYet(timeout));
  if (noGenerate) return result("engine_stuck", 2, `The API server answers, but its engine did not within ${timeout} seconds${made === 0 ? ", and it made no tokens" : ""}.${health.status === 200 ? " /health still says 200, so anything that relies on it keeps sending requests here." : ""}${ranks(reason)}`, [...STUCK_STEPS, longStep(timeout)]);
  if (generate.status === 503) return result("not_ready", 2, `The server says it is not ready${reason.reason ? `: ${reason.reason}` : ""}.`, ["If the number of engines is being changed right now, wait for that to finish and run this again."]);

  const engineAnswered = generate.status === 200 || oneToken?.status === 200;
  const queued = waits.every(n => n > 0);
  const frozenCounts = made === 0 && !progress;
  if (oneToken && oneToken.status === NONE && !engineAnswered && isNew) return result("not_ready", 2, `A request for one token got no answer from the engine within ${timeout} seconds, and ${soFar}`, notYet(timeout));
  if (oneToken && oneToken.status === NONE && !progress && !engineAnswered) return result("engine_stuck", 2, `A request for one token got no answer within ${timeout} seconds, and the engine made no tokens in that time.`, [...STUCK_STEPS, longStep(timeout)]);
  if (frozenCounts && after.running > 0 && !engineAnswered && !oneToken) return result("maybe_stuck", 2, `${after.running} requests are running${queued ? ` and ${after.waiting} are waiting` : ""}, but no tokens were made during this check. The engine is probably stuck, or it is reading a very long prompt.`, ["Run this again with --one-token to be sure.", ...STUCK_STEPS.slice(0, 2)]);
  if (queued && frozenCounts) return result("queue_not_moving", 2, `${after.waiting} requests wait and ${after.running} run, but no tokens were made during this check.${engineAnswered ? " The engine still answers, so a health check does not show this." : ""}`, ["Run this again. Reading a very long prompt can look like this for a while.", "If it stays like this, look in the server log for a request that can never fit in the KV cache.", ...STUCK_STEPS.slice(1, 2)]);
  if (queued) {
    const cacheFull = (after.kv_cache ?? 0) >= 0.9 || (change("preemptions") ?? 0) > 0;
    return result("overload", 2, `The engine works, but ${after.waiting} requests wait for a place.${cacheFull ? " Its KV cache is nearly full, so the length of the requests is part of the problem." : ""}`, [cacheFull ? "Send it fewer or shorter requests, add a replica, or give the KV cache more memory." : "Send it fewer requests or add a replica. If the KV cache has room and as many requests run as --max-num-seqs allows, a higher value lets more run at once.", "A short queue that goes away by itself is normal. Run this again to see if it grows."]);
  }
  const queue = after?.waiting > 0 ? `${after.waiting} requests wait now, but not at every read of this check. Run it again to see if they stay.` : after?.waiting === 0 ? "No requests are waiting." : "It shows no number of waiting requests, so this check cannot see a queue.";
  if (oneToken?.status === NONE) return result("engine_slow", 2, `The engine ${generate.status === 200 ? "passes its health check" : "makes tokens"}, but a request for one token got no answer within ${timeout} seconds.`, ["Run this again, with a longer --timeout. The first request after a start can be slow. If it never gets a token, the engine is not serving."]);
  if (engineAnswered) return result("no_problem_found", 0, `The engine answers. ${queue}`, ["If users still wait, look in front of this server: the gateway, the network, or another replica.", "This check does not judge the speed or the quality of answers."]);
  if (oneToken && oneToken.status !== NONE) return result("unknown", 4, `The request for one token was refused with status ${oneToken.status}, so this does not show whether the engine works.`, [oneToken.status === 401 ? "Set VLLM_API_KEY to the key of this server." : `The server said: ${oneToken.body.slice(0, 200)}`]);
  if (made > 0) return result("no_problem_found", 0, `The engine made tokens during this check. ${queue}`, ["If users still wait, look in front of this server: the gateway, the network, or another replica."]);
  return result("unknown", 4, `This server has no usable /health_generate (status ${generate.status}), which vLLM has from 0.35.0 on. ${after ? "No request is running, and then" : "It shows no vLLM metrics either, so"} an idle engine and a stuck one look the same from outside.`, ["Run this again with --one-token. It asks the engine for one real token."]);
}

function parseReason(body) {
  try { const parsed = JSON.parse(body); return typeof parsed?.reason === "string" ? parsed : {}; } catch { return {}; }
}
const ranks = ({ engine_ranks: list }) => (Array.isArray(list) && list.length ? ` Engine ranks without an answer: ${list.join(", ")}.` : "");

async function requestOneToken(base, limitMs) {
  const headers = { "content-type": "application/json", ...(process.env.VLLM_API_KEY ? { authorization: `Bearer ${process.env.VLLM_API_KEY}` } : {}) };
  const models = await ask(base, "/v1/models", limitMs, { headers });
  let model;
  try { model = JSON.parse(models.body).data[0].id; } catch { return { ...models, body: models.body || "no model listed" }; }
  return ask(base, "/v1/completions", limitMs, { method: "POST", headers, body: JSON.stringify({ model, prompt: "Hi", max_tokens: 1 }) });
}

export async function check(base, { timeout = 20, interval = 5, oneToken = false } = {}) {
  const limitMs = timeout * 1000, started = performance.now();
  const first = await ask(base, "/metrics", limitMs);
  const [health, generate, token] = await Promise.all([
    ask(base, "/health", limitMs),
    // The server gets `timeout` to report which engine is stuck, so wait a little longer for that report.
    ask(base, `/health_generate?timeout_s=${timeout}`, limitMs + 2000),
    oneToken ? requestOneToken(base, limitMs) : undefined,
  ]);
  const before = readMetrics(first.body);
  let after, seconds;
  const waits = [before?.waiting];
  if (before) {
    const readAgain = async () => {
      const at = Math.round((performance.now() - started) / 100) / 10;
      const metrics = readMetrics((await ask(base, "/metrics", limitMs)).body);
      if (metrics || !after) { after = metrics; seconds = at; waits.push(metrics?.waiting); }
      return metrics;
    };
    await new Promise(done => setTimeout(done, Math.max(0, interval * 1000 - (performance.now() - started))));
    await readAgain();
    // While vLLM reads a long prompt, the next request waits for a moment, although nothing is wrong. Two reads can
    // hit two such moments, so a queue counts only if it is there at every one of up to five reads.
    for (let i = 0; i < 3 && waits.every(n => n > 0); i++) {
      await new Promise(done => setTimeout(done, interval * 200));
      if (!(await readAgain())) break;
    }
  }
  const { exit, ...verdict } = judge({ health, generate, oneToken: token, before, after, waits, timeout });
  const show = (a) => a && { status: a.status || null, seconds: a.seconds, ...(a.error ? { error: a.error } : {}), ...(a.status === 503 && parseReason(a.body).reason ? { reason: parseReason(a.body).reason } : {}) };
  return { url: base, exit, ...verdict, checks: { health: show(health), health_generate: show(generate), ...(token ? { one_token: show(token) } : {}) }, metrics: { ...(first.status === 200 ? {} : { problem: first.error ?? `status ${first.status}` }), seconds_between: seconds ?? null, before: before ?? null, after: after ?? null, waiting_at_each_read: before ? waits.map(n => n ?? null) : null } };
}

/** Accepts what people have at hand: host:port, or a URL that ends in /v1, /health or /metrics. */
export function serverUrl(input) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(input) ? input : `http://${input}`); } catch { throw new Error(`"${input}" is not a URL.`); }
  if (url.username || url.password) throw new Error("Leave user names and passwords out of the URL.");
  return url.origin + url.pathname.replace(/\/(v1|metrics|health|health_generate)?\/*$/, "");
}

/** One URL for each address of the name, or the URL itself when there is nothing to look up. */
export async function everyAddress(server, find = lookup) {
  const url = new URL(server);
  if (url.protocol === "https:") throw new Error("--every-address works only with http, because a certificate is made for the name.");
  const found = await find(url.hostname.replace(/^\[|\]$/g, ""), { all: true }).catch(() => []);
  if (!found.length) return [server]; // check() then reports it as unreachable
  return [...new Set(found.map(({ address, family }) => {
    url.hostname = family === 6 ? `[${address}]` : address;
    return serverUrl(url.href);
  }))].sort();
}

/** What the server sent must not be able to control the terminal. */
const printable = (text) => text.replace(/[^\P{Cc}\n]/gu, "");

export function format({ url, verdict, summary, next, checks, metrics }) {
  const line = (name, a) => `  ${name.padEnd(17)}${a.status ?? a.error}${a.reason ? ` ${a.reason}` : ""} after ${a.seconds}s`;
  const { before, after, seconds_between: seconds } = metrics;
  const lines = [`${verdict.replaceAll("_", " ").toUpperCase()}  ${url}`, "", summary, "", "Seen", line("/health", checks.health), line("/health_generate", checks.health_generate)];
  if (checks.one_token) lines.push(line("one token", checks.one_token));
  if (after) {
    const known = (value, text) => (value === undefined ? [] : [text(value)]);
    const made = before.tokens === undefined || after.tokens === undefined ? undefined : after.tokens - before.tokens;
    lines.push(`  ${"/metrics".padEnd(17)}${[
      ...known(after.running, n => `${n} running`), ...known(after.waiting, n => `${n} waiting`),
      ...known(made, n => (n < 0 ? "token counter was reset" : `${n} tokens made in ${seconds}s`)),
      ...known(after.kv_cache, n => `KV cache ${Math.round(n * 100)}% full`),
    ].join(", ")}`);
  } else lines.push(`  ${"/metrics".padEnd(17)}${before ? "no answer the second time" : metrics.problem ?? "no vLLM metrics"}`);
  if (next.length) lines.push("", "Next", ...next.map(step => `  - ${step}`));
  return printable(`${lines.join("\n")}\n`);
}

/** Returns the exit code. */
export async function run(args) {
  let values, servers, seconds;
  try {
    let positionals;
    ({ values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { timeout: { type: "string", default: "20" }, interval: { type: "string", default: "5" }, "one-token": { type: "boolean" }, "every-address": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } }));
    if (values.help) { process.stdout.write(HELP); return 0; }
    if (!positionals.length) throw new Error("Give the address of a vLLM server, for example http://localhost:8000.");
    servers = [...new Set(positionals.map(serverUrl))];
    seconds = (name) => {
      const value = Number(values[name]);
      if (!(value > 0 && value <= 300)) throw new Error(`--${name} must be a number of seconds from above 0 to 300.`);
      return value;
    };
    seconds = { timeout: seconds("timeout"), interval: seconds("interval") };
    if (values["every-address"]) servers = [...new Set((await Promise.all(servers.map(server => everyAddress(server)))).flat())];
  } catch (error) {
    console.error(`error: ${error.message}\n       Run \`sre vllm --help\` for usage.`);
    return 1;
  }
  const results = await Promise.all(servers.map(server => check(server, { ...seconds, oneToken: values["one-token"] })));
  if (values.json) console.log(JSON.stringify(results.map(({ exit, ...result }) => ({ problem: exit === 2 ? true : exit === 0 ? false : null, ...result })), null, 2));
  else process.stdout.write(results.map(format).join("\n"));
  const exits = results.map(result => result.exit);
  return exits.includes(2) ? 2 : exits.includes(4) ? 4 : 0;
}

// "-" is what Node.js calls a script that comes from standard input.
if (process.argv[1] === "-" || (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) process.exitCode = await run(process.argv.slice(2));
