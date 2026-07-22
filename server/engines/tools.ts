/**
 * Tools 声明式注册表（Phase 5）。
 *
 * 各引擎工具集不同：claude-sdk 用 Read/Write/Edit/Bash/Glob/Grep + MCP；
 * deepagent 用 deepagents 内置工具集；nanobot 有 filesystem/shell/web_search/cron 等。
 * TS 侧按引擎声明，注入到 runner 的 RunnerRuntimeConfig.allowedTools；
 * adapter 的 build_agent 从 RunnerRuntimeConfig 读，而非硬编码。
 *
 * 加新引擎：在 ENGINE_TOOLS 加一行。
 */

export const ENGINE_TOOLS: Record<string, string[]> = {
  "claude-sdk": ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
  "deepagent": ["Read", "Write", "Edit", "Bash", "Glob", "Grep"], // deepagents 内置工具集
  "nanobot": ["filesystem", "shell", "web_search", "web_fetch", "cron", "image_generation"],
  "openclaw-mini": ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
  "hermes": ["Read", "Write", "Edit", "Bash", "Glob", "Grep"],
};

/** 取引擎工具集，未知引擎返回空数组（adapter 自行决定默认）。 */
export function getEngineTools(engine: string): string[] {
  return ENGINE_TOOLS[engine] ?? [];
}
