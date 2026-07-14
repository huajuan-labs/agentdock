# OpenClaw-Mini 引擎接入评估报告

## 一、接入状态总览

### 1.1 已完成项

| 层级 | 文件 | 状态 | 说明 |
|------|------|------|------|
| 引擎定义 | `server/engines/openclaw-mini.ts` | ✅ | 继承 RunnerBackedEngine，声明 type/label |
| 引擎注册 | `server/engines/index.ts` | ✅ | 已注册到引擎列表 |
| 能力声明 | `server/engines/capabilities.ts` | ✅ | streaming/thinking/tools 均为 true |
| 工具声明 | `server/engines/tools.ts` | ✅ | 声明 ["Read", "Write", "Edit", "Bash", "Glob", "Grep"] |
| Runner 映射 | `server/runner/manager.ts` | ✅ | RUNNER_IMAGES 配置完成 |
| Docker 构建 | `docker-compose.yml` | ✅ | 构建服务已配置 |
| 容器镜像 | `agent-runner-openclaw-mini/Dockerfile` | ✅ | 从 GitHub clone 源码并构建 |
| Python 适配 | `agent-runner-openclaw-mini/adapters/openclaw.py` | ✅ | RunnerAdapter 实现完整 |
| 事件桥接 | `agent-runner-openclaw-mini/bridge.js` | ✅ | NDJSON 协议翻译完成 |
| UI 集成 | `web/build/index.html` | ✅ | 引擎选择器已添加 |
| E2E 测试 | `test-ws-e2e.cjs` | ✅ | 包含 openclaw-mini 测试用例 |

### 1.2 结论

**OpenClaw-Mini 的接入在代码层面已基本完整**，可以通过 E2E 测试验证基础消息流功能。

---

## 二、工具系统架构分析

### 2.1 两种工具管理模式

agentdock 中存在两种截然不同的引擎工具管理模式：

| 模式 | 代表引擎 | 核心特征 | allowedTools 作用 |
|------|---------|---------|------------------|
| **白名单模式** | claude-sdk | SDK 需要显式配置工具白名单 | ✅ 必须传递，用于 SDK 初始化 |
| **自包含模式** | nanobot / deepagent / openclaw-mini | 引擎自带工具系统，自行管理 | ❌ 无需传递，仅作声明性元数据 |

### 2.2 各引擎实际行为验证

| 引擎 | adapter 是否读取 allowedTools | 是否传递给底层 SDK | 工具系统 |
|------|-------------------------------|-------------------|---------|
| **claude-sdk** | ✅ `opts.get("allowedTools")` | ✅ `ClaudeAgentOptions(allowed_tools=...)` | SDK 内置，白名单控制 |
| **deepagent** | ❌ 未读取 | ❌ 未传递 | deepagents 内置，自动启用 |
| **nanobot** | ❌ 未读取 | ❌ 未传递 | nanobot 自有工具系统 |
| **openclaw-mini** | ❌ 未读取 | ❌ 未传递 | **openclaw-mini 技能系统（当前关闭）** |

### 2.3 ENGINE_TOOLS 注册表的实际用途

```
ENGINE_TOOLS 主要作用：
├── 容器复用签名（runnerConfigSignature）—— 工具列表一般不变，影响有限
├── streamOptions 注入 —— 仅 claude-sdk 真正使用
├── UI 展示 —— 声明性元数据，可选
└── 能力标识 —— 已有 capabilities.tools 替代
```

**结论**：ENGINE_TOOLS 对自包含模式引擎**主要是声明性元数据**，不参与运行时控制。

---

## 三、实际问题定位

### 3.1 问题核心

**不是 allowedTools 传递 bug，而是 bridge.js 中 enableSkills=false 导致 openclaw-mini 自身工具系统被禁用。**

```javascript
// agent-runner-openclaw-mini/bridge.js (L89-L92)
agentCfg.enableMemory = false;   // agentdock 自有 transcript/memory，不需要二次落盘
agentCfg.enableContext = false;  // agentdock 已注入 systemPrompt，不读 .openclaw-mini/context
agentCfg.enableSkills = false;   // agentdock 用 runner_core.skills 管理技能  ← 问题所在
agentCfg.enableHeartbeat = false;
```

### 3.2 问题影响

```
当前状态：
enableSkills = false → openclaw-mini 技能系统关闭 → LLM 无法调用任何工具

预期状态：
enableSkills = true → openclaw-mini 使用自身工具系统 → LLM 可调用工具 → 
                       工具调用事件通过 bridge.js 翻译为 agentdock 协议 → UI 展示
```

### 3.3 为什么不需要 agentdock 接管工具调用

openclaw-mini 的工具调用是完整闭环：

1. **openclaw-mini Agent** 发起 `tool_execution_start` 事件
2. **bridge.js** 翻译为 `tool_call` 事件传给 agentdock
3. **openclaw-mini Agent** 自行执行工具，返回 `tool_execution_end` 事件
4. **bridge.js** 翻译为 `tool_result` 事件传给 agentdock

**无需 agentdock 介入工具执行，事件翻译已经完成。**

---

## 四、修复建议

### 4.1 核心修复

**将 `enableSkills` 从 `false` 改为 `true`**：

```javascript
// agent-runner-openclaw-mini/bridge.js
agentCfg.enableSkills = true;   // 开启 openclaw-mini 自身技能系统
```

### 4.2 可选优化

| 优化项 | 说明 | 优先级 |
|--------|------|--------|
| 移除 ENGINE_TOOLS 声明 | 自包含引擎不需要，避免误导 | 低 |
| 验证工具调用事件兼容性 | 确认 tool_execution_start/end 与 agentdock 协议完全匹配 | 中 |
| UI 显示实际可用工具 | 从运行时能力推断，而非静态声明 | 低 |

---

## 五、待验证项

### 5.1 工具调用事件兼容性

**开启 enableSkills 后，需要验证：**

1. openclaw-mini 发起的 `tool_execution_start` 事件是否能被 bridge.js 正确翻译为 `tool_call`
2. openclaw-mini 返回的 `tool_execution_end` 事件是否能被正确翻译为 `tool_result`
3. 工具执行结果是否包含完整的输出内容
4. 工具调用失败时的错误处理是否正确

### 5.2 验证方法

通过 E2E 测试发送需要工具调用的指令：

```javascript
// 测试用例示例
ws.send(JSON.stringify({ type: "user_message", content: "读取当前目录下的 README.md 文件" }));
```

验证以下事件序列是否完整：
1. `tool_call` — Agent 发起工具调用
2. `tool_result` — 工具执行结果
3. `assistant_final` — Agent 总结回答

---

## 六、引擎工具管理模式对比

| 维度 | claude-sdk | deepagent | nanobot | openclaw-mini |
|------|-----------|-----------|---------|---------------|
| **模式** | 白名单模式 | 自包含模式 | 自包含模式 | 自包含模式（需开启） |
| **allowedTools 必需** | ✅ | ❌ | ❌ | ❌ |
| **工具系统位置** | SDK 内部 | deepagents 内置 | nanobot 自有 | openclaw-mini 技能系统 |
| **工具调用闭环** | SDK 内部完成 | 引擎内部完成 | 引擎内部完成 | **当前未启用** |
| **事件翻译** | adapter 完成 | adapter 完成 | adapter 完成 | bridge.js 完成 |
| **ENGINE_TOOLS 作用** | 运行时配置 | 声明性元数据 | 声明性元数据 | 声明性元数据 |

---

## 七、总结

1. **OpenClaw-Mini 接入已基本完整**，基础消息流功能可通过 E2E 测试验证
2. **之前的"allowedTools 传递 bug"判断不准确**——这不是 bug，而是对架构模式的误解
3. **真正的问题是 enableSkills=false**，导致 openclaw-mini 自身工具系统被禁用
4. **修复方案简单**：将 `enableSkills` 从 `false` 改为 `true`
5. **待验证**：开启后工具调用事件的兼容性

**建议下一步**：修改 bridge.js 开启 enableSkills，然后通过 E2E 测试验证工具调用功能。