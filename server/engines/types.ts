import type { Sandbox } from "../sandbox/types.js";

export interface AgentEvent {
  type: "session_init" | "assistant_chunk" | "assistant_thinking_chunk" | "assistant_final" | "tool_call" | "tool_result" | "error" | "done";
  [key: string]: unknown;
}

export interface ConversationContext {
  history: Array<{
    role: string;
    kind: string;
    content: string;
    tool_name?: string;
    tool_ok?: boolean;
  }>;
  systemPrompt: string;
  workspaceDir: string;
  isolationLevel: "directory" | "container" | "wasm";
  sandbox?: Sandbox;  // For container isolation, provides safe exec/file ops
  userName?: string;
  thinking?: boolean;  // 用户开启的"思考态"开关，模型支持时启用并把推理过程作为 assistant_thinking_chunk 发回
  modelPreset?: string;  // Phase 7: per-user 模型预设，RunnerBackedEngine 据此解析 model/apiKey/baseUrl
}

export type EngineAdapterType = "sdk" | "http" | "subprocess" | "python" | "binary";

export interface EngineCapabilities {
  streaming: boolean;
  thinking: boolean;
  tools: boolean;
  imageGen: boolean;
  maxTurns: number;
}

export interface AgentEngine {
  readonly type: string;
  readonly label: string;
  readonly adapter: EngineAdapterType;
  readonly capabilities: EngineCapabilities;
  run(
    conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent>;
}
