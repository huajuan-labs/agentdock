/**
 * Agent 配置管理 API
 *
 * 用户可以管理自己 workspace 下的：
 *  - CLAUDE.md / AGENTS.md / SOUL.md / MEMORY.md（agent 配置）
 *  - .agentdock/skills/<name>/SKILL.md（自定义技能）
 *
 * 所有操作均限定在请求用户自己的 workspace 内，路径遍历做防护。
 */
import type { Express, Request, Response } from "express";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { verifyToken, extractToken } from "../auth/index.js";
import { getUser } from "../db/users.js";

const SYSTEM_SKILLS_DIR = "/app/system-skills";
const MAX_FILE_SIZE = 200 * 1024; // 200KB per markdown file

// agent 配置文件名 → workspace 内的路径
const CONFIG_FILES: Record<string, string> = {
  CLAUDE: "CLAUDE.md",                // 工作区根
  AGENTS: ".agentdock/AGENTS.md",
  SOUL: ".agentdock/SOUL.md",
  MEMORY: ".agentdock/MEMORY.md",
};

// 仅允许 [a-z0-9-]，防止路径遍历和奇怪字符
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function authUser(req: Request, res: Response): { workspaceDir: string; userId: string } | null {
  const token = extractToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "No token provided" });
    return null;
  }
  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: "Invalid or expired token" });
    return null;
  }
  const user = getUser(payload.userId);
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return null;
  }
  return { workspaceDir: user.workspaceDir, userId: user.id };
}

function parseFrontmatter(content: string): { name?: string; description?: string } {
  const m = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!m) return {};
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return meta;
}

export function registerAgentConfigRoutes(app: Express) {
  // ========== Agent Config (CLAUDE/AGENTS/SOUL/MEMORY) ==========

  app.get("/api/agent-config", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const result: Record<string, string | null> = {};
    for (const [key, rel] of Object.entries(CONFIG_FILES)) {
      const path = resolve(u.workspaceDir, rel);
      result[key] = existsSync(path) ? readFileSync(path, "utf-8") : null;
    }
    res.json(result);
  });

  app.put("/api/agent-config/:type", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const type = req.params.type.toUpperCase();
    const rel = CONFIG_FILES[type];
    if (!rel) {
      res.status(400).json({ error: `Unknown config type. Allowed: ${Object.keys(CONFIG_FILES).join(", ")}` });
      return;
    }
    const content = (req.body?.content ?? "") as string;
    if (typeof content !== "string") {
      res.status(400).json({ error: "Body must be { content: string }" });
      return;
    }
    if (Buffer.byteLength(content, "utf-8") > MAX_FILE_SIZE) {
      res.status(413).json({ error: `Content exceeds ${MAX_FILE_SIZE} bytes` });
      return;
    }
    const path = resolve(u.workspaceDir, rel);
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, content, "utf-8");
    res.json({ ok: true, path: rel, bytes: Buffer.byteLength(content, "utf-8") });
  });

  app.delete("/api/agent-config/:type", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const type = req.params.type.toUpperCase();
    const rel = CONFIG_FILES[type];
    if (!rel) {
      res.status(400).json({ error: "Unknown config type" });
      return;
    }
    const path = resolve(u.workspaceDir, rel);
    if (existsSync(path)) rmSync(path);
    res.json({ ok: true });
  });

  // ========== Skills ==========

  app.get("/api/skills", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const out: Array<{ name: string; description?: string; source: "system" | "user" }> = [];

    const scan = (dir: string, source: "system" | "user") => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir)) {
        const skillFile = join(dir, entry, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        try {
          if (!statSync(join(dir, entry)).isDirectory()) continue;
        } catch {
          continue;
        }
        const meta = parseFrontmatter(readFileSync(skillFile, "utf-8"));
        out.push({ name: meta.name || entry, description: meta.description, source });
      }
    };
    scan(SYSTEM_SKILLS_DIR, "system");
    scan(resolve(u.workspaceDir, ".agentdock", "skills"), "user");

    // 同名 user 覆盖 system
    const byName = new Map<string, typeof out[0]>();
    for (const s of out) byName.set(s.name, s);
    res.json({ skills: Array.from(byName.values()) });
  });

  app.get("/api/skills/:name", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const name = req.params.name;
    if (!SKILL_NAME_RE.test(name)) {
      res.status(400).json({ error: "Invalid skill name" });
      return;
    }
    const userPath = resolve(u.workspaceDir, ".agentdock", "skills", name, "SKILL.md");
    const sysPath = resolve(SYSTEM_SKILLS_DIR, name, "SKILL.md");
    const path = existsSync(userPath) ? userPath : (existsSync(sysPath) ? sysPath : null);
    if (!path) {
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    res.json({
      name,
      content: readFileSync(path, "utf-8"),
      source: path === userPath ? "user" : "system",
    });
  });

  app.put("/api/skills/:name", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const name = req.params.name;
    if (!SKILL_NAME_RE.test(name)) {
      res.status(400).json({ error: "Invalid skill name (must be lowercase alphanumeric+hyphens)" });
      return;
    }
    const content = (req.body?.content ?? "") as string;
    if (typeof content !== "string" || !content.trim()) {
      res.status(400).json({ error: "Body must be { content: string }" });
      return;
    }
    if (Buffer.byteLength(content, "utf-8") > MAX_FILE_SIZE) {
      res.status(413).json({ error: `Content exceeds ${MAX_FILE_SIZE} bytes` });
      return;
    }
    const meta = parseFrontmatter(content);
    if (!meta.name || !meta.description) {
      res.status(400).json({ error: "SKILL.md frontmatter must include `name` and `description`" });
      return;
    }
    if (meta.name !== name) {
      res.status(400).json({ error: `Frontmatter name "${meta.name}" must match path name "${name}"` });
      return;
    }
    const dir = resolve(u.workspaceDir, ".agentdock", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), content, "utf-8");
    res.json({ ok: true, name, source: "user" });
  });

  app.delete("/api/skills/:name", (req, res) => {
    const u = authUser(req, res);
    if (!u) return;
    const name = req.params.name;
    if (!SKILL_NAME_RE.test(name)) {
      res.status(400).json({ error: "Invalid skill name" });
      return;
    }
    const dir = resolve(u.workspaceDir, ".agentdock", "skills", name);
    if (!existsSync(dir)) {
      // 系统技能用户不能删
      const sysDir = resolve(SYSTEM_SKILLS_DIR, name);
      if (existsSync(sysDir)) {
        res.status(403).json({ error: "System skills are read-only" });
        return;
      }
      res.status(404).json({ error: "Skill not found" });
      return;
    }
    rmSync(dir, { recursive: true, force: true });
    res.json({ ok: true });
  });
}
