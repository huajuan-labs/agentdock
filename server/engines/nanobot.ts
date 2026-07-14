import { config } from "../config.js";
import type { ConversationContext } from "./types.js";
import type { RunnerConfig } from "../runner/index.js";
import { RunnerBackedEngine } from "./runner-backed.js";

/**
 * Nanobot Engine — 通过独立 Runner 容器（nanobot Python SDK）执行。
 * 公共骨架在 RunnerBackedEngine，这里只声明 type/label + runnerConfig。
 */
export class NanobotEngine extends RunnerBackedEngine {
  readonly type = "nanobot";
  readonly label = "Nanobot";

  protected runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig {
    return this.baseRunnerConfig(ctx, convId, "nanobot", {
      apiKey: config.openaiApiKey,
      openaiBaseUrl: config.openaiBaseUrl,
      baseUrl: config.anthropicBaseUrl,
    });
  }
}
