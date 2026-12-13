#!/usr/bin/env bash
# Runs benchmark tasks with one agent and writes a score summary.
#   bench/run.sh <job-name> <agent> [extra harbor args...]
#   bench/run.sh baseline codex
#   bench/run.sh harness  bench.agent:HarnessCodex
#   bench/run.sh lessons1 bench.agent:TrustedCodex -i pay-rent
# Env: MODEL (default openai/gpt-6.2-astra), ATTEMPTS (default 1), PARALLEL (default 2),
#      BENCH_DIR (default .bench/personal-agent-bench), TASKS_DIR (default tasks)
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
JOB="$1"; AGENT="$2"; shift 2
BENCH_DIR="${BENCH_DIR:-$REPO/.bench/personal-agent-bench}"
key() { grep -E "^$1=" "$REPO/.env" | tail -1 | cut -d= -f2- | tr -d '\r" '; }
export OPENAI_API_KEY="$(key OPENAI_API_KEY)" ANTHROPIC_API_KEY="$(key ANTHROPIC_API_KEY)" TRACEROOT_API_KEY="$(key TRACEROOT_API_KEY)"
export PYTHONPATH="$REPO" PYTHONUTF8=1 PYTHONIOENCODING=utf-8 PATH="$HOME/.local/bin:$PATH"
cd "$BENCH_DIR"
harbor run -p "${TASKS_DIR:-tasks}" -a "$AGENT" -m "${MODEL:-openai/gpt-6.2-astra}" \
  -y -n "${PARALLEL:-2}" -k "${ATTEMPTS:-1}" -o jobs --job-name "$JOB" --plugin traceroot \
  --agent-setup-timeout-multiplier "${SETUP_TIMEOUT_X:-4}" "$@" 2>&1 | tail -25
node "$REPO/bench/summarize.mjs" "$BENCH_DIR/jobs/$JOB" "$REPO/evals/results/$JOB.json"
