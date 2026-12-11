#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXTRACTOR_DIR="${EXTRACTOR_DIR:-$HOME/paper-extractor}"
SYNC_ROOT="${SYNC_ROOT:-$HOME/Sync/rss-sync}"
PLIST_DEST="$HOME/Library/LaunchAgents/com.readingapp.mineru.plist"

if ! command -v uv >/dev/null 2>&1; then
  echo "Installing uv via Homebrew..."
  brew install uv
fi

echo "Preparing $EXTRACTOR_DIR..."
mkdir -p "$EXTRACTOR_DIR/logs"
cp "$SCRIPT_DIR/pyproject.toml" "$SCRIPT_DIR/requirements.txt" \
   "$SCRIPT_DIR/config.py" "$SCRIPT_DIR/extractor.py" \
   "$SCRIPT_DIR/watcher.py" "$SCRIPT_DIR/server.py" \
   "$SCRIPT_DIR/com.readingapp.mineru.plist" \
   "$EXTRACTOR_DIR/"

cd "$EXTRACTOR_DIR"
if [ ! -d ".venv" ]; then
  uv venv .venv --python 3.12
fi

uv pip install --python .venv/bin/python -U "mineru>=4.0,<5" fastapi uvicorn watchdog markdown nh3 pypdf

mkdir -p "$HOME/Library/LaunchAgents"
sed \
  -e "s|__EXTRACTOR_DIR__|$EXTRACTOR_DIR|g" \
  -e "s|__SYNC_ROOT__|$SYNC_ROOT|g" \
  "$SCRIPT_DIR/com.readingapp.mineru.plist" > "$PLIST_DEST"

if [ -d "$SYNC_ROOT" ] && [ -f "$SYNC_ROOT/.stignore" ]; then
  if ! grep -qxF "paper_inbox/processed" "$SYNC_ROOT/.stignore"; then
    printf '\npaper_inbox/processed\n' >> "$SYNC_ROOT/.stignore"
    echo "Added paper_inbox/processed to $SYNC_ROOT/.stignore"
  fi
fi

launchctl bootout "gui/$(id -u)" "$PLIST_DEST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST"

echo "Installed and started com.readingapp.mineru."
echo "Health endpoint: http://127.0.0.1:8765/health"
