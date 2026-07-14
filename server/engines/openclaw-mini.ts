import { config } from "../config.js";
import type { ConversationContext } from "./types.js";
import type { RunnerConfig } from "../runner/index.js";
import { RunnerBackedEngine } from "./runner-backed.js";

/**
 * OpenClaw Engine — 通过独立 Runner 容器（openclaw-mini TS 核心）执行。
 *
 * openclaw-mini 是自包含的 TS agent 框架（无外部 Gateway 依赖），容器内装 node +
 * openclaw-mini 源码，Python adapter 通过 bridge.js spawn 它，ndjson 桥接事件。
 * 公共骨架在 RunnerBackedEngine，这里只声明 type/label + runnerConfig。
 */
export class OpenClawMiniEngine extends RunnerBackedEngine {
  readonly type = "openclaw-mini";
  readonly label = "OpenClaw-Mini";

  protected runnerConfig(ctx: ConversationContext, convId: string): RunnerConfig {
    return this.baseRunnerConfig(ctx, convId, "openclaw-mini", {
      apiKey: config.openaiApiKey,
      openaiBaseUrl: config.openaiBaseUrl,
    });
  }
}
