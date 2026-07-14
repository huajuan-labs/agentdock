#!/usr/bin/env node
/**
 * openclaw-mini 事件桥 —— Python adapter 通过 spawn 调起本脚本。
 *
 * openclaw-mini 未发布 npm，build 产物在 /opt/openclaw-mini/dist，用绝对路径 import。
 * 用 Agent 类（subscribe 监听 MiniAgentEvent + run(sessionKey, prompt)）。
 *
 * 事件类型（源码 src/agent-events.ts MiniAgentEvent 联合）:
 *   message_delta {delta} / thinking_delta {delta}
 *   tool_execution_start {toolCallId,toolName,args} / tool_execution_end {toolCallId,toolName,result,isError}
 *   agent_end {messages} / agent_error {error}
 *
 * ndjson 协议（stdout）:
 *   {"type":"session_init","sessionId":"..."}
 *   {"type":"message_delta","delta":"..."} / {"type":"thinking_delta","delta":"..."}
 *   {"type":"tool_call","name":"...","id":"...","args":{...}}
 *   {"type":"tool_result","ok":bool,"result":"...","id":"..."}
 *   {"type":"final","content":"..."} | {"type":"error","message":"..."}
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const OCM_DIR = process.env.OPENCLAW_MINI_DIR || "/opt/openclaw-mini";
const { Agent } = await import(pathToFileURL(resolve(OCM_DIR, "dist/src/index.js")).href);

/**
 * 非标准 OpenAI 兼容端点会拒绝 `role:"developer"`（422:
 * "Input should be 'user','assistant','system','function' or 'tool'"）。
 * pi-ai 的 detectCompat 仅对已知 host(cerebras/xai/mistral/deepseek…) 关闭
 * supportsDeveloperRole，自建/第三方代理 host 不在其列，故默认开启→发了 developer role。
 * 这里显式给 modelDef.compat.supportsDeveloperRole=false，强制用 system role。
 */
const LLM_PROXY_COMPAT = {
  supportsStore: false,            // 代理不支持 store 字段，关掉更干净
  supportsDeveloperRole: false,    // 核心：让 systemPrompt 用 system 而非 developer role
  supportsReasoningEffort: false,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",    // 走 max_tokens（OpenAI 标准），不走 max_completion_tokens
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  thinkingFormat: "openai",
};

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function start(cfg) {
  const { session, prompt, workspace, model, apiKey, baseUrl, systemPrompt } = cfg;
  try {
    const agentCfg = {
      provider: "openai", // OpenAI 兼容端点
      agentId: session || "main",
      workspaceDir: workspace || process.cwd(),
    };
    if (model) agentCfg.model = model;
    if (apiKey) agentCfg.apiKey = apiKey;
    if (baseUrl) {
      agentCfg.baseUrl = baseUrl;
      // 代理 host 不在 pi-ai 已知列表，显式注入 compat 关掉 developer role / store 等
      // 不被代理支持的字段（否则 422）。buildModelDef 会把 modelDef 透传给 streamSimple。
      agentCfg.modelDef = {
        id: model,
        name: model,
        api: "openai-completions",
        provider: "openai",
        baseUrl,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8192,
        compat: LLM_PROXY_COMPAT,
      };
    }
    if (systemPrompt) agentCfg.systemPrompt = systemPrompt;

    // agentdock 把 runner 降权到非 root 的 runner 用户跑，/app 镜像层只读。
    // openclaw-mini 的 MemoryManager 默认写到 ./<workspaceDir>/.openclaw-mini/memory，
    // 但 heartbeat/skills 等子系统也往 workspaceDir 解析出的相对路径写。
    // 这里把 memoryDir 落到可写的 workspace 内，并关掉非必需子系统，避免 EACCES。
    const wsDir = agentCfg.workspaceDir;
    if (wsDir) {
      // 把所有写盘子系统都落到可写的 workspace 内（容器里 /app 只读、runner 用户无权写）
      agentCfg.memoryDir = resolve(wsDir, ".openclaw-mini", "memory");
      agentCfg.sessionDir = resolve(wsDir, ".openclaw-mini", "sessions");
    }
    agentCfg.enableMemory = false;   // agentdock 自有 transcript/memory，不需要 openclaw-mini 二次落盘
    agentCfg.enableContext = false;  // agentdock 已注入 systemPrompt，不读 .openclaw-mini/context
    agentCfg.enableSkills = false;   // agentdock 用 runner_core.skills 管理技能
    agentCfg.enableHeartbeat = false;
    agentCfg.maxTurns = agentCfg.maxTurns ?? 30;
    agentCfg.contextTokens = agentCfg.contextTokens ?? 100_000;

    const agent = new Agent(agentCfg);

    let fullText = "";

    const unsubscribe = agent.subscribe((event) => {
      try {
        switch (event.type) {
          case "message_delta":
            fullText += event.delta || "";
            send({ type: "message_delta", delta: event.delta || "" });
            break;
          case "thinking_delta":
            send({ type: "thinking_delta", delta: event.delta || "" });
            break;
          case "tool_execution_start":
            send({
              type: "tool_call",
              name: event.toolName || "unknown",
              id: event.toolCallId || `tool-${Date.now()}`,
              args: event.args ?? {},
            });
            break;
          case "tool_execution_end":
            send({
              type: "tool_result",
              ok: !event.isError,
              result: event.result || "",
              id: event.toolCallId || "",
            });
            break;
          case "agent_error":
            send({ type: "error", message: event.error || "openclaw agent error" });
            break;
          default:
            break;
        }
      } catch {}
    });

    send({ type: "session_init", sessionId: session });

    const result = await agent.run(session || "main", prompt);
    unsubscribe();
    send({ type: "final", content: fullText, turns: result?.turns, toolCalls: result?.toolCalls });
  } catch (err) {
    send({ type: "error", message: err?.message || String(err) });
  }
}

let activeRun = null; // 正在执行的 start() Promise；stdin EOF 时不能强杀它

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cfg;
  try {
    cfg = JSON.parse(line);
  } catch {
    send({ type: "error", message: "invalid json on stdin" });
    return;
  }
  if (cfg.op === "start") {
    // adapter 写完配置就 EOF stdin，但 start()（含 agent.run() 的 LLM 调用）仍在执行。
    // 不能在 stdin close 时 process.exit，否则 run() 被打断、final 事件来不及发出。
    activeRun = start(cfg).catch((e) => send({ type: "error", message: String(e) }));
  }
});
rl.on("close", async () => {
  // stdin EOF：等当前 run 跑完再退，避免杀死进行中的 LLM 流。
  if (activeRun) await activeRun;
  process.exit(0);
});
