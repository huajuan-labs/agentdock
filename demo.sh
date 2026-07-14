#!/usr/bin/env bash
# 一键 demo：注册一个临时 demo 用户并打印登录信息。
# 用法：./demo.sh   （需先 docker compose up -d）
set -e

SERVER="${AGENTDOCK_URL:-http://localhost:3210}"
NAME="demo-$(date +%s)"
PASS="demo123"

echo "→ 在 $SERVER 注册 demo 用户: $NAME"
RESP=$(curl -s -X POST "$SERVER/api/auth/register" \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"$NAME\",\"password\":\"$PASS\",\"isolationLevel\":\"container\"}")

TOKEN=$(echo "$RESP" | grep -o '"token":"[^"]*"' | head -1 | cut -d'"' -f4)
if [ -z "$TOKEN" ]; then
  echo "✗ 注册失败，服务是否已启动？docker compose up -d"
  echo "  响应: $RESP"
  exit 1
fi

cat <<EOF

✓ Demo 用户已创建

  地址 : $SERVER
  账号 : $NAME
  密码 : $PASS

在浏览器打开上面的地址，用此账号密码登录，
右上角切换引擎（claude-code / deepagent / nanobot / openclaw-mini），
输入 "用一句话介绍你自己" 即可看到流式 + 思考 + 工具调用。

（此账号为临时演示用户，数据在 workspace/users/ 下，可随时删除。）
EOF
