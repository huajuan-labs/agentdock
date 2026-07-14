import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, readdir, rm, mkdir } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";
import type { Sandbox, SandboxConfig, SandboxFactory } from "./types.js";

const exec = promisify(execCb);

/**
 * Directory-based sandbox with path validation
 * Security model:
 * - All file operations are restricted to workspaceDir
 * - Shell commands are executed with cwd=workspaceDir
 * - Path traversal attempts (../, /absolute) are blocked
 *
 * LIMITATIONS:
 * - NOT a true sandbox: agents can still run arbitrary commands
 * - Does NOT prevent: cd / && rm -rf, network access, process spawning
 * - For production, use ContainerSandbox instead
 */
export class DirectorySandbox implements Sandbox {
  readonly config: SandboxConfig;

  constructor(config: SandboxConfig) {
    this.config = config;
  }

  private validatePath(path: string): string {
    // Resolve relative to workspace
    const absolutePath = isAbsolute(path)
      ? path
      : resolve(this.config.workspaceDir, path);

    // Ensure path is within workspace
    const relativePath = relative(this.config.workspaceDir, absolutePath);
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      throw new Error(`Path traversal blocked: ${path}`);
    }

    return absolutePath;
  }

  async exec(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const fullCommand = args.length > 0 ? `${command} ${args.map(a => `"${a}"`).join(" ")}` : command;

    try {
      const { stdout, stderr } = await exec(fullCommand, {
        cwd: this.config.workspaceDir,
        timeout: this.config.timeoutMs ?? 300000, // 5 min default
        maxBuffer: 10 * 1024 * 1024, // 10MB
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: any) {
      return {
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? err.message,
        exitCode: err.code ?? 1,
      };
    }
  }

  async readFile(path: string): Promise<string> {
    const safePath = this.validatePath(path);
    return readFile(safePath, "utf-8");
  }

  async writeFile(path: string, content: string): Promise<void> {
    const safePath = this.validatePath(path);
    await mkdir(resolve(safePath, ".."), { recursive: true });
    return writeFile(safePath, content, "utf-8");
  }

  async listDir(path: string): Promise<string[]> {
    const safePath = this.validatePath(path);
    return readdir(safePath);
  }

  async deleteFile(path: string): Promise<void> {
    const safePath = this.validatePath(path);
    return rm(safePath, { recursive: true, force: true });
  }

  async destroy(): Promise<void> {
    // Directory sandbox doesn't need cleanup
  }
}

export const directorySandboxFactory: SandboxFactory = {
  isAvailable: () => true,

  async create(config: SandboxConfig): Promise<Sandbox> {
    // Ensure workspace exists
    await mkdir(config.workspaceDir, { recursive: true });
    return new DirectorySandbox(config);
  },
};
