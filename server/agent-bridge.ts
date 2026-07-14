import type { AgentEvent, ConversationContext } from "./engines/types.js";
import { getEngine } from "./engines/index.js";
import { supportsThinking } from "./engines/capabilities.js";
import { bus } from "./bus/queue.js";
import { insertMessage, getMessages } from "./db/index.js";
import { getUser } from "./db/users.js";
import { setSdkSession } from "./session-store.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ExecutionEnv } from "./db/users.js";

export type { AgentEvent };

const SLASH_HINT = `

## Slash 指令处理

当用户消息以 \`/skill-name\` 开头（比如 \`/translate hello\`、\`/code-review\`），视为用户**显式请求**调用该技能：
1. 立即加载该技能的完整说明（用你可用的任何文件读取工具读对应 SKILL.md，或调用专门的 Skill 工具——只用你工具列表里实际存在的那个）
2. 按技能说明处理 slash 后面的内容
3. 如果 slash 后面没东西，问用户希望用这个技能干什么

普通对话时按 description 自己判断要不要用技能。

## 工具调用规则（重要）

需要调用工具时，**直接调用，不要先输出"让我看看"、"我来检查一下"之类的解释性文本**。等工具返回后再回答用户。
`;

/**
 * 按 OpenClaw 约定加载分层 agent 配置：
 *   CLAUDE.md      — 项目指令（工作区根，兼容 Claude Code）
 *   .agentdock/AGENTS.md — agent 行为规则
 *   .agentdock/SOUL.md   — 人格设定
 *   .agentdock/MEMORY.md — 长期记忆
 */
function loadSystemPrompt(workspaceDir: string): string {
  const sources = [
    { path: resolve(workspaceDir, "CLAUDE.md"), heading: "# Project Instructions (CLAUDE.md)" },
    { path: resolve(workspaceDir, ".agentdock", "AGENTS.md"), heading: "# Agent Behavior (AGENTS.md)" },
    { path: resolve(workspaceDir, ".agentdock", "SOUL.md"), heading: "# Personality (SOUL.md)" },
    { path: resolve(workspaceDir, ".agentdock", "MEMORY.md"), heading: "# Long-term Memory (MEMORY.md)" },
  ];

  const sections: string[] = [];
  for (const s of sources) {
    if (existsSync(s.path)) {
      sections.push(s.heading);
      sections.push(readFileSync(s.path, "utf-8"));
    }
  }

  const base = sections.length > 0
    ? sections.join("\n\n")
    : "你是 Myclaw，一个有帮助的 AI 助手，可以使用文件和命令行工具。请用中文简洁直接地回答问题。";
  return base + SLASH_HINT;
}

function buildContext(
  conversationId: string,
  executionEnv: ExecutionEnv,
): ConversationContext {
  const rawHistory = getMessages(conversationId);
  const history: ConversationContext["history"] = [];
  const recent = rawHistory.slice(-20);
  for (const m of recent) {
    history.push({
      role: m.role,
      kind: m.kind,
      content: m.content,
      tool_name: m.tool_name,
      tool_ok: m.tool_ok === 1 ? true : m.tool_ok === 0 ? false : undefined,
    });
  }

  // skills 由各 SDK 原生处理：
  //  - Claude SDK: skills="all" + setting_sources=["user","project"]，自动发现 ~/.claude/skills/ 和 ${cwd}/.claude/skills/
  //  - DeepAgent: 通过 createDeepAgent({skills: [...]}) 显式传路径
  // Phase 7: 把 user.modelPreset 透传给 engine，RunnerBackedEngine.runnerConfig 据此解析 model/apiKey。
  const user = getUser(executionEnv.userId ?? "");
  return {
    history,
    systemPrompt: loadSystemPrompt(executionEnv.workspaceDir),
    workspaceDir: executionEnv.workspaceDir,
    isolationLevel: executionEnv.type,
    userName: executionEnv.userName,
    modelPreset: user?.modelPreset,
  };
}

function persistEvent(conversationId: string, event: AgentEvent): void {
  switch (event.type) {
    case "session_init":
      insertMessage({ conversation_id: conversationId, role: "system", content: "session_init", kind: "system" });
      if (event.sessionId) setSdkSession(conversationId, event.sessionId as string);
      break;
    case "assistant_final":
      if (event.content) {
        insertMessage({ conversation_id: conversationId, role: "assistant", content: event.content as string });
      }
      break;
    case "tool_call":
      insertMessage({
        conversation_id: conversationId,
        role: "assistant",
        content: "",
        kind: "tool_call",
        tool_name: event.name as string,
        tool_arguments: JSON.stringify(event.arguments),
      });
      break;
    case "tool_result": {
      const ok = event.ok as boolean;
      const result = typeof event.result === "string" ? event.result : JSON.stringify(event.result);
      insertMessage({
        conversation_id: conversationId,
        role: "user",
        content: "",
        kind: "tool_result",
        tool_name: "",
        tool_result: result.slice(0, 2000),
        tool_ok: ok,
      });
      break;
    }
  }
}

export async function* runAgent(
  conversationId: string,
  userMessage: string,
  engine: string = "claude-sdk",
  executionEnv: ExecutionEnv,
  options: { thinking?: boolean } = {},
): AsyncGenerator<AgentEvent> {
  const agent = getEngine(engine);
  const context = buildContext(conversationId, executionEnv);
  // 仅当引擎声明支持 thinking 时才传，避免给不支持的引擎传无效参数。
  context.thinking = (options.thinking ?? false) && supportsThinking(engine);
  // 注：DeepAgent 现已迁移到独立 Runner 容器（与 Claude SDK 同架构），
  //     不再需要 in-process sandbox 注入。

  // Engine decides isolation strategy based on isolationLevel
  // - container: Claude SDK uses Runner, DeepAgent uses SandboxBackend
  // - directory: Local execution
  for await (const event of agent.run(conversationId, userMessage, context)) {
    persistEvent(conversationId, event);
    // Phase 4: 同步广播到 MessageBus，让 REST/cron 等非 WS 入口也能订阅输出。
    // WS 入口同时直接 yield（保持原行为）；bus 是附加的旁路分发。
    bus.publishOutbound(conversationId, event);
    yield event;
  }
}
