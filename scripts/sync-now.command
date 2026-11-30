#!/bin/zsh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_DIR"

echo "=== Order Tracker Sync ==="
python3 -m sync.launchd_setup run
echo ""
echo "Done! Refresh Order Tracker on your iPhone to see updates."

if [[ -t 0 ]]; then
  echo ""
  read -k 1 "?Press any key to close..."
  echo ""
fi
