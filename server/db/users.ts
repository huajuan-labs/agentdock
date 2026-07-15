import { randomUUID } from "node:crypto";
import { mkdirSync, existsSync, rmSync, chmodSync } from "node:fs";
import { resolve, join } from "node:path";
import { config } from "../config.js";
import { getDb } from "./index.js";
import { hashPassword } from "../auth/index.js";

// 默认管理员账号：首次初始化（或 admin 存在但无密码时）自动种入。
// 仅在启动迁移阶段调用，避免在请求路径里做异步 hash。
const DEFAULT_ADMIN_NAME = "admin";
const DEFAULT_ADMIN_password = "123456";

export type IsolationLevel = "directory" | "container" | "wasm";

export interface User {
  id: string;
  name: string;
  workspaceDir: string;
  isolationLevel: IsolationLevel;
  modelPreset: string;  // Phase 7: per-user 模型预设，"default" 表示用全局 config
  createdAt: string;
}

export interface UserWithAuth extends User {
  passwordHash: string | null;
}

export interface ExecutionEnv {
  type: IsolationLevel;
  workspaceDir: string;
  containerId?: string;
  userName?: string;
  userId?: string;  // Phase 7: buildContext 据此读 user.modelPreset
}

// Runner 容器内以非 root 用户运行，需要 workspace 目录可写。
// 在 Docker Desktop 等环境下 chown 可能不生效，因此设置目录可写权限。
function ensureWorkspaceOwnership(workspaceDir: string): void {
  try {
    chmodSync(workspaceDir, 0o777);
  } catch (err: any) {
    console.warn(`[users] Failed to chmod ${workspaceDir}: ${err.message}`);
  }
}

// Ensure base workspaces directory exists
function ensureBaseWorkspacesDir(): string {
  const baseDir = resolve(config.workspaceDir, "users");
  if (!existsSync(baseDir)) {
    mkdirSync(baseDir, { recursive: true });
  }
  return baseDir;
}

// 归一化 workspace_dir 到当前宿主路径。
// 老用户 DB 里存的是容器内路径 /app/workspace/users/<id>（WORKSPACE_DIR 改宿主路径前建的），
// 直接拿去做 Docker bind 源或 switch-workspace 切片都会错（挂空目录 / 路径拼坏）。
// 这里统一解析成 config.workspaceDir(宿主基)/users/<id>，一处修复覆盖所有老用户。
function normalizeWorkspaceDir(stored: string): string {
  if (!stored) return resolve(config.workspaceDir, "users", "default");
  // 已是当前宿主路径（新用户），原样返回
  if (stored.startsWith(config.workspaceDir)) return stored;
  // 兼容旧容器路径 /app/workspace/users/<id> 及其他形态：提取 users/<id> 后缀拼到宿主基下
  const idx = stored.indexOf("users/");
  if (idx >= 0) return resolve(config.workspaceDir, stored.slice(idx));
  // 兜底：当相对路径处理
  return resolve(config.workspaceDir, stored);
}

// Migration: add user tables
export function migrateUserTables(): void {
  const db = getDb();

  // Users table
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      isolation_level TEXT NOT NULL DEFAULT 'directory',
      password_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_users_name ON users(name);
  `);

  // Add isolation_level column if not exists
  const userCols = db.pragma("table_info(users)") as { name: string }[];
  if (!userCols.some(c => c.name === "isolation_level")) {
    db.exec("ALTER TABLE users ADD COLUMN isolation_level TEXT NOT NULL DEFAULT 'directory'");
  }

  // Add password_hash column if not exists
  if (!userCols.some(c => c.name === "password_hash")) {
    db.exec("ALTER TABLE users ADD COLUMN password_hash TEXT");
  }

  // Phase 7: per-user 模型预设列。default 表示用全局 config.model。
  if (!userCols.some(c => c.name === "model_preset")) {
    db.exec("ALTER TABLE users ADD COLUMN model_preset TEXT NOT NULL DEFAULT 'default'");
  }

  // Add user_id to conversations if not exists
  const cols = db.pragma("table_info(conversations)") as { name: string }[];
  if (!cols.some(c => c.name === "user_id")) {
    db.exec("ALTER TABLE conversations ADD COLUMN user_id TEXT REFERENCES users(id)");
  }

  // Create default user if not exists
  const defaultUser = db.prepare("SELECT id FROM users WHERE id = ?").get("default");
  if (!defaultUser) {
    const baseDir = ensureBaseWorkspacesDir();
    const defaultWorkspace = join(baseDir, "default");
    mkdirSync(defaultWorkspace, { recursive: true });
    ensureWorkspaceOwnership(defaultWorkspace);

    db.prepare(`
      INSERT INTO users (id, name, workspace_dir, isolation_level) VALUES (?, ?, ?, ?)
    `).run("default", "Default User", defaultWorkspace, "container");
  }
}

// Seed the default admin account (admin / 123456) on first run.
// Called separately after migrateUserTables because password hashing is async.
export async function seedDefaultAdmin(): Promise<void> {
  const db = getDb();
  const row = db.prepare("SELECT id, password_hash FROM users WHERE name = ?").get(DEFAULT_ADMIN_NAME) as
    | { id: string; password_hash: string | null }
    | undefined;

  // Admin doesn't exist yet → create with default password.
  if (!row) {
    const baseDir = ensureBaseWorkspacesDir();
    const workspaceDir = join(baseDir, "admin");
    mkdirSync(workspaceDir, { recursive: true });
    ensureWorkspaceOwnership(workspaceDir);

    const passwordHash = await hashPassword(DEFAULT_ADMIN_password);
    db.prepare(`
      INSERT INTO users (id, name, workspace_dir, isolation_level, password_hash) VALUES (?, ?, ?, ?, ?)
    `).run(randomUUID(), DEFAULT_ADMIN_NAME, workspaceDir, "container", passwordHash);
    console.log(`[users] Seeded default admin account: ${DEFAULT_ADMIN_NAME} (please change the password)`);
    return;
  }

  // Admin exists but has no password (e.g. legacy/older DB) → restore default so it can log in.
  if (!row.password_hash) {
    const passwordHash = await hashPassword(DEFAULT_ADMIN_password);
    setUserPassword(row.id, passwordHash);
    console.log(`[users] Restored default password for existing admin account`);
  }
}

export function createUser(name: string, isolationLevel: IsolationLevel = "container"): User {
  const id = randomUUID();
  const baseDir = ensureBaseWorkspacesDir();
  const workspaceDir = join(baseDir, id);

  mkdirSync(workspaceDir, { recursive: true });
  ensureWorkspaceOwnership(workspaceDir);

  getDb().prepare(`
    INSERT INTO users (id, name, workspace_dir, isolation_level) VALUES (?, ?, ?, ?)
  `).run(id, name, workspaceDir, isolationLevel);

  return {
    id,
    name,
    workspaceDir,
    isolationLevel,
    modelPreset: "default",
    createdAt: new Date().toISOString(),
  };
}

export function createUserWithPassword(name: string, password: string, isolationLevel: IsolationLevel = "container"): User {
  const id = randomUUID();
  const baseDir = ensureBaseWorkspacesDir();
  const workspaceDir = join(baseDir, id);

  mkdirSync(workspaceDir, { recursive: true });
  ensureWorkspaceOwnership(workspaceDir);

  getDb().prepare(`
    INSERT INTO users (id, name, workspace_dir, isolation_level, password_hash) VALUES (?, ?, ?, ?, ?)
  `).run(id, name, workspaceDir, isolationLevel, password);

  return {
    id,
    name,
    workspaceDir,
    isolationLevel,
    modelPreset: "default",
    createdAt: new Date().toISOString(),
  };
}

export function getUser(id: string): User | undefined {
  const row = getDb().prepare(`
    SELECT id, name, workspace_dir, isolation_level, model_preset, created_at FROM users WHERE id = ?
  `).get(id) as any;

  if (!row) return undefined;

  return {
    id: row.id,
    name: row.name,
    workspaceDir: normalizeWorkspaceDir(row.workspace_dir),
    isolationLevel: row.isolation_level || "directory",
    modelPreset: row.model_preset || "default",
    createdAt: row.created_at,
  };
}

export function getUserWithAuth(id: string): UserWithAuth | undefined {
  const row = getDb().prepare(`
    SELECT id, name, workspace_dir, isolation_level, model_preset, password_hash, created_at FROM users WHERE id = ?
  `).get(id) as any;

  if (!row) return undefined;

  return {
    id: row.id,
    name: row.name,
    workspaceDir: normalizeWorkspaceDir(row.workspace_dir),
    isolationLevel: row.isolation_level || "directory",
    modelPreset: row.model_preset || "default",
    passwordHash: row.password_hash,
    createdAt: row.created_at,
  };
}

export function getUserByName(name: string): UserWithAuth | undefined {
  const row = getDb().prepare(`
    SELECT id, name, workspace_dir, isolation_level, model_preset, password_hash, created_at FROM users WHERE name = ?
  `).get(name) as any;

  if (!row) return undefined;

  return {
    id: row.id,
    name: row.name,
    workspaceDir: normalizeWorkspaceDir(row.workspace_dir),
    isolationLevel: row.isolation_level || "directory",
    modelPreset: row.model_preset || "default",
    passwordHash: row.password_hash,
    createdAt: row.created_at,
  };
}

export function setUserPassword(id: string, passwordHash: string): void {
  getDb().prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, id);
}

export function getUserByWorkspace(workspaceDir: string): User | undefined {
  return getDb().prepare(`
    SELECT id, name, workspace_dir, created_at FROM users WHERE workspace_dir = ?
  `).get(workspaceDir) as any;
}

export function listUsers(): User[] {
  const rows = getDb().prepare(`
    SELECT id, name, workspace_dir, isolation_level, model_preset, created_at FROM users ORDER BY created_at DESC
  `).all() as any[];

  return rows.map(row => ({
    id: row.id,
    name: row.name,
    workspaceDir: row.workspace_dir,
    isolationLevel: row.isolation_level || "directory",
    modelPreset: row.model_preset || "default",
    createdAt: row.created_at,
  }));
}

export function deleteUser(id: string): void {
  const user = getUser(id);
  if (user && user.id !== "default") {
    // Delete workspace directory
    if (existsSync(user.workspaceDir)) {
      rmSync(user.workspaceDir, { recursive: true, force: true });
    }
    // Delete user's conversations
    getDb().prepare("DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)").run(id);
    getDb().prepare("DELETE FROM conversations WHERE user_id = ?").run(id);
    // Delete user
    getDb().prepare("DELETE FROM users WHERE id = ?").run(id);
  }
}

export function getExecutionEnv(userId: string): ExecutionEnv {
  const user = getUser(userId);
  if (!user) {
    throw new Error(`User not found: ${userId}`);
  }

  return {
    type: user.isolationLevel,
    workspaceDir: user.workspaceDir,
    userName: user.name,
    userId: user.id,
  };
}
