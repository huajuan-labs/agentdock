/**
 * Agent Runner Manager
 *
 * 管理Agent Runner容器的生命周期：
 * - 为每个用户会话创建独立的Runner容器
 * - 通过Docker API管理容器
 * - 提供HTTP客户端与Runner通信
 */
import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {connect} from "node:net";

// Docker Engine API 客户端：通过 Unix socket 直接通信，避免每次 shell exec fork 开销 (~50-100ms)
const DOCKER_SOCKET = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";

function decodeChunked(body: string): string {
  let result = "";
  let i = 0;
  while (i < body.length) {
    const crlf = body.indexOf("\r\n", i);
    if (crlf === -1) break;
    const sizeHex = body.slice(i, crlf).split(";")[0].trim();
    const size = parseInt(sizeHex, 16);
    if (Number.isNaN(size)) break;
    if (size === 0) break; // last chunk
    const dataStart = crlf + 2;
    result += body.slice(dataStart, dataStart + size);
    i = dataStart + size + 2; // skip data + trailing \r\n
  }
  return result;
}

async function dockerRequest(method: string, path: string, body?: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(DOCKER_SOCKET);
    const chunks: Buffer[] = [];
    let statusCode = 0;

    // GET 请求加 cache bust，避免 Docker 客户端缓存 inspect 结果；POST/DELETE 不需要
    const reqPath = method === "GET" && !path.includes("?")
      ? `${path}?t=${Date.now()}`
      : path;
    let req = `${method} ${reqPath} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n`;
    if (body !== undefined) {
      const json = JSON.stringify(body);
      req += `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
    } else {
      req += "\r\n";
    }

    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("end", () => {
      const full = Buffer.concat(chunks).toString();
      // 解析 HTTP 响应
      const headerEnd = full.indexOf("\r\n\r\n");
      if (headerEnd === -1) { reject(new Error("Invalid Docker API response")); return; }
      const headerLines = full.slice(0, headerEnd).split("\r\n");
      const statusLine = headerLines[0];
      statusCode = parseInt(statusLine.split(" ")[1], 10);
      const headers = new Map<string, string>(
        headerLines.slice(1).map(line => {
          const idx = line.indexOf(":");
          return [line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim()];
        })
      );
      let bodyStr = full.slice(headerEnd + 4);

      if (headers.get("transfer-encoding") === "chunked") {
        bodyStr = decodeChunked(bodyStr);
      }

      if (statusCode >= 400) {
        reject(new Error(`Docker API ${statusCode}: ${bodyStr.slice(0, 200)}`));
      } else {
        if (!bodyStr.trim()) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(bodyStr));
        } catch {
          resolve(bodyStr);
        }
      }
    });

    socket.write(req);
  });
}

async function dockerContainerCreate(body: any, name: string): Promise<string> {
  const res = await dockerRequest("POST", `/containers/create?name=${encodeURIComponent(name)}`, body);
  if (!res?.Id) {
    throw new Error("Docker API create container did not return Id");
  }
  return res.Id;
}

async function dockerContainerStart(containerId: string): Promise<void> {
  await dockerRequest("POST", `/containers/${containerId}/start`);
}

async function dockerContainerRemove(containerId: string, force = true): Promise<void> {
  await dockerRequest("DELETE", `/containers/${containerId}?force=${force ? "1" : "0"}`);
}

function getContainerIP(inspect: any): string {
  const ip = inspect?.NetworkSettings?.Networks?.["agentdock_default"]?.IPAddress;
  if (!ip) {
    throw new Error("Failed to get container IP on agentdock_default network");
  }
  return ip;
}

// 不同引擎对应的Runner镜像
const RUNNER_IMAGES: Record<string, string> = {
  "claude-sdk": "agentdock-agent-runner:latest",            // Python + claude_agent_sdk
  "deepagent": "agentdock-agent-runner-deepagent:latest",   // Python + deepagents
  "nanobot": "agentdock-agent-runner-nanobot:latest",       // Python + nanobot
  "openclaw-mini": "agentdock-agent-runner-openclaw-mini:latest",     // TS(openclaw-mini) + Python adapter 桥接
  "hermes": "agentdock-agent-runner-hermes:latest",        // Python + hermes-agent (AIAgent 库模式)
};

/**
 * Phase 6: 参与容器复用判断的不可变签名。
 * userId+engine 之外，model/apiKey/baseUrl/openaiBaseUrl/allowedTools 变了也应重建容器。
 */
function runnerConfigSignature(c: RunnerConfig): string {
  return JSON.stringify({
    userId: c.userId,
    engine: c.engine,
    model: c.model,
    apiKey: c.apiKey,
    baseUrl: c.baseUrl,
    openaiBaseUrl: c.openaiBaseUrl,
    allowedTools: c.allowedTools ?? [],
  });
}

export interface RunnerConfig {
  userId: string;
  userName?: string;
  conversationId: string;
  engine: "claude-sdk" | "deepagent" | "nanobot" | "openclaw-mini" | "hermes";
  workspaceDir: string;
  apiKey: string;
  baseUrl?: string;        // Anthropic 端点（claude-sdk 用）
  openaiBaseUrl?: string;  // OpenAI 端点（deepagent / nanobot 用）
  model?: string;
  allowedTools?: string[]; // Phase 5: 引擎工具集，由 RunnerBackedEngine.runnerConfig 按 ENGINE_TOOLS 填充
}

export interface RunnerInstance {
  id: string;
  containerId: string;
  host: string;
  port: number;
  config: RunnerConfig;
  createdAt: Date;
  lastUsedAt: Date;
  // 已经把完整历史"喂"给 SDK 的 conversationId 集合
  // SDK 持久化客户端在该 conv 上已有上下文，后续消息只需发增量
  seededConversations: Set<string>;
  // 是否已完成首次健康检查（warm pool 复用时跳过）
  healthChecked: boolean;
}

// 运行中的Runner实例映射
const activeRunners = new Map<string, RunnerInstance>();

// 预热池：空闲的Runner实例
const warmPool = new Map<string, RunnerInstance>();

// 防止同用户同引擎并发创建多个Runner
const creatingRunners = new Map<string, Promise<RunnerInstance>>();

// 预热配置
const WARM_POOL_MIN_SIZE = 1; // 保持至少 1 个预热实例
const WARM_POOL_CHECK_INTERVAL = 30000; // 每 30 秒检查一次

// 空闲清理配置
const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 分钟无活动则清理
const IDLE_CHECK_INTERVAL = 5 * 60 * 1000; // 每 5 分钟检查一次
let idleCleanupTimer: NodeJS.Timeout | null = null;

// 资源上限
const MAX_ACTIVE_RUNNERS = parseInt(process.env.MAX_RUNNERS ?? "20", 10);

// 预热实例的默认配置（使用默认workspace和API key）
interface WarmPoolConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

let warmPoolConfig: WarmPoolConfig | null = null;
let warmPoolTimer: NodeJS.Timeout | null = null;

/**
 * 启动Agent Runner容器
 */
export async function startRunner(config: RunnerConfig): Promise<RunnerInstance> {
  const runnerId = `runner-${config.userId}-${Date.now()}`;

  // 构建容器名称：包含用户名和引擎名
  const userSlug = (config.userName || config.userId).slice(0, 12).replace(/[^a-zA-Z0-9-]/g, "-");
  const containerName = `agentdock-${userSlug}-${config.engine}-${randomUUID().slice(0, 6)}`;

  // 准备环境变量
  const env = [
    `PORT=8080`,
    `WORKSPACE_DIR=/workspace`,
    `ANTHROPIC_API_KEY=${config.apiKey}`,
    `ANTHROPIC_AUTH_TOKEN=${config.apiKey}`,
    `OPENAI_API_KEY=${config.apiKey}`,
    `PYTHONUNBUFFERED=1`,
    `MODEL=${config.model || "claude-sonnet-4-6"}`,
  ];
  if (config.baseUrl) {
    env.push(`ANTHROPIC_BASE_URL=${config.baseUrl}`);
  }
  if (config.openaiBaseUrl) {
    env.push(`OPENAI_BASE_URL=${config.openaiBaseUrl}`);
  }

  const createBody = {
    Image: RUNNER_IMAGES[config.engine] || RUNNER_IMAGES["claude-sdk"],
    ExposedPorts: { "8080/tcp": {} },
    Env: env,
    WorkingDir: "/app",
    HostConfig: {
      Binds: [`${config.workspaceDir}:/workspace:rw`],
      NetworkMode: "agentdock_default",
      Memory: 512 * 1024 * 1024,
      NanoCpus: 500000000,
      AutoRemove: true,
      // 安全加固（与 sandbox 路径对齐）：丢弃几乎所有 capabilities + 禁止提权 +
      // 限制进程数。保留 SETUID/SETGID——entrypoint 的 setpriv 切换到 runner 用户
      // 需要它们，全 drop 会让 setresuid 失败、runner 启动即崩。详见 SECURITY.md。
      CapDrop: ["ALL"],
      CapAdd: ["SETUID", "SETGID"],
      SecurityOpt: ["no-new-privileges"],
      PidsLimit: 256,
    },
  };

  try {
    console.log(`[RunnerManager] Starting runner ${runnerId}`);

    const containerId = await dockerContainerCreate(createBody, containerName);
    await dockerContainerStart(containerId);

    // 通过 Docker Engine API 获取容器在 agentdock_default 网络中的内部 IP，
    // 避免端口映射和 host.docker.internal 的 NAT/DNS 开销。
    const inspect = await dockerRequest("GET", `/containers/${containerId}/json`);
    const host = getContainerIP(inspect);
    const port = 8080;

    console.log(`[RunnerManager] Runner ${runnerId} allocated internal IP ${host}:${port}`);

    // 等待Runner启动
    await waitForRunner(host, port, 30000);

    const now = new Date();
    const runner: RunnerInstance = {
      id: runnerId,
      containerId,
      host,
      port,
      config,
      createdAt: now,
      lastUsedAt: now,
      seededConversations: new Set<string>(),
      healthChecked: true, // 刚通过健康检查
    };

    activeRunners.set(runnerId, runner);

    console.log(`[RunnerManager] Runner ${runnerId} started, container: ${containerId.slice(0, 12)}`);

    return runner;
  } catch (error: any) {
    throw new Error(`Failed to start runner: ${error.message}`);
  }
}

/**
 * 等待Runner启动
 * 通过容器在 agentdock_default 网络中的内部 IP 直接访问，避免宿主机端口映射。
 */
async function waitForRunner(host: string, port: number, timeoutMs: number): Promise<void> {
  const startTime = Date.now();
  const checkInterval = 50; // 50ms 间隔，平均快 25ms 发现就绪
  const url = `http://${host}:${port}/health`;

  while (Date.now() - startTime < timeoutMs) {
    try {
      // 用 native fetch 替代 shell exec curl，省掉每次 50-100ms 的进程 fork
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 500);
      const res = await fetch(url, { signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const health = await res.json() as { status?: string };
        if (health.status === "ok") {
          console.log(`[RunnerManager] Health check passed (${Date.now() - startTime}ms)`);
          return;
        }
      }
    } catch {
      // 还没准备好，继续轮询
    }
    await new Promise(r => setTimeout(r, checkInterval));
  }

  throw new Error(`Runner failed to start within ${timeoutMs}ms`);
}

/**
 * 停止Runner容器
 */
export async function stopRunner(runnerId: string): Promise<void> {
  const runner = activeRunners.get(runnerId);
  if (!runner) {
    return;
  }

  try {
    // 打印调用栈来追踪谁在调用 stopRunner
    console.log(`[RunnerManager] Stopping runner ${runnerId}`);
    console.log(`[RunnerManager] Stack trace: ${new Error().stack?.split('\n').slice(2, 5).join('\n')}`);
    await dockerContainerRemove(runner.containerId, true);
    activeRunners.delete(runnerId);
    console.log(`[RunnerManager] Runner ${runnerId} stopped`);
  } catch (error: any) {
    if (error.message?.includes("No such container")) {
      // 容器已经被清理，只需从内存中移除
      activeRunners.delete(runnerId);
      return;
    }
    console.error(`[RunnerManager] Failed to stop runner ${runnerId}:`, error.message);
  }
}

/**
 * 获取Runner实例
 */
export function getRunner(runnerId: string): RunnerInstance | undefined {
  return activeRunners.get(runnerId);
}

/**
 * 获取或创建Runner（每个用户一个）
 *
 * 优化路径：
 * 1. 同用户同引擎 → 复用已有容器（<1ms）
 * 2. warm pool 有预热容器 → 切换 workspace 复用（<500ms）
 * 3. 冷启动 → 创建新容器（5-10s）
 */
export async function getOrCreateRunner(config: RunnerConfig): Promise<RunnerInstance> {
  const t0 = Date.now();
  // 更新预热配置（用于后续预热）
  warmPoolConfig = { apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model };

  // 路径 1：查找用户已有的Runner（信任缓存，跳过 docker inspect 以节省 200-500ms）
  // Phase 6: 比对 configSignature，避免配置变了（model/apiKey/baseUrl/allowedTools）还复用旧容器。
  const sig = runnerConfigSignature(config);
  for (const [runnerId, runner] of activeRunners) {
    if (runner.config.userId === config.userId && runner.config.engine === config.engine) {
      if (runnerConfigSignature(runner.config) !== sig) {
        console.log(`[RunnerManager] Config changed for ${config.userId}:${config.engine}, recreating`);
        await stopRunner(runnerId).catch(() => {});
        break;
      }
      runner.lastUsedAt = new Date();
      console.log(`[Perf] reuse runner ${runnerId}: ${Date.now() - t0}ms`);
      return runner;
    }
  }

  // 路径 1.5：同用户同引擎正在创建中，复用创建 Promise，避免并发创建多个容器
  const creationKey = `${config.userId}:${config.engine}`;
  const inFlight = creatingRunners.get(creationKey);
  if (inFlight) {
    const runner = await inFlight;
    runner.lastUsedAt = new Date();
    console.log(`[Perf] await in-flight runner: ${Date.now() - t0}ms`);
    return runner;
  }

  const creationPromise = doCreateRunner(config, t0);
  creatingRunners.set(creationKey, creationPromise);
  try {
    return await creationPromise;
  } finally {
    creatingRunners.delete(creationKey);
  }
}

async function doCreateRunner(config: RunnerConfig, t0: number): Promise<RunnerInstance> {
  // 资源上限检查：超过则先清理最旧的空闲 Runner
  if (activeRunners.size >= MAX_ACTIVE_RUNNERS) {
    await evictOldestIdleRunner();
    if (activeRunners.size >= MAX_ACTIVE_RUNNERS) {
      throw new Error(`Runner capacity reached (${MAX_ACTIVE_RUNNERS}); please retry later`);
    }
  }

  // 路径 2：从 warm pool 复用已就绪的容器，通过 /switch-workspace 切换工作目录
  const warmRunner = warmPool.get(config.engine);
  if (warmRunner) {
    warmPool.delete(config.engine);
    try {
      await switchWorkspace(warmRunner, config);
      // 更新 runner config 为用户实际配置
      warmRunner.config = config;
      warmRunner.lastUsedAt = new Date();
      warmRunner.seededConversations = new Set<string>();
      activeRunners.set(warmRunner.id, warmRunner);
      console.log(`[Perf] warm pool reuse: ${Date.now() - t0}ms`);
      // 后台补充 warm pool
      scheduleWarmPoolRefill(config.engine);
      return warmRunner;
    } catch (err: any) {
      // 切换失败，丢弃 warm 容器，回退到冷启动
      console.warn(`[RunnerManager] Warm pool switch failed, falling back: ${err.message}`);
      dockerContainerRemove(warmRunner.containerId, true).catch(() => {});
    }
  }

  // 路径 3：冷启动
  const r = await startRunner(config);
  console.log(`[Perf] new runner: ${Date.now() - t0}ms`);
  return r;
}

/**
 * 向预热容器的 Runner 发送 /switch-workspace 请求，动态切换工作目录
 * Runner 端会清除旧的 client/agent 缓存，更新 WORKSPACE_DIR，链接用户 skills
 */
async function switchWorkspace(runner: RunnerInstance, config: RunnerConfig): Promise<void> {
  // warm 容器挂载了 {workspaceBase}:/workspace_root
  // config.workspaceDir 是宿主路径如 {workspaceBase}/users/{userId}
  // 容器内对应 /workspace_root/users/{userId}
  const workspaceBase = resolve(process.env.WORKSPACE_DIR ?? "./workspace");
  const relativePath = config.workspaceDir.slice(workspaceBase.length);
  const containerWorkspaceDir = `/workspace_root${relativePath}`;

  const url = `http://${runner.host}:${runner.port}/switch-workspace`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspaceDir: containerWorkspaceDir,
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      openaiBaseUrl: config.openaiBaseUrl,
      model: config.model,
      allowedTools: config.allowedTools,
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`switch-workspace failed: ${res.status}`);
  }
}

/**
 * 驱逐最旧的空闲 Runner（按 lastUsedAt 排序）
 */
async function evictOldestIdleRunner(): Promise<void> {
  let oldest: RunnerInstance | null = null;
  for (const runner of activeRunners.values()) {
    if (!oldest || runner.lastUsedAt < oldest.lastUsedAt) {
      oldest = runner;
    }
  }
  if (oldest) {
    console.log(`[RunnerManager] Evicting oldest idle runner ${oldest.id}`);
    await stopRunner(oldest.id);
  }
}

/**
 * 清理超过 IDLE_TIMEOUT_MS 无活动的 Runner
 */
async function cleanupIdleRunners(): Promise<void> {
  const now = Date.now();
  const toRemove: string[] = [];
  for (const [id, runner] of activeRunners) {
    if (now - runner.lastUsedAt.getTime() > IDLE_TIMEOUT_MS) {
      toRemove.push(id);
    }
  }
  for (const id of toRemove) {
    console.log(`[RunnerManager] Cleaning up idle runner ${id} (idle > ${IDLE_TIMEOUT_MS / 60000}min)`);
    await stopRunner(id);
  }
  if (toRemove.length > 0) {
    console.log(`[RunnerManager] Cleaned up ${toRemove.length} idle runner(s); ${activeRunners.size} active`);
  }
}

/**
 * 启动空闲 Runner 清理后台任务
 */
export function startIdleCleanup(): void {
  if (idleCleanupTimer) return;
  console.log(`[RunnerManager] Starting idle cleanup (timeout=${IDLE_TIMEOUT_MS / 60000}min, check=${IDLE_CHECK_INTERVAL / 60000}min)`);
  idleCleanupTimer = setInterval(() => cleanupIdleRunners().catch(err =>
    console.error(`[RunnerManager] Idle cleanup error: ${err.message}`)
  ), IDLE_CHECK_INTERVAL);
}

/**
 * 停止空闲 Runner 清理
 */
export function stopIdleCleanup(): void {
  if (idleCleanupTimer) {
    clearInterval(idleCleanupTimer);
    idleCleanupTimer = null;
  }
}

/**
 * 清理孤儿 Runner 容器：上一次 agentdock 进程留下的、本进程内存里没有记录的容器。
 * 通过容器名前缀过滤（agentdock-*、agentdock-warm-*）。
 * 在 agentdock 启动时调用一次。
 */
export async function cleanupOrphanRunners(): Promise<void> {
  try {
    // 通过 Docker Engine API 找所有以 agentdock- 开头的运行中容器
    const filters = encodeURIComponent(JSON.stringify({ name: ["agentdock-"] }));
    const containers: Array<{ Id: string; Names: string[] }> = await dockerRequest(
      "GET",
      `/containers/json?filters=${filters}`
    );
    const orphanContainers = containers.filter(c => {
      const name = c.Names[0]?.replace(/^\//, "") || "";
      if (!name) return false;
      if (name.startsWith("agentdock-agentdock")) return false;
      if (name.startsWith("agentdock-litellm")) return false;
      if (name.startsWith("agentdock-agent-runner")) return false;
      // warm 容器名形如 agentdock-warm-...；会话容器名形如 agentdock-<user>-<engine>-...
      // 动态遍历 RUNNER_IMAGES，新增引擎无需改这里。
      if (name.startsWith("agentdock-warm-")) return true;
      for (const engine of Object.keys(RUNNER_IMAGES)) {
        if (name.includes(`-${engine}-`)) return true;
      }
      return false;
    });
    if (orphanContainers.length === 0) {
      console.log(`[RunnerManager] No orphan runners to clean up`);
      return;
    }
    console.log(`[RunnerManager] Cleaning up ${orphanContainers.length} orphan runner container(s)...`);
    await Promise.all(
      orphanContainers.map(c => dockerContainerRemove(c.Id, true).catch(() => {}))
    );
    console.log(`[RunnerManager] Orphan cleanup done`);
  } catch (err: any) {
    console.error(`[RunnerManager] Orphan cleanup failed: ${err.message}`);
  }
}

/**
 * 启动预热池后台检查
 */
export function startWarmPoolMonitor(): void {
  if (warmPoolTimer) return;

  console.log(`[RunnerManager] Starting warm pool monitor`);
  warmPoolTimer = setInterval(() => refillWarmPool(), WARM_POOL_CHECK_INTERVAL);

  // 立即执行一次
  refillWarmPool();
}

/**
 * 停止预热池后台检查
 */
export function stopWarmPoolMonitor(): void {
  if (warmPoolTimer) {
    clearInterval(warmPoolTimer);
    warmPoolTimer = null;
  }
}

/**
 * 补充预热池
 */
async function refillWarmPool(): Promise<void> {
  if (!warmPoolConfig) return;

  for (const engine of Object.keys(RUNNER_IMAGES)) {
    if (!warmPool.has(engine) && warmPool.size < WARM_POOL_MIN_SIZE) {
      try {
        console.log(`[RunnerManager] Pre-warming runner for ${engine}`);
        const runner = await createWarmRunner(engine, warmPoolConfig);
        warmPool.set(engine, runner);
        console.log(`[RunnerManager] Warm runner ready: ${runner.id}`);
      } catch (err: any) {
        console.error(`[RunnerManager] Failed to pre-warm ${engine}: ${err.message}`);
      }
    }
  }
}

/**
 * 安排后台补充预热实例
 */
function scheduleWarmPoolRefill(engine: string): void {
  setTimeout(() => {
    if (!warmPool.has(engine) && warmPoolConfig) {
      createWarmRunner(engine, warmPoolConfig)
        .then(runner => {
          warmPool.set(engine, runner);
          console.log(`[RunnerManager] Warm runner refilled: ${runner.id}`);
        })
        .catch(err => console.error(`[RunnerManager] Failed to refill warm runner: ${err.message}`));
    }
  }, 1000);
}

/**
 * 创建预热实例
 *
 * 挂载宿主 workspace 基础目录到容器的 /workspace_root，
 * 这样复用时 /switch-workspace 可以指向 /workspace_root/users/{userId}，
 * 不需要重建容器。
 */
async function createWarmRunner(engine: string, config: WarmPoolConfig): Promise<RunnerInstance> {
  const runnerId = `runner-warm-${engine}-${Date.now()}`;
  const containerName = `agentdock-warm-${engine.slice(0, 8)}-${randomUUID().slice(0, 6)}`;

  const env = [
    `PORT=8080`,
    `WORKSPACE_DIR=/workspace`,  // 默认值，复用时通过 /switch-workspace 更新
    `ANTHROPIC_API_KEY=${config.apiKey}`,
    `ANTHROPIC_AUTH_TOKEN=${config.apiKey}`,
    `PYTHONUNBUFFERED=1`,
    `MODEL=${config.model || "claude-sonnet-4-6"}`,
  ];

  if (config.baseUrl) {
    env.push(`ANTHROPIC_BASE_URL=${config.baseUrl}`);
  }

  // 挂载宿主 workspace 基础目录 + 默认用户目录
  // 复用时 /switch-workspace 会更新 WORKSPACE_DIR 指向实际用户子目录
  const workspaceBase = resolve(process.env.WORKSPACE_DIR ?? "./workspace");
  const createBody = {
    Image: RUNNER_IMAGES[engine] || RUNNER_IMAGES["claude-sdk"],
    ExposedPorts: { "8080/tcp": {} },
    Env: env,
    WorkingDir: "/app",
    HostConfig: {
      Binds: [
        `${workspaceBase}:/workspace_root:rw`,  // 整个 workspace 基础目录
        `${workspaceBase}:/workspace:rw`,        // 默认挂载，复用时通过 /switch-workspace 更新 cwd
      ],
      NetworkMode: "agentdock_default",
      Memory: 512 * 1024 * 1024,
      NanoCpus: 500000000,
      AutoRemove: true,
      // 安全加固（与主路径 + sandbox 对齐）：cap-drop ALL + no-new-privileges + pids 限。
      // 保留 SETUID/SETGID：entrypoint 的 setpriv 切 runner 用户需要它们。
      CapDrop: ["ALL"],
      CapAdd: ["SETUID", "SETGID"],
      SecurityOpt: ["no-new-privileges"],
      PidsLimit: 256,
    },
  };

  const containerId = await dockerContainerCreate(createBody, containerName);
  await dockerContainerStart(containerId);

  // 通过 Docker Engine API 获取容器内部 IP，直接内网通信
  const inspect = await dockerRequest("GET", `/containers/${containerId}/json`);
  const host = getContainerIP(inspect);
  const port = 8080;

  await waitForRunner(host, port, 30000);

  const now = new Date();
  return {
    id: runnerId,
    containerId,
    host,
    port,
    config: {
      userId: "warm",
      conversationId: "",
      engine: engine as any,
      workspaceDir: `${workspaceBase}`,  // 记录基础目录，复用时计算用户子目录
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
    },
    createdAt: now,
    lastUsedAt: now,
    seededConversations: new Set<string>(),
    healthChecked: true, // 刚通过健康检查
  };
}

/**
 * 清理所有Runner
 */
export async function cleanupAllRunners(): Promise<void> {
  console.log(`[RunnerManager] Cleaning up ${activeRunners.size} runners`);
  const promises = Array.from(activeRunners.keys()).map(id => stopRunner(id));
  await Promise.all(promises);
}

/**
 * 向Runner发送任务
 */
export async function runTask(runner: RunnerInstance, prompt: string, options: any = {}): Promise<any> {
  runner.lastUsedAt = new Date();
  const url = `http://${runner.host}:${runner.port}/run`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, options }),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Runner task failed: ${error}`);
  }

  return response.json();
}

/**
 * 流式任务
 */
export async function* streamTask(runner: RunnerInstance, prompt: string, options: any = {}): AsyncGenerator<any> {
  runner.lastUsedAt = new Date();
  const url = `http://${runner.host}:${runner.port}/run-stream`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, options }),
  });

  if (!response.ok) {
    throw new Error(`Runner stream failed: ${response.statusText}`);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("No response body");
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    // 解析SSE格式的数据
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      if (line.startsWith("data: ")) {
        try {
          const data = JSON.parse(line.slice(6));
          yield data;
        } catch {
          // 忽略解析错误
        }
      }
    }
  }
}
