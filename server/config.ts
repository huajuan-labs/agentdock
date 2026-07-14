import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";

loadDotenv({ path: resolve(import.meta.dirname, "..", ".env"), override: false });

export const config = {
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? "",
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? "",
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? "",
  openaiApiKey: process.env.OPENAI_API_KEY ?? process.env.ANTHROPIC_API_KEY ?? "",
  model: process.env.MODEL ?? "dashscope/deepseek-v4-flash",
  port: parseInt(process.env.PORT ?? "3210", 10),
  workspaceDir: resolve(process.env.WORKSPACE_DIR ?? "./workspace"),
  permissionMode: (process.env.PERMISSION_MODE ?? "bypassPermissions") as
    | "bypassPermissions"
    | "default",
  maxTurns: parseInt(process.env.MAX_TURNS ?? "30", 10),
  dbPath: resolve(process.env.DB_PATH ?? "./data/agentdock.db"),
  allowedTools: ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
  // Phase 6: 模型容错链。主模型在 runner 启动失败 / 首次 query 失败时，按序切备用。
  // 逗号分隔；流式中途失败不切（避免重复副作用），只在启动阶段切。
  fallbackModels: (process.env.FALLBACK_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};
