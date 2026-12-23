#!/bin/bash
# Runs every money test: unit suites against the real modules, end-to-end
# suites against the real services and hooks backed by an in-memory database.
#
#   ./tests/run.sh              # everything
#   ./tests/run.sh accounting   # one suite by name
#
# The production audit is separate and needs credentials:
#   env $(npx netlify env:list --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(' '.join(f'{k}={v}' for k,v in d.items() if k in ('SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY')))") \
#     ./tests/run.sh audit
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(mktemp -d)"
ESBUILD="$ROOT/node_modules/.bin/esbuild"
filter="${1:-}"
fail=0

unit() {
  local name="$1"
  [[ -n "$filter" && "$name" != *"$filter"* ]] && return 0
  "$ESBUILD" "$ROOT/tests/$name.test.ts" --bundle --platform=node --format=esm --outfile="$OUT/$name.mjs" \
    --alias:@="$ROOT/src" \
    --define:import.meta.env.VITE_SUPABASE_URL='"http://localhost"' \
    --define:import.meta.env.VITE_SUPABASE_ANON_KEY='"anon"' \
    --define:import.meta.env.PROD=false --define:import.meta.env.DEV=true \
    --define:import.meta.env.MODE='"test"' --log-level=error || { echo "BUILD FAILED $name"; fail=1; return; }
  printf '%-18s ' "$name"
  node "$OUT/$name.mjs" | grep -E "^FAIL|ALL PASS|FAILURE" || { fail=1; node "$OUT/$name.mjs" | tail -20; }
}

e2e() {
  local name="$1"
  [[ -n "$filter" && "$name" != *"$filter"* ]] && return 0
  "$ROOT/tests/e2e/build.sh" "$ROOT/tests/e2e/$name.ts" "$OUT/$name.mjs" || { echo "BUILD FAILED $name"; fail=1; return; }
  printf '%-18s ' "$name"
  node "$OUT/$name.mjs" 2>/dev/null | grep -E "^FAIL|ALL PASS|FAILURE" || { fail=1; node "$OUT/$name.mjs" 2>/dev/null | grep -E "^(FAIL|ERROR)" ; }
}

# Netlify function suites: the real handlers against an in-memory database
# (tests/functions/fake-supabase-js.ts) and a stubbed pdfkit.
fn() {
  local name="$1"
  [[ -n "$filter" && "$name" != *"$filter"* ]] && return 0
  "$ESBUILD" "$ROOT/tests/functions/$name.test.ts" --bundle --platform=node --format=esm --outfile="$OUT/$name.mjs" \
    --alias:@supabase/supabase-js="$ROOT/tests/functions/fake-supabase-js.ts" \
    --alias:pdfkit="$ROOT/tests/functions/pdfkit-stub.ts" \
    --alias:@="$ROOT/src" \
    --define:import.meta.env.VITE_SUPABASE_URL='"http://localhost"' \
    --define:import.meta.env.VITE_SUPABASE_ANON_KEY='"anon"' \
    --define:import.meta.env.PROD=false --define:import.meta.env.DEV=true \
    --define:import.meta.env.MODE='"test"' --log-level=error || { echo "BUILD FAILED $name"; fail=1; return; }
  printf '%-18s ' "$name"
  node "$OUT/$name.mjs" 2>/dev/null | grep -E "^FAIL|ALL PASS|FAILURE" || { fail=1; node "$OUT/$name.mjs" 2>&1 | grep -E "^(FAIL|ERROR)" ; }
}

# Suites that read the live database. Credentials required; read-only.
if [[ "$filter" == "audit" || "$filter" == "live" ]]; then
  if [[ -z "${SUPABASE_URL:-}" || -z "${SUPABASE_SERVICE_ROLE_KEY:-}" ]]; then
    echo "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY required for the live suites."; exit 1
  fi
  "$ESBUILD" "$ROOT/tests/analytics-consistency.test.ts" --bundle --platform=node --format=esm --outfile="$OUT/ac.mjs" \
    --alias:@="$ROOT/src" --define:import.meta.env.VITE_SUPABASE_URL='"http://localhost"' \
    --define:import.meta.env.VITE_SUPABASE_ANON_KEY='"anon"' --define:import.meta.env.PROD=false \
    --define:import.meta.env.DEV=true --define:import.meta.env.MODE='"test"' --log-level=error
  printf '%-18s ' "analytics-vs-hr"
  node "$OUT/ac.mjs" | grep -E "^FAIL|ALL PASS|FAILURE" || fail=1

  "$ESBUILD" "$ROOT/tests/pagination.test.ts" --bundle --platform=node --format=esm --outfile="$OUT/pg.mjs" \
    --alias:@="$ROOT/src" --define:import.meta.env.VITE_SUPABASE_URL="\"$SUPABASE_URL\"" \
    --define:import.meta.env.VITE_SUPABASE_ANON_KEY="\"$SUPABASE_SERVICE_ROLE_KEY\"" --define:import.meta.env.PROD=false \
    --define:import.meta.env.DEV=true --define:import.meta.env.MODE='"test"' --log-level=error
  printf '%-18s ' "row-cap"
  node "$OUT/pg.mjs" | grep -E "^FAIL|ALL PASS|FAILURE" || fail=1
fi

if [[ "$filter" == "audit" ]]; then
  "$ESBUILD" "$ROOT/tests/audit-production.ts" --bundle --platform=node --format=esm --outfile="$OUT/audit.mjs" \
    --alias:@="$ROOT/src" --define:import.meta.env.VITE_SUPABASE_URL='"http://localhost"' \
    --define:import.meta.env.VITE_SUPABASE_ANON_KEY='"anon"' --define:import.meta.env.PROD=false \
    --define:import.meta.env.DEV=true --define:import.meta.env.MODE='"test"' --log-level=error
  node "$OUT/audit.mjs"
  exit $?
fi

echo "── unit"
for s in room-types group-bookings accounting allocation cash-basis revenue-ledger payment-rows cash-count booking-records database-wrapper reservations-view count-display row-patching revenue-visibility booking-dates confirmation-email employee-deletion; do unit "$s"; done
echo "── end-to-end"
for s in lifecycle groups-analytics group-membership group-invoice charges-repeat all-write-paths payment-balances cash-in-hand; do e2e "$s"; done
echo "── functions"
for s in concierge-rooms create-employee key-cards key-card-stay beddilo-connect; do fn "$s"; done

# The key-card loop across the real portal client, the .NET lock bridge (simulator)
# and the handlers. Needs the .NET SDK to build the simulator; skipped without it.
DOTNET_BIN="$(command -v dotnet || true)"
[[ -z "$DOTNET_BIN" && -x "$HOME/.dotnet/dotnet" ]] && DOTNET_BIN="$HOME/.dotnet/dotnet"
if [[ -z "$filter" || "lock-bridge-e2e" == *"$filter"* ]]; then
  if [[ -n "$DOTNET_BIN" ]]; then
    if DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1 "$DOTNET_BIN" build "$ROOT/tools/lock-bridge/src/LockBridge.Sim" -v q -nologo >/dev/null 2>&1; then
      DOTNET="$DOTNET_BIN" LOCK_BRIDGE_SIM_DLL="$ROOT/tools/lock-bridge/src/LockBridge.Sim/bin/Debug/net10.0/lock-bridge-sim.dll" fn lock-bridge-e2e
    else
      echo "BUILD FAILED lock-bridge-sim"; fail=1
    fi
  else
    printf '%-18s skipped (no .NET SDK)\n' lock-bridge-e2e
  fi
fi
rm -rf "$OUT"
[[ $fail -eq 0 ]] && echo "everything passed" || echo "FAILURES"
exit $fail
