#!/usr/bin/env bash
# Runs the Kubernetes recipes of docs/vllm.md against two real vLLM pods in kind,
# before and after the engine of one pod is frozen. Used by .github/workflows/vllm.yml.
# It needs Linux, kind and kubectl, but no GPU.
#
#   cli/test/kind-vllm.sh v0.36.0
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d); cd "$work"; cp "$root/cli/bin/vllm.mjs" .

# The command is taken from the docs, so that what people copy is what is tested.
sed -n '/<!-- tested: one-off pod -->/,/^```$/p' "$root/docs/vllm.md" | sed '1,2d;$d' > one-off.sh
[[ -s one-off.sh ]] || { echo "the one-off command is missing in docs/vllm.md" >&2; exit 1; }

failed=0
expect() { # name, exit code wanted, exit code, output, lines that must be in it
  printf '\n=== %s\n%s\n(exit code %s)\n' "$1" "$4" "$3"
  [[ $3 == "$2" ]] || { echo "::error::$1: expected exit code $2"; failed=1; }
  for line in "${@:5}"; do grep -qF "$line" <<<"$4" || { echo "::error::$1: expected \"$line\""; failed=1; }; done
}
one_off() { local code=0 out; out=$(bash one-off.sh 2>&1) || code=$?; expect "one-off pod, $1" "$2" "$code" "$out" "${@:3}"; }
cron() { # name, exit code, lines
  local job=check-$RANDOM code
  kubectl create job "$job" --from=cronjob/vllm-check
  for _ in $(seq 60); do
    code=$(kubectl get pods -l "job-name=$job" -o jsonpath='{.items[*].status.containerStatuses[0].state.terminated.exitCode}'); [[ $code ]] && break; sleep 2
  done
  expect "CronJob, $1" "$2" "$code" "$(kubectl logs "job/$job")" "${@:3}"
  if [[ $2 != 0 ]]; then
    kubectl wait --for=condition=Failed "job/$job" --timeout=60s
    kubectl get pods -l "job-name=$job" -o jsonpath='{.items[*].status.containerStatuses[0].state.terminated.message}' | grep -qF "$3" ||
      { echo "::error::the result is not in the status of the pod"; failed=1; }
  fi
}

kind create cluster --wait 120s
sed "s/VERSION/$1/" "$root/cli/test/kind-vllm.yaml" | kubectl apply -f -
kubectl create configmap vllm-check --from-file=vllm.mjs
kubectl apply -f "$root/deploy/vllm-check.yaml"
kubectl rollout status deployment/vllm --timeout=20m
kubectl get pods -o wide -l app=vllm
read -r stuck healthy < <(kubectl get pods -l app=vllm -o jsonpath='{.items[*].metadata.name}{"\n"}')
stuck_ip=$(kubectl get pod "$stuck" -o jsonpath='{.status.podIP}') healthy_ip=$(kubectl get pod "$healthy" -o jsonpath='{.status.podIP}')

# An engine that has made fewer than 10 tokens is reported as NOT READY, so let both make some first.
for pod in "$stuck" "$healthy"; do
  kubectl exec "$pod" -- python3 -c 'import urllib.request as u; print(u.urlopen(u.Request("http://127.0.0.1:8000/v1/completions", b"{\"model\":\"m\",\"prompt\":\"Hi\",\"max_tokens\":20,\"ignore_eos\":true}", {"content-type": "application/json"}), timeout=600).status)'
done

one_off "two healthy pods" 0 "NO PROBLEM FOUND  http://$stuck_ip:8000" "NO PROBLEM FOUND  http://$healthy_ip:8000"
cron "two healthy pods" 0 "NO PROBLEM FOUND  http://$stuck_ip:8000" "NO PROBLEM FOUND  http://$healthy_ip:8000"

kubectl exec "$stuck" -- sh -c 'kill -STOP $(grep -la "Engine[C]ore" /proc/[0-9]*/cmdline | cut -d/ -f3)'
kubectl wait --for=condition=Ready=false "pod/$stuck" --timeout=120s
kubectl get pods -o wide -l app=vllm
one_off "one engine frozen" 2 "ENGINE STUCK  http://$stuck_ip:8000" "NO PROBLEM FOUND  http://$healthy_ip:8000"
cron "one engine frozen" 2 "ENGINE STUCK  http://$stuck_ip:8000" "NO PROBLEM FOUND  http://$healthy_ip:8000"
exit $failed
