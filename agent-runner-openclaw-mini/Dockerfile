# OpenClaw-mini Runner — FROM agentdock-runner-base
# openclaw-mini 是 TS 核心，npm 未发布，从 GitHub 源码 clone + build，Python adapter 通过 bridge.js spawn 它
FROM agentdock-runner-base:latest

# Node.js（openclaw-mini 运行时）+ git（clone 源码）
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates git \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# 从 GitHub clone openclaw-mini 并构建到 /opt/openclaw-mini（npm 未发布此包，不能 -g 安装）
# 保留 build 产物 + 运行时 deps，bridge.js 用绝对路径 import 它
RUN git clone --depth 1 https://github.com/voocel/openclaw-mini.git /opt/openclaw-mini \
    && cd /opt/openclaw-mini \
    && npm install --legacy-peer-deps \
    && npm run build \
    && npm prune --omit=dev

ENV OPENCLAW_MINI_DIR=/opt/openclaw-mini

# bridge + adapter
COPY agent-runner-openclaw-mini/bridge.js /app/bridge.js
COPY agent-runner-openclaw-mini/adapters /app/adapters

WORKDIR /app
CMD ["adapters.openclaw:OpenClawMiniAdapter"]
