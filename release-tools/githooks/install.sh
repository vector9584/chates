#!/usr/bin/env bash
# 新 clone 下来装一遍：bash release-tools/githooks/install.sh
set -euo pipefail
ROOT=$(git rev-parse --show-toplevel)
install -m 0755 "$ROOT/release-tools/githooks/pre-push" "$ROOT/.git/hooks/pre-push"
echo "[githooks] 已安装 pre-push → $ROOT/.git/hooks/pre-push"
