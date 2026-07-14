# Nanobot Runner — FROM agentdock-runner-base
# 构建上下文为项目根（docker-compose build context: .）
#
# nanobot 源码安装需要编译（gcc/libffi），用 builder 阶段装到 /install，
# 运行时 FROM base 拷贝产出，避免运行镜像里带编译工具。

# ---- Stage 1: Builder ----
FROM python:3.11-slim AS builder

RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && sed -i 's|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources

RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc libffi-dev \
    && rm -rf /var/lib/apt/lists/*

# 跳过 webui 构建（runner 不需要 bundled UI）
ENV NANOBOT_SKIP_WEBUI_BUILD=1

# 从项目根构建上下文安装 nanobot 源码
COPY agent-runner-nanobot/nanobot-src /tmp/nanobot-src
RUN pip install --no-cache-dir --prefix=/install /tmp/nanobot-src

# ---- Stage 2: Runtime ----
FROM agentdock-runner-base:latest

# 从 builder 拷贝 nanobot pip 产出（与 base 的 /usr/local 合并，runner_core 仍在）
COPY --from=builder /install /usr/local

# 引擎 adapter
COPY agent-runner-nanobot/adapters /app/adapters

WORKDIR /app
CMD ["adapters.nanobot:NanobotAdapter"]
