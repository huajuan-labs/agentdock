import { config } from "../config.js";
import type { ConversationContext } from "./types.js";
import type { RunnerConfig } from "../runner/index.js";
import { RunnerBackedEngine } from "./runner-backed.js";

/**
 * DeepAgent Engine — 通过独立 Runner 容器（Python deepagents）执行。
 * 公共骨架在 RunnerBackedEngine，这里只声明 type/label + runnerConfig。
 */
export class DeepAgentEngine extends RunnerBackedEngine {
  readonly type = "deepagent";
  readonly label = "DeepAgent";

  protected runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig {
    return this.baseRunnerConfig(ctx, convId, "deepagent", {
      apiKey: config.openaiApiKey,
      openaiBaseUrl: config.openaiBaseUrl,
    });
  }
}
