import { exec as execCb } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import { resolve, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { Sandbox, SandboxConfig, SandboxFactory } from "./types.js";

const exec = promisify(execCb);

/**
 * Docker container-based sandbox for strong isolation
 * Security model:
 * - Each user session gets an ephemeral Docker container
 * - Workspace is mounted as volume (read-write)
 * - Network access is enabled by default (set allowNetwork: false to disable)
 * - Resource limits enforced via Docker
 * - Container destroyed after session
 *
 * REQUIREMENTS:
 * - Docker installed and accessible
 * - User must have docker permissions
 */
export class ContainerSandbox implements Sandbox {
  readonly config: SandboxConfig;
  private containerId: string | null = null;
  private containerImage: string;

  constructor(config: SandboxConfig, image: string = "agentdock-agent-runner:latest") {
    this.config = config;
    this.containerImage = image;
  }

  private async ensureContainer(): Promise<string> {
    if (this.containerId) return this.containerId;

    const containerName = `agentdock-${this.config.userId}-${randomUUID().slice(0, 8)}`;

    const dockerArgs = [
      "run",
      "-d",
      "--name", containerName,
      "-v", `${this.config.workspaceDir}:/workspace:rw`,
      "-w", "/workspace",
      "--network", this.config.allowNetwork === false ? "none" : "bridge",  // Default: allow network
    ];

    // Memory limit
    if (this.config.maxMemoryMB) {
      dockerArgs.push("--memory", `${this.config.maxMemoryMB}m`);
    }

    // Timeout handled externally, but add a safeguard
    dockerArgs.push("--stop-timeout", "30");

    // Security options
    dockerArgs.push(
      "--security-opt=no-new-privileges",
      "--cap-drop=ALL",
    );

    // The image and command
    dockerArgs.push(this.containerImage);
    dockerArgs.push("tail", "-f", "/dev/null"); // Keep container running

    try {
      const { stdout } = await exec(`docker ${dockerArgs.join(" ")}`);
      this.containerId = stdout.trim();
      return this.containerId;
    } catch (err: any) {
      throw new Error(`Failed to create container: ${err.message}`);
    }
  }

  private validatePath(path: string): string {
    const absolutePath = isAbsolute(path)
      ? path
      : resolve("/workspace", path);

    const relativePath = relative("/workspace", absolutePath);
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      throw new Error(`Path traversal blocked: ${path}`);
    }

    return absolutePath;
  }

  async exec(command: string, args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const containerId = await this.ensureContainer();
    const fullCommand = args.length > 0
      ? `${command} ${args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(" ")}`
      : command;

    try {
      const { stdout, stderr } = await exec(
        `docker exec ${containerId} sh -c '${fullCommand.replace(/'/g, "'\\''")}'`,
        { timeout: this.config.timeoutMs ?? 300000 }
      );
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
    const containerId = await this.ensureContainer();
    const safePath = this.validatePath(path);

    const { stdout } = await exec(`docker exec ${containerId} cat ${safePath}`);
    return stdout;
  }

  async writeFile(path: string, content: string): Promise<void> {
    const containerId = await this.ensureContainer();
    const safePath = this.validatePath(path);

    // Ensure directory exists
    await this.exec("mkdir", ["-p", resolve(safePath, "..")]);

    // Write via docker exec
    await exec(`docker exec -i ${containerId} sh -c 'cat > ${safePath}'`, {
      input: content,
    } as any);
  }

  async listDir(path: string): Promise<string[]> {
    const containerId = await this.ensureContainer();
    const safePath = this.validatePath(path);

    const { stdout } = await exec(`docker exec ${containerId} ls -1 ${safePath}`);
    return stdout.trim().split("\n").filter(Boolean);
  }

  async deleteFile(path: string): Promise<void> {
    const containerId = await this.ensureContainer();
    const safePath = this.validatePath(path);
    await exec(`docker exec ${containerId} rm -rf ${safePath}`);
  }

  async destroy(): Promise<void> {
    if (this.containerId) {
      try {
        await exec(`docker rm -f ${this.containerId}`);
      } catch {
        // Ignore errors during cleanup
      }
      this.containerId = null;
    }
  }
}

export const containerSandboxFactory: SandboxFactory = {
  isAvailable: async () => {
    try {
      await exec("docker info");
      return true;
    } catch {
      return false;
    }
  },

  async create(config: SandboxConfig): Promise<Sandbox> {
    // Ensure workspace exists
    await mkdir(config.workspaceDir, { recursive: true });
    return new ContainerSandbox(config);
  },
};
