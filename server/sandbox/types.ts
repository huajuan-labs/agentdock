export type IsolationLevel = "directory" | "container" | "wasm";

export interface SandboxConfig {
  level: IsolationLevel;
  workspaceDir: string;
  userId: string;

  // Security constraints
  allowNetwork?: boolean;
  allowReadPaths?: string[];  // Additional read-only paths
  maxMemoryMB?: number;
  timeoutMs?: number;
}

export interface Sandbox {
  readonly config: SandboxConfig;

  // Execute command in sandbox
  exec(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;

  // File operations within sandbox
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listDir(path: string): Promise<string[]>;
  deleteFile(path: string): Promise<void>;

  // Cleanup sandbox resources
  destroy(): Promise<void>;
}

export interface SandboxFactory {
  create(config: SandboxConfig): Promise<Sandbox>;
  isAvailable(): boolean | Promise<boolean>;  // Check if this isolation level is supported
}
