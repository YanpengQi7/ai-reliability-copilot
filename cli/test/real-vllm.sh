#!/usr/bin/env bash
# Runs `sre vllm` against a real vLLM server in Docker, breaks the server in
# several ways, and compares each verdict. Used by .github/workflows/vllm.yml.
# It needs Linux, Docker, sudo and Node.js, but no GPU.
# DOCTOR=0.10.0 also prints what that version of vLLM Doctor says about each
# state, from /metrics and from a Prometheus server that has seen it for 75 s.
#
#   cli/test/real-vllm.sh v0.36.0
set -euo pipefail
version=$1 url=http://127.0.0.1:8000
here=$(cd "$(dirname "$0")/.." && pwd)
old=$([[ $(printf '%s\n' "$version" v0.35.0 | sort -V | head -1) != v0.35.0 ]] && echo 1 || echo "") # no /health_generate

server() { pgrep -f "$1" || { echo "no process matches $1" >&2; exit 1; }; }
freeze() { server "$1" | xargs sudo kill -STOP; }
thaw() { server "$1" | xargs sudo kill -CONT; }
expect() { # name, verdict, exit code, options
  local name=$1 verdict=$2 code=$3 got=0 out; shift 3
  out=$(node "$here/bin/vllm.mjs" "$url" "$@") || got=$?
  printf '\n=== %s\n%s\n(exit code %s)\n' "$name" "$out" "$got"
  if [[ $out != "$verdict  "* || $got != "$code" ]]; then echo "::error::$name: expected $verdict and exit code $code"; failed=1; fi
  if [[ ${DOCTOR:-} ]]; then doctor "$name" "$url/metrics"; sleep 75; doctor "$name, from Prometheus" http://127.0.0.1:9090 --since 1m; fi
}
doctor() {
  local name=$1 code=0; shift
  printf '\n--- vLLM Doctor: %s\n' "$name"
  docker run --rm --network host "ghcr.io/vllm-doctor/vllm-doctor:$DOCTOR" diagnose "$@" --verbose 2>&1 || code=$?
  echo "(exit code $code)"
}
prometheus() {
  printf 'global: {scrape_interval: 5s, scrape_timeout: 4s}\nscrape_configs: [{job_name: vllm, static_configs: [{targets: ["127.0.0.1:8000"]}]}]\n' > "${TMPDIR:-/tmp}/prometheus.yml"
  docker run -d --name prometheus --network host -v "${TMPDIR:-/tmp}/prometheus.yml:/etc/prometheus/prometheus.yml:ro" prom/prometheus >/dev/null
}
ask_one() {
  curl -s -m 900 "$url/v1/completions" -H 'content-type: application/json' -o /dev/null \
    -d '{"model":"m","prompt":"Once upon a time","max_tokens":'"$1"',"ignore_eos":true}'
}
ask_long() { # 12 long answers at once; the server runs one at a time
  for _ in $(seq 12); do ask_one 1500 & done
  for _ in $(seq 60); do curl -s "$url/metrics" | grep -qE '^vllm:num_requests_waiting\{.* [1-9]' && return; sleep 1; done
  echo "the server never had a queue" >&2; exit 1
}
wait_for() { for _ in $(seq 180); do curl -sf -m 5 "$url/health" >/dev/null && return; sleep 2; done; docker logs vllm | tail -50; exit 1; }
# Some GitHub runners have a CPU on which half precision and compiling take many minutes.
start() {
  docker rm -f vllm >/dev/null 2>&1 || true
  docker run -d --name vllm --shm-size 2g -p 8000:8000 -e VLLM_CPU_KVCACHE_SPACE=1 "vllm/vllm-openai-cpu:$version-x86_64" \
    facebook/opt-125m --served-model-name m --max-num-seqs 1 --dtype float32 --enforce-eager >/dev/null
  wait_for
}

failed=0
start
if [[ ${DOCTOR:-} ]]; then prometheus; fi
echo "vLLM $(curl -s "$url/version")"
# The first requests of a new server took up to a minute each on some of these machines.
expect "first token of a new server" "NO PROBLEM FOUND" 0 --one-token --timeout 300
for _ in 1 2 3; do SECONDS=0; ask_one 10; echo "10 tokens took about ${SECONDS}s"; done
if [[ $old ]]; then
  expect "healthy, idle" "UNKNOWN" 4
  expect "healthy, idle, one token" "NO PROBLEM FOUND" 0 --one-token
  freeze EngineCore
  expect "engine frozen, idle" "UNKNOWN" 4
  expect "engine frozen, idle, one token" "ENGINE STUCK" 2 --one-token
else
  expect "healthy, idle" "NO PROBLEM FOUND" 0
  freeze EngineCore
  expect "engine frozen, idle" "ENGINE STUCK" 2
fi
thaw EngineCore
expect "thawed again" "NO PROBLEM FOUND" 0 --one-token --timeout 90
docker_check=$(sed -n '/<!-- tested: docker -->/,/^```$/p' "$here/../docs/vllm.md" | sed '1,2d;$d')
echo; echo "=== the Docker command from docs/vllm.md"
out=$(cd "$here/bin" && bash -c "$docker_check" 2>&1) || true; echo "$out"
grep -q "^$([[ $old ]] && echo UNKNOWN || echo "NO PROBLEM FOUND")  " <<<"$out" || { echo "::error::unexpected result"; failed=1; }
(for _ in 1 2 3 4; do ask_one 1500; done) & sleep 2
expect "one long answer, nothing waits" "NO PROBLEM FOUND" 0
ask_long
expect "more requests than it can run" "OVERLOAD" 2
freeze EngineCore
if [[ $old ]]; then expect "engine frozen, busy" "MAYBE STUCK" 2; else expect "engine frozen, busy" "ENGINE STUCK" 2; fi
docker top vllm -eo pid | tail -n +2 | xargs sudo kill -STOP
expect "whole server frozen" "SERVER NOT ANSWERING" 2
docker rm -f vllm >/dev/null
expect "server gone" "SERVER DOWN" 2
exit $failed
