#!/usr/bin/env bash
set -euo pipefail
umask 077
integration=$(cd -- "$(dirname -- "$0")" && pwd)
if [[ $# -lt 1 || $# -gt 2 || -e $1 ]]; then
  printf 'Usage: %s NEW_RUNTIME_DIRECTORY [PYTHON_3_14]\n' "$0" >&2
  exit 2
fi
mapfile -t pin < "$integration/runtime.lock"
git init --quiet "$1"
git -C "$1" remote add origin "${pin[0]}"
git -C "$1" fetch --quiet --depth=1 origin "${pin[1]}"
git -C "$1" -c advice.detachedHead=false checkout --quiet --detach FETCH_HEAD
test "$(git -C "$1" rev-parse HEAD)" = "${pin[1]}"
uv sync --project "$1" --locked --no-dev --python "${2:-3.14}"
printf 'Runtime: %s\nInterpreter: %s/.venv/bin/python\n' "$(realpath "$1")" "$(realpath "$1")"
