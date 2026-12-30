# Changelog

## Next

- `sre vllm --every-address` checks every address that a name stands for, for example every pod behind a headless Kubernetes Service.
- `vllm.mjs` runs from standard input, so it works in a container that only has Node.js. The [vLLM guide](https://github.com/YanpengQi7/ai-reliability-copilot/blob/main/docs/vllm.md) has tested commands for Docker and Kubernetes.

## 0.3.0

- New: `sre vllm` checks whether the engine of a vLLM server still works.
- New: `sre check` shows what Prometheus and Loki return for a service, without calling a model.
