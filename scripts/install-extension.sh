#!/usr/bin/env bash
# Registers the remote-omp extension with OMP via a one-line shim, so edits in this repo take effect on the next OMP start.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
dir="$HOME/.omp/agent/extensions"
mkdir -p "$dir"
printf 'export { default } from "%s/src/extension/index.ts"\n' "$repo" > "$dir/remote-omp.ts"
echo "installed: $dir/remote-omp.ts -> $repo/src/extension/index.ts"
