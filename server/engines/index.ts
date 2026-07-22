import type { AgentEngine, EngineCapabilities } from "./types.js";
import { ClaudeSdkEngine } from "./claude-sdk.js";
import { DeepAgentEngine } from "./deepagent.js";
import { NanobotEngine } from "./nanobot.js";
import { OpenClawMiniEngine } from "./openclaw-mini.js";
import { HermesEngine } from "./hermes.js";

const engines = new Map<string, AgentEngine>();

// Register built-in engines
registerEngine(new ClaudeSdkEngine());
registerEngine(new DeepAgentEngine());
registerEngine(new NanobotEngine());
registerEngine(new OpenClawMiniEngine());
registerEngine(new HermesEngine());

export function registerEngine(engine: AgentEngine): void {
  engines.set(engine.type, engine);
}

export function getEngine(type: string): AgentEngine {
  const engine = engines.get(type);
  if (!engine) throw new Error(`Unknown engine: ${type}`);
  return engine;
}

export function listEngines(): { type: string; label: string; adapter: string; capabilities: EngineCapabilities }[] {
  return [...engines.values()].map((e) => ({
    type: e.type,
    label: e.label,
    adapter: e.adapter,
    capabilities: e.capabilities,
  }));
}

export function hasEngine(type: string): boolean {
  return engines.has(type);
}

export type { AgentEvent, ConversationContext, EngineAdapterType } from "./types.js";
export { HttpEngine } from "./http.js";
export { SubprocessEngine, PythonEngine, BinaryEngine } from "./subprocess.js";
