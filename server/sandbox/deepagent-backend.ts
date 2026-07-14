/**
 * Sandbox Backend Adapter for DeepAgent
 *
 * Wraps our Sandbox implementation to provide DeepAgent-compatible Backend interface.
 * All file operations and command execution go through the isolated Sandbox layer.
 */
import type { Sandbox } from "./types.js";
import { resolve, relative, isAbsolute, join } from "node:path";

export interface SandboxBackendOptions {
  sandbox: Sandbox;
  rootDir: string;
}

/**
 * DeepAgent Backend that uses our Sandbox layer for isolation.
 */
export class SandboxBackend {
  readonly id: string;
  private sandbox: Sandbox;
  private rootDir: string;

  constructor(options: SandboxBackendOptions) {
    this.sandbox = options.sandbox;
    this.rootDir = options.rootDir;
    this.id = `sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  /**
   * Validate and normalize path to stay within rootDir.
   * Agent 视角下 rootDir 就是 "/"，所以以 "/" 开头的绝对路径需要先 strip
   * 再相对 rootDir 解析（否则 "/" 会被当成宿主机根，触发越权报错）。
   */
  private normalizePath(filePath: string): string {
    // 把 agent 给的 "/" 或 "/foo" 看作相对 rootDir
    const cleanPath = filePath.replace(/^\/+/, "");
    const absolutePath = resolve(this.rootDir, cleanPath);

    // Ensure path is within rootDir
    const relPath = relative(this.rootDir, absolutePath);
    if (relPath.startsWith("..") || isAbsolute(relPath)) {
      throw new Error(`Path traversal blocked: ${filePath}`);
    }

    return absolutePath;
  }

  /**
   * Convert Sandbox file listing to DeepAgent FileInfo format
   */
  private async listDirToFileInfo(dirPath: string): Promise<Array<{ path: string; is_dir?: boolean }>> {
    try {
      const entries = await this.sandbox.listDir(dirPath);
      const result: Array<{ path: string; is_dir?: boolean }> = [];

      for (const name of entries) {
        const fullPath = join(dirPath, name);
        // Try to determine if it's a directory by attempting to list it
        let isDir = false;
        try {
          await this.sandbox.listDir(fullPath);
          isDir = true;
        } catch {
          isDir = false;
        }

        result.push({ path: fullPath, is_dir: isDir });
      }

      return result;
    } catch {
      return [];
    }
  }

  // ============================================================================
  // BackendProtocolV2 Implementation - return any to bypass complex types
  // ============================================================================

  async ls(path: string): Promise<any> {
    try {
      const normalizedPath = this.normalizePath(path);
      const entries = await this.listDirToFileInfo(normalizedPath);
      return { files: entries };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  async read(filePath: string, offset = 0, limit = 500): Promise<any> {
    try {
      const normalizedPath = this.normalizePath(filePath);
      let content = await this.sandbox.readFile(normalizedPath);

      // Handle pagination by lines
      const lines = content.split("\n");
      const paginatedLines = lines.slice(offset, offset + limit);
      content = paginatedLines.join("\n");

      return { content };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  async readRaw(filePath: string): Promise<any> {
    try {
      const normalizedPath = this.normalizePath(filePath);
      const content = await this.sandbox.readFile(normalizedPath);
      const encoder = new TextEncoder();
      const now = new Date().toISOString();
      return {
        data: {
          content: encoder.encode(content),
          mimeType: "text/plain",
          created_at: now,
          modified_at: now,
        },
      };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  async write(filePath: string, content: string): Promise<any> {
    try {
      const normalizedPath = this.normalizePath(filePath);
      await this.sandbox.writeFile(normalizedPath, content);
      return { path: normalizedPath };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  async edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<any> {
    try {
      const normalizedPath = this.normalizePath(filePath);
      const content = await this.sandbox.readFile(normalizedPath);

      let occurrences = 0;
      let newContent: string;

      if (replaceAll) {
        occurrences = (content.match(new RegExp(oldString, "g")) || []).length;
        newContent = content.replaceAll(oldString, newString);
      } else {
        occurrences = content.includes(oldString) ? 1 : 0;
        newContent = content.replace(oldString, newString);
      }

      if (occurrences === 0) {
        return {
          error: `String not found: ${oldString.slice(0, 50)}...`,
          occurrences: 0,
        };
      }

      await this.sandbox.writeFile(normalizedPath, newContent);

      return {
        path: normalizedPath,
        occurrences,
      };
    } catch (error: any) {
      return {
        error: error.message,
        occurrences: 0,
      };
    }
  }

  async grep(pattern: string, path: string | null = null, glob: string | null = null): Promise<any> {
    try {
      const searchPath = path ? this.normalizePath(path) : this.rootDir;

      // Use sandbox.exec to run grep command
      let command = `grep -rn "${pattern.replace(/"/g, '\\"')}"`;
      if (glob) {
        command += ` --include="${glob}"`;
      }
      command += ` "${searchPath}"`;

      const result = await this.sandbox.exec("sh", ["-c", command]);

      // Parse grep output (exit code 1 means no matches, which is OK)
      const lines = result.stdout.split("\n").filter(Boolean);
      const matches = lines.map((line) => {
        const match = line.match(/^([^:]+):(\d+):(.*)$/);
        if (match) {
          return {
            path: match[1],
            line: parseInt(match[2], 10),
            text: match[3],
          };
        }
        return null;
      }).filter(Boolean) as Array<{ path: string; line: number; text: string }>;

      return { matches };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  async glob(pattern: string, path: string = "/"): Promise<any> {
    try {
      const searchPath = this.normalizePath(path);

      // Use find command through sandbox
      const result = await this.sandbox.exec("sh", [
        "-c",
        `find "${searchPath}" -type f -name "${pattern}" 2>/dev/null | head -100`,
      ]);

      const files = result.stdout
        .split("\n")
        .filter(Boolean)
        .map((p) => ({ path: p }));

      return { files };
    } catch (error: any) {
      return { error: error.message };
    }
  }

  // ============================================================================
  // SandboxBackendProtocolV2 Implementation
  // ============================================================================

  async execute(command: string): Promise<any> {
    try {
      // Use sandbox.exec which provides isolation
      const result = await this.sandbox.exec("sh", ["-c", command]);

      return {
        output: result.stdout + (result.stderr ? `\n${result.stderr}` : ""),
        exitCode: result.exitCode,
        truncated: false,
      };
    } catch (error: any) {
      return {
        output: error.message || String(error),
        exitCode: 1,
        truncated: false,
      };
    }
  }
}
