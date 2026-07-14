# DeepAgent Runner — FROM agentdock-runner-base
# 构建上下文为项目根（docker-compose build context: .）
FROM agentdock-runner-base:latest

# 该引擎特有依赖
RUN pip install --no-cache-dir deepagents langchain-openai

# 引擎 adapter
COPY agent-runner-deepagent/adapters /app/adapters

WORKDIR /app
CMD ["adapters.deepagent:DeepAgentAdapter"]
