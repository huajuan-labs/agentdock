# Hermes Runner — FROM agentdock-runner-base
# 构建上下文为项目根（docker-compose build context: .）
FROM agentdock-runner-base:latest

# 该引擎特有依赖：hermes-agent（AIAgent 库模式，含 TUI bundle）
RUN pip install --no-cache-dir hermes-agent

# 引擎 adapter
COPY agent-runner-hermes/adapters /app/adapters

WORKDIR /app
CMD ["adapters.hermes:HermesAdapter"]
