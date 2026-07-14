import { spawn, type ChildProcess } from "node:child_process";
import type { AgentEngine, AgentEvent, ConversationContext, EngineAdapterType } from "./types.js";

interface SubprocessEngineConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  protocol?: "jsonl" | "raw";
}

export class SubprocessEngine implements AgentEngine {
  readonly adapter: EngineAdapterType = "subprocess" as EngineAdapterType;
  readonly capabilities = {
    streaming: true, thinking: false, tools: false, imageGen: false, maxTurns: 1,
  };
  readonly type: string;
  readonly label: string;
  protected config: SubprocessEngineConfig;

  constructor(type: string, label: string, config: SubprocessEngineConfig) {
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

      const proc = spawn(this.config.command, this.config.args ?? [], {
        cwd: context.workspaceDir,
        env: { ...process.env, ...this.config.env },
        stdio: ["pipe", "pipe", "pipe"],
      });

      // Send input
      const input = JSON.stringify({
        message: userMessage,
        history: context.history,
        system_prompt: context.systemPrompt,
        workspace: context.workspaceDir,
      });
      proc.stdin.write(input + "\n");
      proc.stdin.end();

      yield* this.readOutput(proc);
    } catch (err: any) {
      yield { type: "error", message: err.message ?? String(err) } as AgentEvent;
    }
  }

  protected async *readOutput(proc: ChildProcess): AsyncGenerator<AgentEvent> {
    const protocol = this.config.protocol ?? "jsonl";

    if (protocol === "jsonl") {
      yield* this.readJsonl(proc);
    } else {
      yield* this.readRaw(proc);
    }
  }

  private async *readJsonl(proc: ChildProcess): AsyncGenerator<AgentEvent> {
    let buffer = "";

    for await (const chunk of proc.stdout!) {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const event = JSON.parse(trimmed);
          yield* this.translateEvent(event);
        } catch {
          // Skip unparseable lines
        }
      }
    }

    // Process remaining buffer
    if (buffer.trim()) {
      try {
        const event = JSON.parse(buffer.trim());
        yield* this.translateEvent(event);
      } catch {}
    }
  }

  private async *readRaw(proc: ChildProcess): AsyncGenerator<AgentEvent> {
    let output = "";
    for await (const chunk of proc.stdout!) {
      output += chunk.toString();
    }

    // Try to parse as JSON first
    try {
      const event = JSON.parse(output);
      yield* this.translateEvent(event);
      return;
    } catch {}

    // Otherwise emit as text
    if (output.trim()) {
      yield { type: "assistant_final", content: output } as AgentEvent;
    }
  }

  protected async *translateEvent(data: any): AsyncGenerator<AgentEvent> {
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

export class PythonEngine extends SubprocessEngine {
  override readonly adapter: EngineAdapterType = "python" as EngineAdapterType;

  constructor(
    type: string,
    label: string,
    config: { script: string; venv?: string; args?: string[]; env?: Record<string, string> }
  ) {
    const pythonBin = config.venv ? `${config.venv}/bin/python` : "python3";
    super(type, label, {
      command: pythonBin,
      args: [config.script, ...(config.args ?? [])],
      env: config.env,
    });
  }
}

export class BinaryEngine extends SubprocessEngine {
  override readonly adapter: EngineAdapterType = "binary" as EngineAdapterType;

  constructor(
    type: string,
    label: string,
    config: { path: string; args?: string[]; env?: Record<string, string> }
  ) {
    super(type, label, {
      command: config.path,
      args: config.args,
      env: config.env,
    });
  }
}
