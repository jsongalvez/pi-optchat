#!/usr/bin/env bash
# Opens the read-only Swarm Board as a Rex tab (a new window in the given or newest Rex session), without taking focus.
# It shows the same projection as Alt+S in Pi; it reads the board's files only, so it cannot change or wake anything.
# Usage: scripts/swarm-board-tab.sh <optchat profile> [rex session]
set -euo pipefail
profile=${1:?usage: swarm-board-tab.sh <optchat profile> [rex session]}
here=$(cd "$(dirname "$0")/.." && pwd)
command -v rex >/dev/null || { echo "rex is not installed" >&2; exit 1; }
session=${2:-$(rex ls 2>/dev/null | awk 'NR>1 {print $2}' | tail -1)}
[ -n "$session" ] || session=$(rex new swarm)
exec rex run -s "$session" --focus=false --label "Swarm Board" --cwd "$here" -- node --import tsx scripts/swarm-status.ts "$profile" --watch
