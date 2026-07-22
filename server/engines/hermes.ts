import { config } from "../config.js";
import type { ConversationContext } from "./types.js";
import type { RunnerConfig } from "../runner/index.js";
import { RunnerBackedEngine } from "./runner-backed.js";

/**
 * Hermes Engine — 通过独立 Runner 容器（Python hermes-agent AIAgent）执行。
 *
 * Hermes Agent 是 Nous Research 的开源 agent，AIAgent 类专为嵌入设计：
 * 实例化时不启 messaging gateway / cron，工具执行落在 agentdock per-user 容器，
 * 与 deepagent/nanobot 同构。公共骨架在 RunnerBackedEngine，这里只声明
 * type/label + runnerConfig（走 OpenAI 兼容端点，同 deepagent/nanobot）。
 */
export class HermesEngine extends RunnerBackedEngine {
  readonly type = "hermes";
  readonly label = "Hermes";

  protected runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig {
    return this.baseRunnerConfig(ctx, convId, "hermes", {
      apiKey: config.openaiApiKey,
      openaiBaseUrl: config.openaiBaseUrl,
    });
  }
}
