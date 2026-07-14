import { config } from "../config.js";
import type { AgentEngine, AgentEvent, ConversationContext } from "./types.js";
import type { RunnerConfig } from "../runner/index.js";
import { RunnerBackedEngine } from "./runner-backed.js";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/**
 * Claude SDK Engine — 通过独立 Runner 容器执行（优先）；Runner 不可用时 fallback 到本地执行。
 * 公共 Runner 骨架在 RunnerBackedEngine，这里只保留本地 fallback 与 Runner 配置。
 */
export class ClaudeSdkEngine extends RunnerBackedEngine implements AgentEngine {
  readonly type = "claude-sdk";
  readonly label = "Claude Agent SDK";

  protected runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig {
    return this.baseRunnerConfig(ctx, convId, "claude-sdk", {
      apiKey: config.anthropicApiKey,
      baseUrl: config.anthropicBaseUrl,
    });
  }

  /** claude-sdk 走 Runner 时多带 maxTurns（与旧实现一致）。 */
  protected streamOptions(ctx: ConversationContext): Record<string, unknown> {
    return {
      model: config.model,
      maxTurns: config.maxTurns,
      systemPrompt: ctx.systemPrompt,
    };
  }

  async *run(
    conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent> {
    // 优先尝试通过 Runner 容器执行
    if (context.isolationLevel === "container") {
      try {
        yield* this.runViaRunner(conversationId, userMessage, context);
        return;
      } catch (err: any) {
        console.warn(`[ClaudeSdk] Runner failed, falling back to local: ${err.message}`);
        yield { type: "error", message: `Runner启动失败，切换到本地模式: ${err.message}` };
      }
    }

    // Fallback: 本地执行
    yield* this.runLocal(conversationId, userMessage, context);
  }

  /**
   * 本地执行（fallback 模式）
   */
  private async *runLocal(
    _conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent> {
    const prompt = this.buildSeededPrompt(context, userMessage);

    const options: Options = {
      model: config.model,
      cwd: context.workspaceDir,
      permissionMode: config.permissionMode,
      allowDangerouslySkipPermissions: true,
      tools: config.allowedTools,
      maxTurns: config.maxTurns,
      includePartialMessages: true,
      systemPrompt: context.systemPrompt,
      env: {
        ANTHROPIC_AUTH_TOKEN: config.anthropicApiKey,
        ANTHROPIC_BASE_URL: config.anthropicBaseUrl,
        ANTHROPIC_MODEL: config.model,
        ANTHROPIC_SMALL_FAST_MODEL: config.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: config.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: config.model,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "6000",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    };

    let sessionInitSent = false;
    let fullText = "";

    try {
      const q = query({ prompt, options });
      for await (const msg of q) {
        const event = translateMessage(msg);
        if (!event) continue;

        if (event.type === "session_init") {
          if (sessionInitSent) continue;
          sessionInitSent = true;
        }

        if (event.type === "assistant_chunk") {
          fullText += event.content || "";
        } else if (event.type === "assistant_final") {
          fullText += event.content || "";
          continue; // 不直接 yield；结尾统一发完整 fullText
        }

        yield event;
      }

      if (fullText) {
        yield { type: "assistant_final", content: fullText };
      }
    } catch (err: any) {
      yield { type: "error", message: err.message ?? String(err) };
    }
  }
}

function translateMessage(msg: SDKMessage): AgentEvent | null {
  switch (msg.type) {
    case "system": {
      if (msg.subtype === "init") {
        return { type: "session_init", sessionId: msg.session_id, model: msg.model, tools: msg.tools };
      }
      return null;
    }
    case "stream_event": {
      const event = msg.event;
      if (event.type === "content_block_delta" && (event.delta as any)?.type === "text_delta") {
        return { type: "assistant_chunk", content: (event.delta as any).text };
      }
      return null;
    }
    case "assistant": {
      const content = msg.message.content as any[];
      let fullText = "";
      const toolCalls: Array<{ name: string; id: string; input: any }> = [];
      for (const block of content) {
        if (block.type === "text") fullText += block.text;
        else if (block.type === "tool_use") toolCalls.push({ name: block.name, id: block.id, input: block.input });
      }
      for (const tc of toolCalls) {
        return { type: "tool_call", name: tc.name, requestId: tc.id, arguments: tc.input };
      }
      if (fullText && !toolCalls.length) return { type: "assistant_final", content: fullText };
      return null;
    }
    case "user": {
      const content = (msg as any).message.content as any[];
      for (const block of content) {
        if (block.type === "tool_result") {
          const ok = !block.is_error;
          const resultText = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
          return { type: "tool_result", ok, result: resultText, requestId: block.tool_use_id };
        }
      }
      return null;
    }
    case "result": {
      if (msg.subtype === "success") return { type: "assistant_final", content: "" };
      return { type: "error", message: (msg as any).result || "Unknown error" };
    }
    default:
      return null;
  }
}
