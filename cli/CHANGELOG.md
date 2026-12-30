# Changelog

## 0.3.1

- Fixed: `sre vllm` said `OVERLOAD` for a server that kept up with a few very long prompts. Each request waited for only a moment, but both reads of `/metrics` hit such a moment. Now requests must wait at every one of up to five reads. `--json` shows them as `waiting_at_each_read`.
- Fixed: `sre vllm` said `ENGINE STUCK` and advised a restart for a new server that was only slow with its first requests. An engine that has made fewer than 10 tokens since it started is now `NOT READY`, with the advice to wait first.

## 0.3.0

- New: `sre vllm` checks whether the engine of a vLLM server still works.
- New: `sre check` shows what Prometheus and Loki return for a service, without calling a model.
- `sre vllm --every-address` checks every address that a name stands for, for example every pod behind a headless Kubernetes Service.
- `vllm.mjs` runs from standard input, so it works in a container that only has Node.js. The [vLLM guide](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md) has tested commands for Docker and Kubernetes.
