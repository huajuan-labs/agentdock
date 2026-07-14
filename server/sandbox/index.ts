import type { Sandbox, SandboxConfig, SandboxFactory, IsolationLevel } from "./types.js";
import { directorySandboxFactory } from "./directory.js";
import { containerSandboxFactory } from "./container.js";

const factories: Record<IsolationLevel, SandboxFactory> = {
  directory: directorySandboxFactory,
  container: containerSandboxFactory,
  wasm: {
    isAvailable: () => false,
    create: async () => {
      throw new Error("WASM sandbox not yet implemented");
    },
  },
};

export async function createSandbox(config: SandboxConfig): Promise<Sandbox> {
  const factory = factories[config.level];
  if (!factory) {
    throw new Error(`Unknown isolation level: ${config.level}`);
  }

  const available = await factory.isAvailable();
  if (!available) {
    // Fallback to directory if container not available
    if (config.level === "container") {
      console.warn("Container sandbox not available, falling back to directory");
      return factories.directory.create(config);
    }
    throw new Error(`Sandbox level ${config.level} is not available`);
  }

  return factory.create(config);
}

export async function getBestAvailableLevel(): Promise<IsolationLevel> {
  if (await factories.container.isAvailable()) {
    return "container";
  }
  return "directory";
}

export type { Sandbox, SandboxConfig, IsolationLevel } from "./types.js";
export { DirectorySandbox } from "./directory.js";
export { ContainerSandbox } from "./container.js";
