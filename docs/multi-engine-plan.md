# Myclaw — 多引擎 Agent 系统

## Context

Myclaw 目前只支持 Claude Agent SDK 一个引擎。需要同时支持多个 agent 引擎，新建会话时可以选择使用哪个引擎。第二个引擎使用 LangChain DeepAgent SDK（`deepagents` npm 包）。会话列表统一管理，每个会话用 tag 标识所用引擎。

## 架构设计

### Engine 接口抽象

定义统一的 `AgentEngine` 接口，所有引擎适配器实现此接口：

```typescript
// server/engines/types.ts
export type EngineType = "claude-sdk" | "deepagent";

export interface AgentEvent {
  type: "session_init" | "assistant_chunk" | "assistant_final" | "tool_call" | "tool_result" | "error";
  [key: string]: unknown;
}

export interface AgentEngine {
  readonly type: EngineType;
  run(conversationId: string, userMessage: string): AsyncGenerator<AgentEvent>;
}
```

### 两个引擎实现

1. **`ClaudeSdkEngine`** (`server/engines/claude-sdk.ts`)
   - 从现有 `agent-bridge.ts` 提取逻辑
   - 使用 `@anthropic-ai/claude-agent-sdk` 的 `query()`
   - 配置：`ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL`
   - 流式：`includePartialMessages: true` → `assistant_chunk`
   - 工具：SDK 内置，通过 `allowedTools` 白名单

2. **`DeepAgentEngine`** (`server/engines/deepagent.ts`)
   - 使用 `deepagents` 的 `createDeepAgent()`
   - 配置：`model: "openai:LongCat-Flash-Chat"` + OpenAI base URL 指向 longcat
   - 流式：LangGraph `agent.stream()` → 翻译为 `AgentEvent`
   - 工具：DeepAgent 内置（filesystem, shell, planning 等）

### 引擎注册表

```typescript
// server/engines/index.ts
const engines: Record<EngineType, AgentEngine> = {
  "claude-sdk": new ClaudeSdkEngine(),
  "deepagent": new DeepAgentEngine(),
};

export function getEngine(type: EngineType): AgentEngine { return engines[type]; }
export function listEngines(): { type: EngineType; label: string }[] { ... }
```

## 数据库变更

### conversations 表增加 engine 列

```sql
ALTER TABLE conversations ADD COLUMN engine TEXT NOT NULL DEFAULT 'claude-sdk';
```

- 新建会话时写入选择的引擎类型
- 恢复旧会话时从 DB 读取引擎类型
- `sdk_session_id` 保留（Claude SDK 仍需要），DeepAgent 引擎可忽略

### 新增 API 端点

- `GET /api/engines` — 返回可用引擎列表 `[{type, label}]`

## WebSocket 协议变更

### init 消息增加 engine 字段

```json
{ "type": "init", "engine": "deepagent" }        // 新建会话，指定引擎
{ "type": "init", "conversationId": "xxx" }       // 恢复旧会话，引擎从 DB 读取
```

- 不指定 `engine` 时默认 `"claude-sdk"`
- 恢复旧会话时忽略 `engine` 参数，使用 DB 中存储的值

### session_init 响应增加 engine 字段

```json
{ "type": "session_init", "conversationId": "xxx", "engine": "deepagent" }
```

## 前端变更

### 新建会话时选择引擎

- `+ New` 按钮改为下拉菜单，显示引擎选项
- 选项：`Claude Agent SDK` / `DeepAgent`
- 选择后创建新会话，init 消息带 `engine` 字段

### 会话列表显示引擎 tag

- 每个会话项旁显示小标签，如 `[claude-sdk]` / `[deepagent]`
- 用不同颜色区分

## 文件变更清单

| 文件 | 操作 | 说明 |
|------|------|------|
| `server/engines/types.ts` | 新建 | EngineType、AgentEvent、AgentEngine 接口 |
| `server/engines/claude-sdk.ts` | 新建 | 从 agent-bridge.ts 提取的 Claude SDK 适配器 |
| `server/engines/deepagent.ts` | 新建 | DeepAgent SDK 适配器 |
| `server/engines/index.ts` | 新建 | 引擎注册表 + getEngine/listEngines |
| `server/agent-bridge.ts` | 重写 | 改为 thin wrapper，委托给对应引擎 |
| `server/ws-handler.ts` | 修改 | init 消息处理 engine 字段，user_message 传引擎 |
| `server/session-store.ts` | 修改 | createSession 接受 engine 参数 |
| `server/db/index.ts` | 修改 | conversations 表加 engine 列，createConversation 接受 engine |
| `server/index.ts` | 修改 | 添加 GET /api/engines 端点 |
| `server/config.ts` | 修改 | 添加 DeepAgent 相关配置项 |
| `web/build/index.html` | 修改 | 引擎选择器 + 会话引擎标签 |
| `package.json` | 修改 | 添加 deepagents 及相关依赖 |
| `.env` | 修改 | 添加 OPENAI_BASE_URL（DeepAgent 用，与 longcat 共享 key） |

## 实施步骤

### Step 1: 后端引擎抽象
1. 创建 `server/engines/types.ts`
2. 将 `agent-bridge.ts` 重构为 `server/engines/claude-sdk.ts`
3. 创建 `server/engines/index.ts` 注册表
4. 更新 `agent-bridge.ts` 为 thin wrapper

### Step 2: DeepAgent 引擎
1. 安装 `deepagents` + `@langchain/openai` 依赖
2. 实现 `server/engines/deepagent.ts`
3. 流式翻译：DeepAgent stream events → AgentEvent
4. 配置：使用 longcat OpenAI 端点 + 共享 API Key

### Step 3: DB + Session 变更
1. conversations 表加 engine 列
2. createSession / createConversation 接受 engine
3. 恢复会话时读取 engine

### Step 4: WS + API 变更
1. ws-handler init 消息处理 engine
2. GET /api/engines 端点
3. session_init 响应带 engine

### Step 5: 前端
1. 引擎选择器（新建会话时）
2. 会话列表引擎标签
3. 切换会话时恢复引擎信息

### Step 6: Docker + 测试
1. 更新 Dockerfile / docker-compose.yml
2. 端到端测试两个引擎

## 验证方式

1. 新建 Claude SDK 引擎会话 → 发消息 → 确认流式输出 + 工具调用
2. 新建 DeepAgent 引擎会话 → 发消息 → 确认流式输出 + 工具调用
3. 切换旧会话 → 确认正确使用对应引擎
4. 会话列表显示引擎标签
5. Docker 构建运行正常

## 当前系统状态

### 已实现功能
- Claude Agent SDK 引擎（流式 + 工具调用）
- WebSocket 流式推送
- SQLite 会话存储（conversations + messages 表）
- 认证：`ANTHROPIC_AUTH_TOKEN` 直连 longcat Anthropic 端点
- 会话管理：新建/切换/历史加载
- 折叠式工具调用卡片显示
- thinking 动画指示器
- Docker 容器化部署

### 关键配置
- 模型：LongCat-Flash-Chat
- Anthropic 端点：https://api.longcat.chat/anthropic
- OpenAI 端点：https://api.longcat.chat/openai
- API Key：ak_1Xi8lM72z5Di0F526S8RN2sW37q6d（两个端点共用）
- Claude Code 版本：2.1.142
