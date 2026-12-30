# Changelog

## Unreleased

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
