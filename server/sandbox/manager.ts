/**
 * Sandbox Manager
 *
 * Caches Sandbox instances per user (similar to Runner manager).
 * Without this, DeepAgent creates+destroys a sandbox container per message,
 * adding ~1.5s cold start to every message.
 */
import type { Sandbox, SandboxConfig } from "./types.js";
import { createSandbox } from "./index.js";

interface CachedSandbox {
  sandbox: Sandbox;
  userId: string;
  workspaceDir: string;
  lastUsedAt: Date;
}

const activeSandboxes = new Map<string, CachedSandbox>();

const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const IDLE_CHECK_INTERVAL = 5 * 60 * 1000; // 5 minutes
let idleCleanupTimer: NodeJS.Timeout | null = null;
const MAX_ACTIVE_SANDBOXES = parseInt(process.env.MAX_SANDBOXES ?? "20", 10);

function key(userId: string, workspaceDir: string): string {
  return `${userId}::${workspaceDir}`;
}

/**
 * Get or create a Sandbox for the given user, reusing if cached.
 */
export async function getOrCreateSandbox(config: SandboxConfig): Promise<Sandbox> {
  const k = key(config.userId, config.workspaceDir);
  const cached = activeSandboxes.get(k);
  if (cached) {
    cached.lastUsedAt = new Date();
    return cached.sandbox;
  }

  if (activeSandboxes.size >= MAX_ACTIVE_SANDBOXES) {
    await evictOldestIdleSandbox();
    if (activeSandboxes.size >= MAX_ACTIVE_SANDBOXES) {
      throw new Error(`Sandbox capacity reached (${MAX_ACTIVE_SANDBOXES}); please retry later`);
    }
  }

  const sandbox = await createSandbox(config);
  activeSandboxes.set(k, {
    sandbox,
    userId: config.userId,
    workspaceDir: config.workspaceDir,
    lastUsedAt: new Date(),
  });
  console.log(`[SandboxManager] Created sandbox for ${config.userId} (${activeSandboxes.size} active)`);
  return sandbox;
}

/**
 * Mark a sandbox as recently used (call this on every request).
 */
export function touchSandbox(userId: string, workspaceDir: string): void {
  const cached = activeSandboxes.get(key(userId, workspaceDir));
  if (cached) cached.lastUsedAt = new Date();
}

/**
 * Drop a specific sandbox (e.g. on user logout).
 */
export async function dropSandbox(userId: string, workspaceDir: string): Promise<void> {
  const k = key(userId, workspaceDir);
  const cached = activeSandboxes.get(k);
  if (!cached) return;
  activeSandboxes.delete(k);
  await cached.sandbox.destroy().catch(() => {});
  console.log(`[SandboxManager] Dropped sandbox ${k}`);
}

async function evictOldestIdleSandbox(): Promise<void> {
  let oldest: CachedSandbox | null = null;
  let oldestKey: string | null = null;
  for (const [k, c] of activeSandboxes) {
    if (!oldest || c.lastUsedAt < oldest.lastUsedAt) {
      oldest = c;
      oldestKey = k;
    }
  }
  if (oldest && oldestKey) {
    console.log(`[SandboxManager] Evicting oldest idle sandbox ${oldestKey}`);
    activeSandboxes.delete(oldestKey);
    await oldest.sandbox.destroy().catch(() => {});
  }
}

async function cleanupIdleSandboxes(): Promise<void> {
  const now = Date.now();
  const toRemove: string[] = [];
  for (const [k, c] of activeSandboxes) {
    if (now - c.lastUsedAt.getTime() > IDLE_TIMEOUT_MS) {
      toRemove.push(k);
    }
  }
  for (const k of toRemove) {
    const cached = activeSandboxes.get(k);
    if (!cached) continue;
    activeSandboxes.delete(k);
    await cached.sandbox.destroy().catch(() => {});
    console.log(`[SandboxManager] Cleaned up idle sandbox ${k}`);
  }
  if (toRemove.length > 0) {
    console.log(`[SandboxManager] Cleaned up ${toRemove.length} idle sandbox(es); ${activeSandboxes.size} active`);
  }
}

export function startSandboxIdleCleanup(): void {
  if (idleCleanupTimer) return;
  console.log(`[SandboxManager] Starting idle cleanup (timeout=${IDLE_TIMEOUT_MS / 60000}min, check=${IDLE_CHECK_INTERVAL / 60000}min)`);
  idleCleanupTimer = setInterval(() => cleanupIdleSandboxes().catch(err =>
    console.error(`[SandboxManager] Idle cleanup error: ${err.message}`)
  ), IDLE_CHECK_INTERVAL);
}

export function stopSandboxIdleCleanup(): void {
  if (idleCleanupTimer) {
    clearInterval(idleCleanupTimer);
    idleCleanupTimer = null;
  }
}

export async function cleanupAllSandboxes(): Promise<void> {
  console.log(`[SandboxManager] Cleaning up ${activeSandboxes.size} sandboxes`);
  const promises = Array.from(activeSandboxes.values()).map(c => c.sandbox.destroy().catch(() => {}));
  activeSandboxes.clear();
  await Promise.all(promises);
}
