/**
 * 模型预设（Phase 7）。
 *
 * config.ts 是扁平 env，所有用户所有引擎共用一份模型配置。
 * 借鉴 nanobot config/schema.py 的 model_presets：每个 preset 声明 model/provider/apiKey/baseUrl，
 * 用户表存 model_preset 列，RunnerBackedEngine.runnerConfig 按 user.modelPreset 解析而非全局 config.model。
 *
 * 加新预设：在 MODEL_PRESETS 加一行 + 前端用户设置页加选项即可。
 */

export type ModelProvider = "anthropic" | "openai_compat" | "dashscope" | "deepseek" | "custom";

export interface ModelPreset {
  model: string;
  provider: ModelProvider;
  apiKey?: string;       // 留空则用 config.anthropicApiKey / openaiApiKey
  baseUrl?: string;      // Anthropic 端点
  openaiBaseUrl?: string; // OpenAI 兼容端点
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: "minimal" | "low" | "medium" | "high";
}

export const MODEL_PRESETS: Record<string, ModelPreset> = {
  // 默认预设：跟随全局 config（不覆盖任何字段）。
  default: { model: "", provider: "custom" },
};

/**
 * 解析用户预设 → 实际生效的 model/apiKey/baseUrl/openaiBaseUrl。
 * preset 名未知或 "default" 时回退到全局 config（由调用方传入 fallback 值）。
 */
export function resolvePreset(
  presetName: string | undefined | null,
  fallback: { model: string; apiKey: string; baseUrl?: string; openaiBaseUrl?: string },
): { model: string; apiKey: string; baseUrl?: string; openaiBaseUrl?: string } {
  const preset = presetName && MODEL_PRESETS[presetName];
  if (!preset) return fallback;
  return {
    model: preset.model || fallback.model,
    apiKey: preset.apiKey || fallback.apiKey,
    baseUrl: preset.baseUrl ?? fallback.baseUrl,
    openaiBaseUrl: preset.openaiBaseUrl ?? fallback.openaiBaseUrl,
  };
}

export function listPresetNames(): string[] {
  return Object.keys(MODEL_PRESETS);
}
