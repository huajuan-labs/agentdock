/**
 * 能力元数据注册表（Phase 3）。
 *
 * TS 侧用静态表（启动即知），adapter 的 capabilities 经 runner /health 上浮作为运行时校验源。
 * 两者不一致时以 adapter 为准（runner 才知道真实情况）。
 *
 * 加一个新引擎：在 ENGINE_CAPABILITIES 加一行 + 实现 RunnerBackedEngine 子类即可。
 */

export interface EngineCapabilities {
  /** 支持流式 token 输出 */
  streaming: boolean;
  /** 支持思考过程（reasoning）单独流式回传 */
  thinking: boolean;
  /** 支持 tool calling */
  tools: boolean;
  /** 支持图像生成 */
  imageGen: boolean;
  /** 单轮对话最大工具迭代次数 */
  maxTurns: number;
}

export const ENGINE_CAPABILITIES: Record<string, EngineCapabilities> = {
  "claude-sdk": { streaming: true, thinking: true, tools: true, imageGen: false, maxTurns: 30 },
  "deepagent": { streaming: true, thinking: true, tools: true, imageGen: false, maxTurns: 30 },
  "nanobot": { streaming: true, thinking: true, tools: true, imageGen: false, maxTurns: 30 },
  "openclaw-mini": { streaming: true, thinking: true, tools: true, imageGen: false, maxTurns: 30 },
  "hermes": { streaming: true, thinking: true, tools: true, imageGen: false, maxTurns: 30 },
};

/** 取引擎能力，未知引擎返回全 false 的安全默认。 */
export function getCapabilities(engine: string): EngineCapabilities {
  return (
    ENGINE_CAPABILITIES[engine] ?? {
      streaming: false,
      thinking: false,
      tools: false,
      imageGen: false,
      maxTurns: 0,
    }
  );
}

/** 引擎是否支持思考态。agent-bridge 据此决定是否向 runner 传 thinking。 */
export function supportsThinking(engine: string): boolean {
  return getCapabilities(engine).thinking;
}
