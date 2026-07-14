#!/bin/sh
set -e

# 确保 workspace 对 runner 用户可写。Docker Desktop 等环境下 agentdock 里的 chmod 不一定能同步到 runner 容器。
chmod 777 /workspace 2>/dev/null || true

# 切换到 runner 用户运行主程序
exec setpriv --reuid=runner --regid=runner --clear-groups python -u runner.py
