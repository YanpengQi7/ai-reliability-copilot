# Changelog

## Unreleased

- Changed: `sre investigate` now asks the model to compare every changed signal before it blames a full pool, queue or CPU, and to list the most likely cause first. In a small test with simulated faults, a small model then more often ranked a cause hidden behind a full pool first, but also more often blamed a small unrelated change when the full pool was the real cause. A large model ranked causes about as well as before, and stopped answering `insufficient_evidence` for these faults, which it did in half of the runs before. The default model was not tested. [Results](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/notes/reports/live-fault-eval.md#measured-before-and-after).
- Fixed: a hit ratio or success rate that fell from near 100% was sorted last, or listed as steady, although misses or failures had grown many times. For a metric with the unit `%`, a fall of 5 points or more now also counts by what is missing to 100%.
- New: an optional `deploys` query in the telemetry config shows new versions and rollbacks of a service, from a version metric in Prometheus. `sre investigate` and `sre check` read it, and `sre mcp` offers it as `get_deploy_history`. Without the query, nothing changes. [How to set it up](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/self-hosting.md#deploy-history).

## 0.4.1

- Fixed: data that Prometheus, Thanos, Mimir or Loki marks with a warning looked complete, for example when a Thanos store does not answer. `sre check`, `sre investigate` and the MCP tools now say that data can be incomplete, also when nothing was found. `sre check` and `sre investigate` print the warning itself on standard error; it does not go to the model. A warning does not change the exit code. Info annotations such as `metric might not be a counter` are not shown.
- Fixed: our own limits were not always visible. The output now says how many log patterns are left out, and how many series of a metric are left out when it is only summarized.
- Fixed: on a busy service, a failed search for older errors in Loki was hidden. It is now shown, and `sre check` ends with exit code 2 as for any failed query.
- Fixed: a very long error text from Prometheus or Loki could keep the command busy for more than a minute, far past its time limit. Only the start of the text is read now.
- Fixed: a very long log line of dotted or dashed text, such as a stack trace on one line, slowed `sre check`, `sre investigate` and the MCP tools down for seconds. What is redacted has not changed.
- `sre --help` and the README start from the problem that you have, and `sre vllm` comes first. `sre analyze --help` now shows only the options of `analyze`, and its exit codes.

## 0.4.0

- New: `LOKI_ORG_ID` and `PROMETHEUS_ORG_ID` name the tenant, for Loki and Mimir servers that need one. Before, such a server only answered `no org id`.
- Service names may contain `/`, as in the `job` label `namespace/service` that OpenTelemetry sets.
- Fixed: `sre check` ended with exit code 0 although a query in the telemetry config was wrong. Exit code 2 now covers every failed query, not only a source that cannot be read at all.
- `sre check` and `sre investigate` say why a read failed, for example the parse error that Prometheus returns, `no org id` from Loki, `ENOTFOUND`, or a refused redirect. This goes to standard error, not to the model.
- Fixed: `--at 5` read the year 2001. Only ISO 8601 times are accepted now, also by the MCP tools.
- Fixed: `sre vllm` said `NO PROBLEM FOUND` for a web interface such as Open WebUI, which answers every path with its own page. It now says `NOT VLLM`, with exit code 4.
- Fixed: `sre vllm` said `No requests are waiting` for a server that shows no vLLM metrics. It now says that it cannot see a queue.
- Fixed: `sre analyze` said `no input on stdin` when the command before it needed a moment, as in `kubectl logs ... | sre analyze`. It now waits for the end of the input.
- Fixed: `sre analyze` ignored options that it did not know and sent the text anyway. `sre analyze --help` sent it too, and a mistyped `--no-save` saved an incident. Now it prints the help or an error, and sends nothing.
- Fixed: `sre analyze` printed a stack trace for a wrong `SRE_COPILOT_URL`, or when no browser could be opened for `--open`.
- Fixed: `sre analyze` passed control characters from the server to your terminal. Colors are now used only in a terminal, and not when `NO_COLOR` is set.
- Fixed: commands printed a stack trace when the reader of their output stopped early, as in `sre investigate ... | head`.

## 0.3.1

- Fixed: `sre vllm` said `OVERLOAD` for a server that kept up with a few very long prompts. Each request waited for only a moment, but both reads of `/metrics` hit such a moment. Now requests must wait at every one of up to five reads. `--json` shows them as `waiting_at_each_read`.
- Fixed: `sre vllm` said `ENGINE STUCK` and advised a restart for a new server that was only slow with its first requests. An engine that has made fewer than 10 tokens since it started is now `NOT READY`, with the advice to wait first.

## 0.3.0

- New: `sre vllm` checks whether the engine of a vLLM server still works.
- New: `sre check` shows what Prometheus and Loki return for a service, without calling a model.
- `sre vllm --every-address` checks every address that a name stands for, for example every pod behind a headless Kubernetes Service.
- `vllm.mjs` runs from standard input, so it works in a container that only has Node.js. The [vLLM guide](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md) has tested commands for Docker and Kubernetes.
