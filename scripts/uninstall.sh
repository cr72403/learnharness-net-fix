#!/bin/bash
# 卸载 lh-net-fix：移除插件文件、禁用标记和随附依赖。
# 不修改 /Applications/LearnHarness.app。
set -euo pipefail

APP_SUPPORT="${LEARNHARNESS_DATA_DIR:-$HOME/Library/Application Support/LearnHarness}"
PLUGIN_DIR="$APP_SUPPORT/data/plugins/lh-net-fix"
PATCH_DIR="$APP_SUPPORT/patches"
STATE_FILE="$APP_SUPPORT/data/plugins-state.json"

PYTHON="${PYTHON:-/usr/bin/python3}"
if [ ! -x "$PYTHON" ] && command -v python3 >/dev/null 2>&1; then
  PYTHON="$(command -v python3)"
fi

if pgrep -x LearnHarness >/dev/null 2>&1; then
  echo "提示：检测到 LearnHarness 正在运行。"
  echo "      卸载后请完全退出并重新打开 LearnHarness，否则插件可能仍在内存中生效。"
fi

rm -rf "$PLUGIN_DIR"

if [ -f "$STATE_FILE" ] && [ -x "$PYTHON" ]; then
  "$PYTHON" - "$STATE_FILE" <<'PY'
import json
import os
import sys
import tempfile

state_file = sys.argv[1]
try:
    with open(state_file, "r", encoding="utf-8") as f:
        state = json.load(f)
except Exception:
    sys.exit(0)
if not isinstance(state, dict):
    sys.exit(0)
enabled = state.get("enabled")
if isinstance(enabled, dict):
    enabled.pop("lh-net-fix", None)
    directory = os.path.dirname(state_file)
    fd, tmp_path = tempfile.mkstemp(prefix=".plugins-state.", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(tmp_path, state_file)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
PY
fi

rm -rf "$PATCH_DIR/undici"
rm -f "$PATCH_DIR/lh-net-fix.log"
rmdir "$PATCH_DIR" 2>/dev/null || true

echo "已卸载 lh-net-fix。请完全退出并重新打开 LearnHarness。"
