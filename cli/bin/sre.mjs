#!/usr/bin/env node
// sre — terminal client for AI Reliability Copilot.
//
//   sre analyze       send incident text to a copilot server        (analyze.mjs)
//   sre investigate   run the investigator here on live telemetry   (dist/agent.mjs)
//   sre check         show what those sources return, without a model (dist/agent.mjs)
//   sre vllm          check vLLM servers directly, without a model  (vllm.mjs)
//   sre mcp           serve read-only telemetry to an MCP client    (dist/agent.mjs)

import { readFileSync } from "node:fs";

const ANALYZE_HELP = `sre analyze: send incident text to a copilot server and print the analysis

Usage:
  pbpaste | sre analyze              paste from clipboard (macOS)
  sre analyze < alert.json           pipe a file
  echo "redis OOM" | sre analyze     free-form note

Options:
  --open       open the web view in your browser after submit
  --json       print the raw analysis JSON instead of formatted text
  --no-wait    POST and exit: print the URL only, skip polling
  --no-save    print the analysis without saving an incident
               (always on for the public demo, so --open and --no-wait
               need SRE_COPILOT_URL)

Environment:
  SRE_COPILOT_URL      base URL  (default: https://ai-reliability-copilot.vercel.app)
  SRE_COPILOT_SECRET   webhook secret if the server enforces one

Exit codes:
  0  ok
  1  wrong arguments or no input
  2  the server could not be reached, or it returned an error
  3  the incident is saved, but had no analysis within 90 seconds; look at its
     URL later`;

const [cmd, ...args] = process.argv.slice(2);

// `sre ... | head` closes the pipe early. Stop quietly then, with the exit code of SIGPIPE.
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(141);
});

if (cmd === "analyze" && (args.includes("--help") || args.includes("-h"))) {
  console.log(ANALYZE_HELP);
} else if (cmd === "analyze") {
  await import("./analyze.mjs");
} else if (cmd === "vllm") {
  process.exitCode = await (await import("./vllm.mjs")).run(args);
} else if (cmd === "investigate" || cmd === "check" || cmd === "mcp") {
  const agent = await import("../dist/agent.mjs").catch((error) => {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    console.error("error: this clone has no built agent yet. In the repository root, run `npm ci && npm run build:cli`.");
    process.exit(1);
  });
  process.exitCode = await agent.run(cmd, args);
} else if (cmd === "--version" || cmd === "-v") {
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
} else {
  const asked = cmd === "--help" || cmd === "-h" || cmd === "help";
  if (cmd && !asked) console.error(`unknown command: ${cmd}`);
  printHelp();
  process.exitCode = asked ? 0 : 1;
}

function printHelp() {
  console.log(`sre: check a stuck vLLM server, or find out why a service fails

Is a vLLM server stuck?
  sre vllm http://localhost:8000
      Asks the server itself. Needs only its address: no key, no settings.

Why does my service fail?
  sre investigate --service checkout
      A model reads your Prometheus and Loki and cites its evidence.
      Needs a telemetry config and a model key.
  sre check --service checkout
      Shows what Prometheus and Loki return, to test that config. No key.
  sre mcp
      Lets Claude Code or another MCP client read the same metrics and logs.
      Needs the telemetry config. No key.

What does this alert mean?
  sre analyze < alert.json
      Sends the text to a public demo server, or to your own, and prints an
      analysis. No key, no settings. Do not send confidential data to the demo.

\`sre <command> --help\` lists the options of a command.
\`sre --version\` prints the version.

The npm package is sre-copilot-cli. How to write a telemetry config:
https://github.com/YanpengQi7/ai-reliability-copilot/tree/main/cli#readme`);
}
