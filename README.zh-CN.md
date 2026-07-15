# agentdock

> 可自部署的多租户 Agent 运行时。为多个用户安全地运行带工具的 AI Agent,引擎可插拔。

[English](README.md) · **中文**

> ⚠ **状态:实验性 / demo 阶段。** 四个引擎已端到端跑通(流式 + 思考 + 工具调用均已验证),但**尚未达到生产级** —— 请把它当作一个扎实的起点,而非成品平台。尚未针对不可信/恶意租户做安全审计,详见 [SECURITY.md](SECURITY.md)。

agentdock 是一个可自部署的运行时,让你能**安全地为多个用户**部署 AI Agent(具备 Bash、文件访问和工具能力)。每个用户拥有独立的容器和工作区;每个 Agent 引擎通过一层薄薄的 adapter 接入。可以把它理解为 **Agent 产品的自部署平台层** —— 就像 MinIO 之于对象存储、Keycloak 之于认证。你专注做产品,agentdock 负责处理多租户、隔离和引擎接入。

大多数 Agent 框架都假设你是笔记本上唯一可信的用户。一旦你想让多人共用一个带 Bash 和文件工具的 Agent,隔离就成了一个没人替你解决的难题 —— 这正是 agentdock 填补的空白。

## ✦ 三大支柱

```
▎多租户  Multi-tenant      每用户独立会话、工作区、配额
▎隔离    Isolation          per-user-per-engine 容器 + sandbox,安全跑 Bash/文件工具
▎多引擎  Pluggable engines  引擎可插拔,内置 4 引擎,加新引擎 ≈ 80 行 adapter
```

**内置引擎:** claude-sdk(基于 Claude Agent SDK)· deepagent(LangGraph + deepagents)· nanobot · openclaw-mini(TS 核心)

## ✦ 为什么需要它

2025–2026 年 Agent 框架井喷,每个都想成为"标准"。选一个就被锁定 —— 换引擎意味着重写会话、工具和 UI;几个一起跑又会因协议不兼容而无法共存。agentdock 加了一层**中立 adapter 层**:每个引擎实现一个约 80 行的 adapter,说同一套事件协议。换引擎、加引擎、多引擎并行,都不用动你的应用。

更难的是**规模化下的安全**:一个带工具的 Agent 是危险的 —— Bash、文件写入、网络,在多人共用宿主机时都是随时会越界的信任边界。agentdock 把每个"用户-引擎"对隔离在各自的容器里,带独立工作区,让一个用户的 Agent 读不到另一个用户的文件,也逃不出去。

## ✦ 架构

```
┌──────────────────────────────────────────────────────────────┐
│  浏览器  (单一聊天 UI,引擎切换,技能面板)                     │
└───────────────────────────┬──────────────────────────────────┘
                            │  WebSocket / REST
┌───────────────────────────▼──────────────────────────────────┐
│  agentdock server  (Express + WS)                             │
│   认证 · 会话 · 每用户工作区 · 会话存储                       │
│   引擎注册表 · 能力声明 · 消息总线                            │
└───────────────────────────┬──────────────────────────────────┘
                            │  RunnerAdapter 契约(每引擎一个)
┌───────────────────────────▼──────────────────────────────────┐
│  runner_core  (共享内核)                                      │
│   aiohttp SSE · 每会话 Agent 缓存 · 空闲清理                  │
│   切换工作区 · 签名复用 · 技能链接                            │
└───────────────────────────┬──────────────────────────────────┘
                            │  Docker(per-user-per-engine 容器)
        ┌───────────────────┼───────────────────┬──────────────┐
        ▼                   ▼                   ▼              ▼
   claude-sdk          deepagent            nanobot      openclaw-mini
   (Python SDK)      (LangGraph+deepagents)  (Python)     (TS, 经 bridge)
```

每个引擎有自己的镜像(`agent-runner-*`),`FROM` 共享的 `agentdock-runner-base`(内含 `runner_core`)。adapter 只需实现 `build_agent` / `run_turn` / `close_agent` / `options_signature` / `capabilities` —— 其余全部共享。

## ✦ 快速开始

```bash
git clone https://github.com/huajuan-labs/agentdock && cd agentdock
cp .env.example .env          # 填入你的 LLM API key
docker compose up -d          # 构建所有引擎镜像 + 启动服务
./demo.sh                     # 创建一个临时 demo 用户,打印登录信息
open http://localhost:3210    # 用 demo 凭证登录,选个引擎,开始聊天
```

就这些 —— 一条命令构建基础镜像、四个引擎镜像、协议代理和服务端。`demo.sh` 会注册一个临时用户并打印凭证;你也可以在 UI 里自己注册。随时切换引擎,观察流式输出 + 思考过程 + 工具调用。

> `docker compose up` 首次运行会构建约 5 个镜像(可能要几分钟)。后续启动复用预热池(每会话 <500ms)。

### 默认管理员账号

首次启动时,agentdock 会种入一个默认管理员账号,方便你立即登录:

```
name          : admin
password   : 123456
```

**在公网暴露前务必修改它。** 系统没有角色体系 —— 所有注册用户权限平等 —— 所以请把 `admin` 仅当作预置的首个账号,而非特权账号。通过 API 修改 password(需提供当前 password):

```bash
curl -X POST http://localhost:3210/api/auth/change-password \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-token>" \
  -d '{"currentpassword":"123456","newpassword":"your-new-password"}'
```

`<your-token>` 通过登录获取:`POST /api/auth/login`,body 为 `{"name":"admin","password":"123456"}`。新 password 至少 6 位。种入是幂等的 —— 若 `admin` 已存在则不动;若存在但无 password(老库),则恢复默认值。

## ✦ 三步接入一个引擎

这就是核心卖点 —— 接入一个新 Agent 内核是机械操作,不是重写。

```bash
# 1. 写一个 adapter(约 80 行),实现 RunnerAdapter
#    agent-runner-<your-engine>/adapters/your_engine.py
#    - build_agent():   从配置构造引擎的 client/agent
#    - run_turn():      跑一轮,把原生事件翻译成 emitter.emit_*
#    - close_agent():   释放资源
#    - options_signature():  用于 Agent 实例复用的签名 tuple
#    - capabilities:    { streaming, thinking, tools, image_gen, max_turns }
```

```dockerfile
# 2. 一个 5 行的 Dockerfile,FROM 共享基础镜像
FROM agentdock-runner-base:latest
RUN pip install <your-engine-sdk>
COPY agent-runner-<your-engine>/adapters /app/adapters
CMD ["adapters.your_engine:YourAdapter"]
```

```ts
// 3. 在 4 处注册(每处一行)
//    server/runner/manager.ts   RUNNER_IMAGES["your-engine"] = "agentdock-agent-runner-<your-engine>:latest"
//    server/engines/capabilities.ts   "your-engine": { ... }
//    server/engines/tools.ts          "your-engine": [ ... ]
//    server/engines/index.ts          register(new YourEngine())
```

完成。你的引擎现在和四个内置引擎一样,走同一套 UI、会话、隔离。非 Python 引擎(如 openclaw-mini,它是 TS)遵循同样的模式,通过一个小的 bridge 脚本 + `SubprocessBridgeAdapter` 接入 —— 见 `agent-runner-openclaw-mini/`。

## ✦ 隔离模型

- **Per-user-per-engine 容器**:每个(用户,引擎)对跑在各自的 Docker 容器里,按需创建、预热池化。
- **私有工作区**:每个用户有 `workspace/users/<userId>/`,bind 挂载为 `/workspace` —— 一个用户的 Agent 读不到另一个用户的文件。
- **降权运行**:runner 容器以非 root 的 `runner` 用户运行(经 `setpriv`);宿主工作区在 entrypoint 处 `chmod 777` 后移交。
- **资源上限**:每个 runner 默认限制 512MB 内存 / 0.5 CPU(可配置)。

⚠ **已知限制见 [SECURITY.md](SECURITY.md)。** agentdock 面向可信/多租户自部署做了加固,**尚未针对不可信/恶意租户审计**。Docker socket 挂载是已知信任边界 —— 公网暴露前请先读安全文档。

## ✦ 项目结构

```
agentdock/
  server/                  # TS 服务端:WS/REST,会话,认证,引擎注册表,消息总线
    engines/               # 每引擎一个文件(薄,继承 RunnerBackedEngine)
    runner/manager.ts      # runner 容器池,预热池,切换工作区
  runner-core/             # 共享 Python 内核(runner_core),打入基础镜像
    runner_core/           # base.py (RunnerAdapter ABC) · emitter.py · server.py · config.py · skills.py
  agent-runner*/           # 每引擎一个:Dockerfile + adapters/<engine>.py
  agent-runner-openclaw-mini/  # TS 引擎示例:bridge.js + SubprocessBridgeAdapter
  web/build/index.html     # 单文件聊天 UI(引擎切换,思考,工具卡片)
  litellm-proxy.js         # 可选的 anthropic→openai 协议代理,供 claude-sdk 引擎使用
```

## ✦ 内置第三方软件

agentdock 打包或依赖以下 MIT 协议项目(其 LICENSE 文件在仓库内保留):

| 组件 | 协议 | 路径 |
|---|---|---|
| [nanobot](https://github.com/HKUDS/nanobot) | MIT © Xubin Ren & contributors | `agent-runner-nanobot/nanobot-src/`(pip 包名 `nanobot-ai`) |
| [openclaw-mini](https://github.com/voocel/openclaw-mini) | MIT © voocel | 构建时 clone 进 runner 镜像 |

claude-sdk 引擎使用 [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-python);deepagent 引擎使用 [deepagents](https://github.com/langchain-ai/deepagents) + LangGraph。

## ✦ 状态

当前状态见本 README 顶部的横幅说明。欢迎贡献 —— 尤其是新的引擎 adapter,这是验证抽象层最好的方式。

## ✦ 协议

MIT —— 见 [LICENSE](LICENSE)。
