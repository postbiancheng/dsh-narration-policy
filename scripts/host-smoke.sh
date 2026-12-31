#!/usr/bin/env bash
# Real DSH host, isolated DSH_HOME, deterministic provider (no API requests).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cli="${1:-/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh}"
llm="${2:-/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js}"
temp="$(mktemp -d "${TMPDIR:-/tmp}/dsh-narration-smoke.XXXXXX")"
temp="$(cd "$temp" && pwd -P)"
trap 'rm -rf -- "$temp"' EXIT
export DSH_HOME="$temp/home" DSH_NARRATION_LLM="$llm"
export DSH_NARRATION_EXPECTED_VERSION="$(node -p 'require(process.argv[1]).version' "$root/package.json")"
unset DSH_NARRATION_CONFIG DSH_NARRATION_REASONING_STEPS DSH_NARRATION_REMINDER
mkdir -p "$temp/work" "$DSH_HOME"
"$cli" --version
"$cli" --profile narration-smoke --from-default-profile headless --dump-config > "$temp/default.yml"
"$cli" plugin --profile narration-smoke add --offline --ignore-scripts "${DSH_PLUGIN_PACKAGE:-$root}"
"$cli" plugin --profile narration-smoke add --offline --ignore-scripts "$root/scripts/host-probe"
for mode in native ptc; do
  export DSH_NARRATION_PTC=0
  native=false
  ptc=true
  if [[ "$mode" = ptc ]]; then export DSH_NARRATION_PTC=1; native=true; ptc=false; fi
  cat > "$temp/mode.yml" <<EOF
- id: agent-default-model
  config:
    provider: narration-fixture
    model: fixture
- id: tool-registry-native
  disabled: $native
- id: tool-registry-ptc
  disabled: $ptc
EOF
  for scenario in long visible disabled; do
    export DSH_NARRATION_CASE="$scenario"
    dir="$temp/work/$scenario"
    mkdir -p "$dir"
    if [[ "$scenario" = disabled ]]; then
      printf '{"disabledWorkspaces":["%s"]}' "$dir" > "$DSH_HOME/narration-policy.json"
      expected=0; tools=6
    elif [[ "$scenario" = long ]]; then
      printf '{}' > "$DSH_HOME/narration-policy.json"
      expected=3; tools=16
    else
      printf '{}' > "$DSH_HOME/narration-policy.json"
      expected=1; tools=8
    fi
    output="$temp/$mode-$scenario.jsonl"; log="$temp/$mode-$scenario.log"
    if ! (cd "$dir" && "$cli" --profile narration-smoke --patch "$temp/mode.yml" --permission-mode workspace-write --approval-policy never --json "Isolated narration fixture $scenario.") > "$output" 2> "$log"; then
      cat "$log"; tail -6 "$output"; exit 1
    fi
    grep -q '^FIXTURE_STATUS_OK$' "$log"
    test "$(grep -c '^FIXTURE_NOTICE ' "$log" || true)" = "$expected"
    test "$(grep -c '"type":"tool_result".*"status":"completed"' "$output")" = "$tools"
    grep -q '"type":"final".*"kind":"completed"' "$output"
    ! grep -qi '\[narration-policy\].*failed' "$log"
    echo "PASS: $mode/$scenario, $tools successful tools and $expected reminders"
  done
done
