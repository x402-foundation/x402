#!/bin/bash
set -euo pipefail

# Parse command line arguments
INCLUDE_LEGACY=false
SKIP_MCP=false
ONLY_LANGUAGES=""
SKIP_LANGUAGES=""
MAX_JOBS=4
VERBOSE=false

for arg in "$@"; do
  case $arg in
    --legacy)
      INCLUDE_LEGACY=true
      ;;
    --skip-mcp)
      SKIP_MCP=true
      ;;
    --only-languages=*)
      ONLY_LANGUAGES="${arg#*=}"
      ;;
    --skip-languages=*)
      SKIP_LANGUAGES="${arg#*=}"
      ;;
    --jobs=*|-j=*)
      MAX_JOBS="${arg#*=}"
      ;;
    -v|--verbose)
      VERBOSE=true
      ;;
    -h|--help)
      echo "Usage: ./setup.sh [options]"
      echo ""
      echo "Runs install/build for e2e components concurrently (local scripts or language defaults)"
      echo ""
      echo "Options:"
      echo "  --legacy                 Include legacy (v1) implementations"
      echo "  --skip-mcp               Skip MCP components"
      echo "  --only-languages=<csv>   Only set up listed languages (e.g. go,python or typescript)"
      echo "  --skip-languages=<csv>   Skip listed languages (e.g. typescript)"
      echo "  --jobs=<N>, -j=<N>       Max concurrent component builds (default: 4)"
      echo "  -v, --verbose            Show detailed output"
      echo "  -h, --help               Show this help message"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

echo "🚀 X402 E2E Setup"
echo "=================="
echo ""

if [ "$INCLUDE_LEGACY" = true ]; then
  echo "📚 Including legacy (v1) implementations"
fi
if [ "$SKIP_MCP" = true ]; then
  echo "⏭️  Skipping MCP components"
fi
if [ -n "$ONLY_LANGUAGES" ]; then
  echo "🎯 Only languages: $ONLY_LANGUAGES"
fi
if [ -n "$SKIP_LANGUAGES" ]; then
  echo "🚫 Skipping languages: $SKIP_LANGUAGES"
fi
echo "⚡ Concurrency: $MAX_JOBS"
echo ""

SKIP_NAMES="shared node_modules .venv __pycache__ .next"

is_skipped() {
  local name=$1
  for skip in $SKIP_NAMES; do
    if [ "$name" = "$skip" ]; then
      return 0
    fi
  done
  return 1
}

csv_contains() {
  local csv=$1
  local target=$2
  local old_ifs=$IFS
  IFS=','
  for item in $csv; do
    if [ "$item" = "$target" ]; then
      IFS=$old_ifs
      return 0
    fi
  done
  IFS=$old_ifs
  return 1
}

language_allowed() {
  local lang=$1
  if [ -n "$ONLY_LANGUAGES" ] && ! csv_contains "$ONLY_LANGUAGES" "$lang"; then
    return 1
  fi
  if [ -n "$SKIP_LANGUAGES" ] && csv_contains "$SKIP_LANGUAGES" "$lang"; then
    return 1
  fi
  return 0
}

detect_flat_language() {
  local dir=$1
  local base
  base=$(basename "$dir")
  case "$base" in
    go|python|typescript)
      echo "$base"
      return
      ;;
  esac
  if [ -f "$dir/go.mod" ]; then
    echo "go"
  elif [ -f "$dir/pyproject.toml" ]; then
    echo "python"
  elif [ -f "$dir/package.json" ] || [ -f "$dir/index.ts" ]; then
    echo "typescript"
  else
    echo "unknown"
  fi
}

run_step() {
  local label=$1
  local dir=$2
  shift 2
  local cmd=("$@")

  if [ "$VERBOSE" = true ]; then
    if (cd "$dir" && "${cmd[@]}"); then
      echo "   ✅ $label completed"
      return 0
    fi
    echo "   ❌ $label failed"
    return 1
  fi

  local out
  if out=$(cd "$dir" && "${cmd[@]}" 2>&1); then
    echo "   ✅ $label completed"
    return 0
  fi
  echo "   ❌ $label failed"
  echo "$out" | tail -n 30
  echo "   💡 Run with -v for full output"
  return 1
}

default_install() {
  local dir=$1
  if [ -f "$dir/go.mod" ]; then
    # In CI, checked-in go.mod/go.sum are already authoritative — skip go mod tidy.
    if [ "${CI:-}" = "true" ]; then
      return 0
    fi
    run_step "Install" "$dir" go mod tidy
    return $?
  fi
  if [ -f "$dir/pyproject.toml" ]; then
    # Handled in a single `uv sync --reinstall-package x402` step during default_build.
    return 0
  fi
  return 0
}

default_build() {
  local dir=$1
  local name
  name=$(basename "$dir")

  if [ -f "$dir/go.mod" ]; then
    run_step "Build" "$dir" go build -o "$name" .
    return $?
  fi
  if [ -f "$dir/pyproject.toml" ]; then
    run_step "Sync & Build" "$dir" uv sync --reinstall-package x402
    return $?
  fi
  return 0
}

has_setup_work() {
  local dir=$1
  [ -f "$dir/install.sh" ] || [ -f "$dir/build.sh" ] || [ -f "$dir/go.mod" ] || [ -f "$dir/pyproject.toml" ]
}

# Collect all components first so we can run them in bounded parallel jobs
# (portable across macOS bash 3.2 and Linux bash 5+).
COMPONENT_DIRS=()
COMPONENT_LABELS=()

enqueue_component() {
  local dir=$1
  local label=$2
  COMPONENT_DIRS+=("$dir")
  COMPONENT_LABELS+=("$label")
}

run_one_component() {
  local dir=$1
  local label=$2

  echo ""
  echo "📦 $label"

  local component_success=true

  if [ -f "$dir/install.sh" ]; then
    if ! run_step "Install" "$dir" bash install.sh; then
      component_success=false
    fi
  else
    if ! default_install "$dir"; then
      component_success=false
    fi
  fi

  if [ "$component_success" = true ]; then
    if [ -f "$dir/build.sh" ]; then
      if ! run_step "Build" "$dir" bash build.sh; then
        component_success=false
      fi
    else
      if ! default_build "$dir"; then
        component_success=false
      fi
    fi
  fi

  if [ "$component_success" = true ]; then
    return 0
  fi
  return 1
}

# Walk role/language/transport/component (v2 layout)
process_role_v2() {
  local role_dir=$1
  local role_type=$2

  if [ ! -d "$role_dir" ]; then
    return
  fi

  for language_dir in "$role_dir"/*; do
    [ -d "$language_dir" ] || continue
    local language
    language=$(basename "$language_dir")
    case "$language" in
      typescript|go|python) ;;
      *) continue ;;
    esac

    if ! language_allowed "$language"; then
      continue
    fi

    for transport_dir in "$language_dir"/*; do
      [ -d "$transport_dir" ] || continue
      local transport
      transport=$(basename "$transport_dir")
      case "$transport" in
        http|mcp) ;;
        *) continue ;;
      esac

      if [ "$transport" = "mcp" ]; then
        if [ "$SKIP_MCP" = true ]; then
          continue
        fi
        if has_setup_work "$transport_dir"; then
          enqueue_component "$transport_dir" "$role_type/$language/mcp"
        fi
        continue
      fi

      for component_dir in "$transport_dir"/*; do
        [ -d "$component_dir" ] || continue
        local component
        component=$(basename "$component_dir")
        if is_skipped "$component"; then
          continue
        fi
        if has_setup_work "$component_dir"; then
          enqueue_component "$component_dir" "$role_type/$language/http/$component"
        fi
      done
    done
  done
}

# Flat layout (facilitators, external-proxies)
process_directory_flat() {
  local base_dir=$1
  local type=$2
  local recurse_into=${3:-""}

  if [ ! -d "$base_dir" ]; then
    return
  fi

  for dir in "$base_dir"/*; do
    if [ -d "$dir" ]; then
      local base
      base=$(basename "$dir")

      if is_skipped "$base"; then
        continue
      fi

      if [ "$base" = "$recurse_into" ] || [ "$base" = "local" ]; then
        process_directory_flat "$dir" "$type" ""
        continue
      fi

      if has_setup_work "$dir"; then
        local lang
        lang=$(detect_flat_language "$dir")
        if ! language_allowed "$lang"; then
          continue
        fi
        enqueue_component "$dir" "$type/$base"
      fi
    fi
  done
}

echo "======================================================="
echo "Starting Setup Process"
echo "======================================================="

process_role_v2 "servers" "server"
process_role_v2 "clients" "client"
process_directory_flat "facilitators" "facilitator" "external-proxies"

if [ "$INCLUDE_LEGACY" = true ]; then
  process_role_v2 "legacy/servers" "legacy-server"
  process_role_v2 "legacy/clients" "legacy-client"
  process_directory_flat "legacy/facilitators" "legacy-facilitator"
fi

TOTAL=${#COMPONENT_DIRS[@]}
SUCCESS=0
FAILED=0
FAILED_COMPONENTS=()

TMP_DIR=$(mktemp -d)
trap 'rm -rf "$TMP_DIR"' EXIT

ACTIVE_PIDS=()
ACTIVE_INDICES=()

reap_finished() {
  local new_pids=()
  local new_indices=()
  local reaped=1
  local i=0
  while [ $i -lt ${#ACTIVE_PIDS[@]} ]; do
    local pid=${ACTIVE_PIDS[$i]}
    local idx=${ACTIVE_INDICES[$i]}
    if [ -f "$TMP_DIR/$idx.done" ]; then
      set +e
      wait "$pid"
      local rc=$?
      set -e
      cat "$TMP_DIR/$idx.log"
      if [ "$rc" -eq 0 ]; then
        SUCCESS=$((SUCCESS + 1))
      else
        FAILED=$((FAILED + 1))
        FAILED_COMPONENTS+=("${COMPONENT_LABELS[$idx]}")
      fi
      reaped=0
    else
      new_pids+=("$pid")
      new_indices+=("$idx")
    fi
    i=$((i + 1))
  done
  ACTIVE_PIDS=("${new_pids[@]+"${new_pids[@]}"}")
  ACTIVE_INDICES=("${new_indices[@]+"${new_indices[@]}"}")
  return $reaped
}

idx=0
while [ $idx -lt $TOTAL ]; do
  while [ "${#ACTIVE_PIDS[@]}" -ge "$MAX_JOBS" ]; do
    if ! reap_finished; then
      sleep 0.1
    fi
  done

  dir="${COMPONENT_DIRS[$idx]}"
  label="${COMPONENT_LABELS[$idx]}"
  (
    set +e
    run_one_component "$dir" "$label"
    rc=$?
    touch "$TMP_DIR/$idx.done"
    exit $rc
  ) >"$TMP_DIR/$idx.log" 2>&1 &
  ACTIVE_PIDS+=($!)
  ACTIVE_INDICES+=($idx)
  idx=$((idx + 1))
done

# Wait for remaining background jobs
i=0
while [ $i -lt ${#ACTIVE_PIDS[@]} ]; do
  pid=${ACTIVE_PIDS[$i]}
  idx=${ACTIVE_INDICES[$i]}
  set +e
  wait "$pid"
  rc=$?
  set -e
  cat "$TMP_DIR/$idx.log"
  if [ "$rc" -eq 0 ]; then
    SUCCESS=$((SUCCESS + 1))
  else
    FAILED=$((FAILED + 1))
    FAILED_COMPONENTS+=("${COMPONENT_LABELS[$idx]}")
  fi
  i=$((i + 1))
done

echo ""
echo ""
echo "═══════════════════════════════════════════════════════"
echo "                 Setup Summary"
echo "═══════════════════════════════════════════════════════"
echo "✅ Successful: $SUCCESS"
echo "❌ Failed:     $FAILED"
echo "📈 Total:      $TOTAL"

if [ $FAILED -gt 0 ]; then
  echo ""
  echo "❌ FAILED COMPONENTS:"
  for component in "${FAILED_COMPONENTS[@]}"; do
    echo "   • $component"
  done
  echo ""
  exit 1
else
  echo ""
  echo "✅ All setup tasks completed successfully!"
  echo "💡 You can now run: pnpm test"
  echo ""
fi
