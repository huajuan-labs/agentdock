import { config } from "../config.js";
import type { AgentEngine, AgentEvent, ConversationContext, EngineCapabilities } from "./types.js";
import { getOrCreateRunner, streamTask, stopRunner, type RunnerConfig } from "../runner/index.js";
import { ENGINE_CAPABILITIES } from "./capabilities.js";
import { getEngineTools } from "./tools.js";
import { resolvePreset } from "./presets.js";

/**
 * RunnerBackedEngine — 三个 Runner-backed 引擎（claude-sdk/deepagent/nanobot）的公共骨架。
 *
 * 子类只需声明 type/label + 实现 runnerConfig()，
 * run() 的 seeded 策略、streamTask 事件重组、错误清理全部收口在这里。
 * 加一个新 Runner 引擎 = 子类化这个基类 + 在 RUNNER_IMAGES 加一行。
 */
export abstract class RunnerBackedEngine implements AgentEngine {
  abstract readonly type: string;
  abstract readonly label: string;
  readonly adapter = "sdk" as const;

  /** 子类可通过 override 静态字段；默认从能力表按 type 取。 */
  get capabilities(): EngineCapabilities {
    return (
      ENGINE_CAPABILITIES[this.type] ?? {
        streaming: false, thinking: false, tools: false, imageGen: false, maxTurns: 0,
      }
    );
  }

  /**
   * 把 ConversationContext 翻译成 RunnerConfig。
   * 子类负责填 engine/apiKey/baseUrl/openaiBaseUrl/model 这些引擎特有字段。
   * allowedTools 由基类按 ENGINE_TOOLS 自动填充，子类无需关心（Phase 5）。
   */
  protected abstract runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig;

  /** 子类在 runnerConfig 里调这个拿带好 allowedTools 的基础配置。 */
  protected baseRunnerConfig(
    ctx: ConversationContext,
    convId: string,
    engine: RunnerConfig["engine"],
    overrides: Partial<RunnerConfig>,
  ): RunnerConfig {
    // Phase 7: 按 user.modelPreset 解析 model/apiKey/baseUrl，而非全局 config.model。
    // preset="default" 或未知时 resolvePreset 回退到 fallback（全局 config），行为与 Phase 6 前一致。
    const resolved = resolvePreset(ctx.modelPreset, {
      model: config.model,
      apiKey: config.anthropicApiKey,
      baseUrl: config.anthropicBaseUrl,
      openaiBaseUrl: config.openaiBaseUrl,
    });
    return {
      userId: ctx.workspaceDir.split("/").pop() || "default",
      userName: ctx.userName,
      conversationId: convId,
      engine,
      workspaceDir: ctx.workspaceDir,
      apiKey: resolved.apiKey,
      model: resolved.model,
      baseUrl: resolved.baseUrl,
      openaiBaseUrl: resolved.openaiBaseUrl,
      allowedTools: getEngineTools(engine),
      ...overrides,
    };
  }

  /**
   * seeded 策略的首条 prompt（含历史）。默认实现把 history 拼成文本前缀，
   * 与旧 deepagent/nanobot/claude-sdk 的 buildInput/buildPrompt 行为一致。
   * 子类可 override（如 claude-sdk 多了 tool_call/tool_result 的摘要行）。
   */
  protected buildSeededPrompt(ctx: ConversationContext, userMessage: string): string {
    if (ctx.history.length === 0) return userMessage;

    const parts: string[] = ["[Previous conversation context:]"];
    for (const m of ctx.history) {
      if (m.kind === "chat" && m.role === "user") parts.push(`User: ${m.content}`);
      else if (m.kind === "chat" && m.role === "assistant") parts.push(`Assistant: ${m.content}`);
      else if (m.kind === "tool_call") parts.push(`[Tool: ${m.tool_name}]`);
      else if (m.kind === "tool_result") parts.push(`[Tool result: ${m.tool_ok ? "ok" : "error"}]`);
    }
    parts.push(`\n[Current message:]\n${userMessage}`);
    return parts.join("\n");
  }

  /**
   * 传给 streamTask 的 options。子类可 override 注入引擎特有字段
   *（claude-sdk 加 maxTurns，deepagent/nanobot 加 thinking）。
   * allowedTools 由基类按 ENGINE_TOOLS 注入（Phase 5），adapter 的 build_agent 读取。
   */
  protected streamOptions(ctx: ConversationContext): Record<string, unknown> {
    // Phase 7: model 按 preset 解析（与 runnerConfig 同源），保证 streamTask 发给 runner 的 model 与容器复用签名一致。
    const resolved = resolvePreset(ctx.modelPreset, {
      model: config.model,
      apiKey: config.anthropicApiKey,
      baseUrl: config.anthropicBaseUrl,
      openaiBaseUrl: config.openaiBaseUrl,
    });
    return {
      model: resolved.model,
      systemPrompt: ctx.systemPrompt,
      thinking: ctx.thinking ?? false,
      allowedTools: getEngineTools(this.type),
    };
  }

  async *run(
    conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent> {
    yield* this.runViaRunner(conversationId, userMessage, context);
  }

  /**
   * 通过 Runner 容器执行的公共骨架。子类一般不 override；
   * claude-sdk 的本地 fallback 在子类里 override run() 包一层。
   */
  protected async *runViaRunner(
    conversationId: string,
    userMessage: string,
    context: ConversationContext
  ): AsyncGenerator<AgentEvent> {
    // Phase 6: 模型容错链。主模型 runner 启动失败时按 fallbackModels 重试，
    // 首个成功为止；流式中途失败不切（避免重复副作用）。
    const candidates = [config.model, ...config.fallbackModels];
    let lastErr: any = null;
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      try {
        yield* this.runViaRunnerWithModel(conversationId, userMessage, context, model);
        return;
      } catch (err: any) {
        lastErr = err;
        // 仅在首条 chunk 之前失败才 fallback：fullText 已有内容说明流式已开始，不切。
        if (i < candidates.length - 1) {
          console.warn(`[Fallback:${this.type}] model ${model} failed (${err.message}), trying next`);
          yield { type: "error", message: `主模型 ${model} 失败，切换备用模型` };
          continue;
        }
      }
    }
    throw lastErr ?? new Error("All models failed");
  }

  private async *runViaRunnerWithModel(
    conversationId: string,
    userMessage: string,
    context: ConversationContext,
    model: string,
  ): AsyncGenerator<AgentEvent> {
    const t0 = Date.now();
    const prompt = this.buildSeededPrompt(context, userMessage);
    console.log(`[Perf:${this.type}] buildPrompt: ${Date.now() - t0}ms (len=${prompt.length})`);

    const t1 = Date.now();
    const runner = await getOrCreateRunner(this.runnerConfig(context, conversationId));
    console.log(`[Perf:${this.type}] getOrCreateRunner: ${Date.now() - t1}ms`);

    yield { type: "session_init", engine: this.type, sessionId: runner.id };

    // seeded 策略：首次发完整 prompt（含历史），后续只发增量
    const seeded = runner.seededConversations.has(conversationId);
    const promptToSend = seeded ? userMessage : prompt;
    if (!seeded) runner.seededConversations.add(conversationId);

    let fullText = "";

    try {
      const t2 = Date.now();
      const stream = streamTask(runner, promptToSend, {
        ...this.streamOptions(context),
        model,
        conversationId,
      });

      let firstChunk = true;

      for await (const event of stream) {
        if (firstChunk && (event.type === "assistant_chunk" || event.type === "assistant_final")) {
          console.log(`[Perf:${this.type}] firstChunk after streamTask: ${Date.now() - t2}ms`);
          firstChunk = false;
        }
        switch (event.type) {
          case "assistant_chunk":
            fullText += event.content || "";
            yield event;
            break;
          case "assistant_thinking_chunk":
            yield event;
            break;
          case "assistant_final":
            fullText += event.content || "";
            // 不直接 yield；在 done 时统一发完整 fullText
            break;
          case "tool_call":
          case "tool_result":
            yield event;
            break;
          case "error":
            yield event;
            break;
          case "done":
            yield { type: "assistant_final", content: fullText };
            break;
        }
      }
    } catch (err: any) {
      await stopRunner(runner.id);
      runner.seededConversations.delete(conversationId);
      if (fullText) yield { type: "assistant_final", content: fullText };
      throw err;
    }
    // Runner 保持运行以便复用；在 cleanupAllRunners 或用户切换时清理。
  }

  // 暴露给子类（claude-sdk 的本地 fallback 用 stopRunner 等）
  protected get stopRunner() { return stopRunner; }
  protected get streamTask() { return streamTask; }
  protected get config() { return config; }
}
