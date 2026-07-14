import type { AgentEngine, AgentEvent, ConversationContext } from "./types.js";

interface HttpEngineConfig {
  url: string;
  headers?: Record<string, string>;
  modelField?: string;
}

export class HttpEngine implements AgentEngine {
  readonly adapter = "http" as const;
  readonly capabilities = {
    streaming: true, thinking: false, tools: false, imageGen: false, maxTurns: 1,
  };
  readonly type: string;
  readonly label: string;
  private config: HttpEngineConfig;

  constructor(type: string, label: string, config: HttpEngineConfig) {
    this.type = type;
    this.label = label;
    this.config = config;
  }

  async *run(
    _conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent> {
    try {
      yield { type: "session_init", engine: this.type } as AgentEvent;

      const body: Record<string, unknown> = {
        message: userMessage,
        history: context.history,
        system_prompt: context.systemPrompt,
        workspace: context.workspaceDir,
      };
      if (this.config.modelField) {
        body.model = this.config.modelField;
      }

      const res = await fetch(this.config.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...this.config.headers,
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const text = await res.text();
        yield { type: "error", message: `HTTP ${res.status}: ${text}` } as AgentEvent;
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";

      if (contentType.includes("text/event-stream")) {
        yield* this.handleSSE(res);
      } else {
        const data = await res.json();
        yield* this.translateResponse(data);
      }
    } catch (err: any) {
      yield { type: "error", message: err.message ?? String(err) } as AgentEvent;
    }
  }

  private async *handleSSE(res: Response): AsyncGenerator<AgentEvent> {
    const reader = res.body?.getReader();
    if (!reader) return;

    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const payload = line.slice(6).trim();
        if (!payload) continue;
        try {
          const event = JSON.parse(payload);
          yield* this.translateResponse(event);
        } catch {}
      }
    }
  }

  private async *translateResponse(data: any): AsyncGenerator<AgentEvent> {
    if (data.type === "assistant_chunk" || data.type === "token") {
      yield { type: "assistant_chunk", content: data.content ?? data.token ?? "" } as AgentEvent;
    } else if (data.type === "tool_call") {
      yield { type: "tool_call", name: data.name, requestId: data.id ?? "", arguments: data.arguments ?? {} } as AgentEvent;
    } else if (data.type === "tool_result") {
      yield { type: "tool_result", ok: data.ok ?? true, result: data.result ?? "", requestId: data.tool_use_id ?? "" } as AgentEvent;
    } else if (data.type === "assistant_final" || data.type === "done" || data.type === "message_end") {
      yield { type: "assistant_final", content: data.content ?? "" } as AgentEvent;
    } else if (data.type === "error") {
      yield { type: "error", message: data.message ?? String(data) } as AgentEvent;
    } else if (typeof data.content === "string") {
      yield { type: "assistant_final", content: data.content } as AgentEvent;
    }
  }
}
