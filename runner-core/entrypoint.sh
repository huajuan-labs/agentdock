#!/bin/sh
set -e

# 以 root 启动时：确保 workspace 可写（root 对 bind mount 的 chmod 能同步到宿主），
# 再降权到 runner 运行服务。
# 以非 root 启动时：workspace 权限由宿主侧保证，直接运行（setpriv 在非 root 下会失败）。
if [ "$(id -u)" = "0" ]; then
  chmod 777 /workspace 2>/dev/null || true
  exec setpriv --reuid=runner --regid=runner --clear-groups python -u -m runner_core.server "$@"
else
  exec python -u -m runner_core.server "$@"
fi
