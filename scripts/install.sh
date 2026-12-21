#!/bin/bash
# 安装 lh-net-fix：把插件放进 LearnHarness 数据目录，并启用它。
# 只写入用户数据目录，不修改 /Applications/LearnHarness.app。
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_SUPPORT="${LEARNHARNESS_DATA_DIR:-$HOME/Library/Application Support/LearnHarness}"
PLUGIN_DIR="$APP_SUPPORT/data/plugins/lh-net-fix"
PLUGIN_DIST="$PLUGIN_DIR/dist"
PATCH_DIR="$APP_SUPPORT/patches"
STATE_FILE="$APP_SUPPORT/data/plugins-state.json"
UNDICI_VERSION="8.14.1"

if [ ! -d "$APP_SUPPORT/data" ]; then
  echo "找不到 LearnHarness 数据目录：$APP_SUPPORT" >&2
  echo "请先安装并至少启动一次 LearnHarness，或检查路径。" >&2
  exit 1
fi

PYTHON="${PYTHON:-/usr/bin/python3}"
if [ ! -x "$PYTHON" ] && command -v python3 >/dev/null 2>&1; then
  PYTHON="$(command -v python3)"
fi
if [ ! -x "$PYTHON" ]; then
  echo "需要 python3 来更新 plugins-state.json。" >&2
  exit 1
fi

if pgrep -x LearnHarness >/dev/null 2>&1; then
  echo "提示：检测到 LearnHarness 正在运行。"
  echo "      安装后请完全退出并重新打开 LearnHarness，否则启用状态可能不会生效。"
fi

echo "1/4 安装插件文件..."
mkdir -p "$PLUGIN_DIST" "$PLUGIN_DIR/data/agents" "$PATCH_DIR"
cp "$REPO_DIR/plugin/manifest.json" "$PLUGIN_DIST/manifest.json"
cp "$REPO_DIR/plugin/backend.cjs" "$PLUGIN_DIST/backend.cjs"
touch "$PLUGIN_DIR/data/agents/.gitkeep"

echo "2/4 安装随附的 undici ${UNDICI_VERSION}..."
TMP_DIR="$(mktemp -d "$PATCH_DIR/.undici.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
tar -xzf "$REPO_DIR/vendor/undici-${UNDICI_VERSION}.tgz" -C "$TMP_DIR"
rm -rf "$PATCH_DIR/undici"
mv "$TMP_DIR/undici" "$PATCH_DIR/undici"
rm -rf "$TMP_DIR"
trap - EXIT

echo "3/4 启用插件..."
"$PYTHON" - "$STATE_FILE" <<'PY'
import json
import os
import sys
import tempfile

state_file = sys.argv[1]
state = {}
if os.path.exists(state_file):
    with open(state_file, "r", encoding="utf-8") as f:
        state = json.load(f)
if not isinstance(state, dict):
    state = {}
enabled = state.get("enabled")
if not isinstance(enabled, dict):
    enabled = {}
enabled["lh-net-fix"] = True
state["enabled"] = enabled
state.setdefault("version", 1)
state.setdefault("communityEnabled", True)
state.setdefault("catalog", {})

directory = os.path.dirname(state_file)
os.makedirs(directory, exist_ok=True)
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

echo "4/4 完成。"
echo
echo "插件位置：$PLUGIN_DIR"
echo "日志文件：$PATCH_DIR/lh-net-fix.log"
echo
echo "请完全退出并重新打开 LearnHarness。打开后可以查看日志确认生效："
echo "  tail -n 20 \"$PATCH_DIR/lh-net-fix.log\""
