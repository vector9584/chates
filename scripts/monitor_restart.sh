#!/bin/bash
# 重启 chates monitor 主进程（只重启 monitor，不动 gateway/dashboard 之外的东西）
# 用途：monitor.js 改动后让新代码生效。脱离调用方进程组，不会跟着会话一起死。
set -u

LOG=/vol3/@apphome/chates/data/logs/monitor-restart.log
mkdir -p "$(dirname "$LOG")"
say() { echo "[$(date +%F' '%T)] $*" >> "$LOG"; }

say "=== 开始重启 monitor ==="

OLDPID=$(pgrep -f '/vol3/@appcenter/chates/server/monitor.js' | head -1)
say "旧 monitor pid=${OLDPID:-无}"

# 1) 优雅停：先 SIGTERM，给它 15 秒自行退出
if [ -n "${OLDPID:-}" ]; then
  kill -TERM "$OLDPID" 2>/dev/null
  for i in $(seq 1 15); do
    kill -0 "$OLDPID" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$OLDPID" 2>/dev/null; then
    say "SIGTERM 未退出，SIGKILL"
    kill -9 "$OLDPID" 2>/dev/null
    sleep 2
  fi
fi
say "旧进程已退出"

# 2) 启动新 monitor：环境变量照旧进程还原（APP_DIR/DATA_DIR/VAR_DIR/BASE_PATH/socket）
cd /vol3/@appcenter/chates || exit 1
export APP_DIR=/vol3/@appcenter/chates
export DATA_DIR=/vol3/@apphome/chates/data
export VAR_DIR=/vol3/@appdata/chates
export BASE_PATH=/app/chates
export MONITOR_SOCKET_PATH=/vol3/@appcenter/chates/chates.sock
export PATH=/vol3/@apphome/chates/data/venv/bin:/vol3/@apphome/chates/data/node/bin:/usr/bin:/bin

setsid /vol3/@apphome/chates/data/node/bin/node \
  /vol3/@appcenter/chates/server/monitor.js \
  >> /vol3/@apphome/chates/data/logs/monitor.out 2>&1 < /dev/null &

sleep 8
NEWPID=$(pgrep -f '/vol3/@appcenter/chates/server/monitor.js' | head -1)
say "新 monitor pid=${NEWPID:-启动失败}"

# 3) 自检：轮询等端口起来（8660 起得慢，实测要 100 秒以上，不能固定 8 秒就判死）
OK=0
for i in $(seq 1 40); do   # 40 × 5s = 最长 200 秒
  if ss -ltn 2>/dev/null | grep -q ':8660'; then OK=1; break; fi
  sleep 5
done
if [ "$OK" = "1" ]; then
  say "8660 已监听（等了 $((i*5)) 秒）→ OK"
else
  say "8660 等 200 秒仍未监听 → 失败"
fi
say "=== 结束 ==="
