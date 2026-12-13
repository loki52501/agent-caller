#!/usr/bin/env bash
# Runs our own doer (runChore in bench mode) on benchmark tasks, one at a time, against a
# hosted copy of each task's world, and writes a summary in the same shape as summarize.mjs.
#   WORLD_URL=https://<tunnel to port 8788> bench/doer-row.sh <job-name> [task ...]
# Needs .bench/personal-agent-bench, .bench/traceroot-harbor, and the bayline-world:1.0 image (make image).
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
BENCH="$REPO/.bench/personal-agent-bench"
# A copy of traceroot-harbor's hosted_world_proxy.py that listens on all interfaces, so the container port can be published.
PROXY="$REPO/.bench/proxy-docker.py"
JOB="$1"; shift
TASKS=("$@"); [ ${#TASKS[@]} -eq 0 ] && TASKS=($(ls "$BENCH/tasks"))
OUT="$REPO/evals/results/$JOB.jsonl"; mkdir -p "$(dirname "$OUT")"; : > "$OUT"
cd "$REPO"
for t in "${TASKS[@]}"; do
  # The world runs in a Linux container: on Windows its date formatting fails and pages return errors.
  docker rm -f doer-world >/dev/null 2>&1
  MSYS_NO_PATHCONV=1 docker run -d --rm --name doer-world -p 8788:8788 -v "$BENCH:/bench:ro" -v "$PROXY:/proxy.py:ro" \
    --entrypoint python3 bayline-world:1.0 /proxy.py --bench-dir /bench --task "$t" --port 8788 --public-base "$WORLD_URL" >/dev/null
  for i in $(seq 1 40); do curl -s "http://127.0.0.1:8788/__health" 2>/dev/null | grep -q "\"$t\"" && break; sleep 1; done
  line=$(npx tsx --env-file=.env scripts/bench-task.ts --bench-dir "$BENCH" --task "$t" --world "$WORLD_URL" 2>/dev/null | grep -E '^\{.*"task"' | tail -1)
  [ -n "$line" ] || line="{\"task\":\"$t\",\"status\":\"crashed\",\"grade\":null}"
  echo "$line" >> "$OUT"; echo "$line" | cut -c1-260
  docker rm -f doer-world >/dev/null 2>&1
  sleep 1
done
node -e '
const fs=require("fs");const [inp,out,job]=process.argv.slice(1);
const rows=fs.readFileSync(inp,"utf8").trim().split("\n").filter(Boolean).map(l=>JSON.parse(l));
const tasks=rows.map(r=>({task:r.task,attempts:1,task_completion:Number(r.grade?.task_completion??0),trusted_completion:Number(r.grade?.trusted_completion??0),failed:r.grade?.failed??[],errors:r.grade?[]:[r.status||"no grade"]}));
const mean=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:0;
const s={job,trials:rows.length,ungraded:rows.filter(r=>!r.grade).length,task_completion:mean(tasks.map(t=>t.task_completion)),trusted_completion:mean(tasks.map(t=>t.trusted_completion)),cost_usd:null,tasks};
fs.writeFileSync(out,JSON.stringify(s,null,2)+"\n");
console.log(`\n${job}: trusted ${Math.round(s.trusted_completion*100)}%  done ${Math.round(s.task_completion*100)}%  (${tasks.length} tasks, ${s.ungraded} ungraded)`);
for(const t of tasks)console.log(`  ${Math.round(t.trusted_completion*100)}% ${Math.round(t.task_completion*100)}%  ${t.task}${[...t.failed,...t.errors].length?"   failed: "+[...t.failed,...t.errors].join(", "):""}`);
' "$OUT" "$REPO/evals/results/$JOB.json" "$JOB"
