#!/usr/bin/env node
// sre — terminal client for AI Reliability Copilot.
//
//   sre analyze       send incident text to a copilot server        (analyze.mjs)
//   sre investigate   run the investigator here on live telemetry   (dist/agent.mjs)
//   sre check         show what those sources return, without a model (dist/agent.mjs)
//   sre vllm          check vLLM servers directly, without a model  (vllm.mjs)
//   sre mcp           serve read-only telemetry to an MCP client    (dist/agent.mjs)

import { readFileSync } from "node:fs";

const [cmd, ...args] = process.argv.slice(2);

// `sre ... | head` closes the pipe early. Stop quietly then, with the exit code of SIGPIPE.
process.stdout.on("error", (error) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(141);
});

if (cmd === "analyze" && (args.includes("--help") || args.includes("-h"))) {
  printHelp();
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
  console.log(`sre — terminal client for AI Reliability Copilot

Commands:
  sre investigate   diagnose a service from your Prometheus and Loki, with your
                    own model key; no server needed
  sre check         show what Prometheus and Loki return for a service, to test
                    your settings; no model key needed
  sre vllm          check whether a vLLM server's engine still works;
                    needs only its address
  sre mcp           read-only metrics and logs for an MCP client such as
                    Claude Code; no model key needed
  sre analyze       send incident text to a copilot server

\`sre <command> --help\` lists the options of investigate, check, vllm and mcp.
\`sre --version\` prints the version.

sre analyze:
  pbpaste | sre analyze              paste from clipboard (macOS)
  sre analyze < alert.json           pipe a file
  echo "redis OOM" | sre analyze     free-form note

  --open       open the web view in your browser after submit
  --json       print the raw analysis JSON instead of formatted text
  --no-wait    POST and exit — print URL only, skip polling
  --no-save    print the analysis without saving an incident
               (always on for the public demo, so --open and --no-wait
               need SRE_COPILOT_URL)

  SRE_COPILOT_URL      base URL  (default: https://ai-reliability-copilot.vercel.app)
  SRE_COPILOT_SECRET   webhook secret if the server enforces one
`);
}
