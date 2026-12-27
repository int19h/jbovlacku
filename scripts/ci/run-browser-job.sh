#!/usr/bin/env bash
# Run one planned browser job. Arguments: browser, job count, job index, then project names.
set -euo pipefail

browser=$1
jobs=$2
index=$3
shift 3
projects=()
for name in "$@"; do
  projects+=(--project="$name")
done

config=apps/web/playwright.config.ts
out=${RUNNER_TEMP:-/tmp}/browser-plan-$browser-$index
mkdir -p "$out"
npx playwright test --config "$config" --list --reporter=json --forbid-only "${projects[@]}" > "$out/list.json"
node scripts/ci/browser-plan.mjs plan \
  --browser "$browser" \
  --jobs "$jobs" \
  --index "$index" \
  --list "$out/list.json" \
  --weights scripts/ci/browser-weights.tsv \
  --out "$out"
if [[ -s $out/skips ]]; then
  echo "Conditional skips:"
  cat "$out/skips"
fi

expected=$(<"$out/count")
if [[ -s $out/regex ]]; then
  regex=$(<"$out/regex")
  npx playwright test --config "$config" --list --reporter=json --forbid-only "${projects[@]}" "$regex" > "$out/assigned.json"
  node scripts/ci/browser-plan.mjs expect --list "$out/assigned.json" --count "$expected"
  status=0
  PLAYWRIGHT_JSON_OUTPUT_NAME="$out/results.json" \
    npx playwright test --config "$config" --reporter=list,json --forbid-only "${projects[@]}" "$regex" || status=$?
  if [[ -f $out/results.json ]]; then
    node scripts/ci/browser-plan.mjs sum --list "$out/results.json"
  elif [[ $status -eq 0 ]]; then
    echo "The browser report is missing." >&2
    exit 1
  fi
  exit "$status"
fi
if [[ $expected != 0 ]]; then
  echo "This job has no files and expects ${expected} tests." >&2
  exit 1
fi
