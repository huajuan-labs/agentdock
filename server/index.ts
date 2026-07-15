import "dotenv/config";
import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import { resolve } from "node:path";
import { config } from "./config.js";
import { setupWebSocket } from "./ws-handler.js";
import { getDb, listConversations, getMessages, deleteConversation } from "./db/index.js";
import { listEngines } from "./engines/index.js";
import { createUserWithPassword, getUser, getUserByName, getUserWithAuth, listUsers, deleteUser, seedDefaultAdmin, setUserPassword, type IsolationLevel } from "./db/users.js";
import { generateToken, verifyToken, hashPassword, verifyPassword, extractToken } from "./auth/index.js";
import { startWarmPoolMonitor, startIdleCleanup, cleanupOrphanRunners } from "./runner/index.js";
import { startSandboxIdleCleanup } from "./sandbox/manager.js";
import { registerAgentConfigRoutes } from "./routes/agent-config.js";
import { registerAgentRunRoutes } from "./routes/agent-run.js";

// Prevent unhandled rejections from crashing the server
process.on("unhandledRejection", (reason) => {
  console.error("[Server] Unhandled rejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[Server] Uncaught exception:", err);
});

const app = express();
app.use(express.json({ limit: "10mb" }));
const server = createServer(app);

// Agent 配置 + 技能管理 API
registerAgentConfigRoutes(app);
registerAgentRunRoutes(app);


const wss = new WebSocketServer({ server, path: "/ws" });
setupWebSocket(wss);

// Auth routes
app.post("/api/auth/register", async (req, res) => {
  const { name, password, isolationLevel } = req.body;

  if (!name || !password) {
    res.status(400).json({ error: "Name and password are required" });
    return;
  }

  if (password.length < 6) {
    res.status(400).json({ error: "password must be at least 6 characters" });
    return;
  }

  // Check if user already exists
  const existing = getUserByName(name);
  if (existing) {
    res.status(409).json({ error: "User already exists" });
    return;
  }

  const level = (isolationLevel as IsolationLevel) || "container";
  const passwordHash = await hashPassword(password);
  const user = createUserWithPassword(name, passwordHash, level);
  const token = generateToken(user);

  res.json({ user, token });
});

app.post("/api/auth/login", async (req, res) => {
  const { name, password } = req.body;

  if (!name || !password) {
    res.status(400).json({ error: "Name and password are required" });
    return;
  }

  const user = getUserByName(name);
  if (!user || !user.passwordHash) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  const token = generateToken(user);
  res.json({
    user: { id: user.id, name: user.name, workspaceDir: user.workspaceDir, isolationLevel: user.isolationLevel },
    token
  });
});

app.get("/api/auth/me", (req: any, res) => {
  const token = extractToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "No token provided" });
    return;
  }

  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  const user = getUser(payload.userId);
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  res.json(user);
});

// Change password for the authenticated user (requires current password).
app.post("/api/auth/change-password", async (req: any, res) => {
  const token = extractToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "No token provided" });
    return;
  }

  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  const { currentpassword, newpassword } = req.body ?? {};
  if (!currentpassword || !newpassword) {
    res.status(400).json({ error: "currentpassword and newpassword are required" });
    return;
  }
  if (newpassword.length < 6) {
    res.status(400).json({ error: "New password must be at least 6 characters" });
    return;
  }

  const user = getUserWithAuth(payload.userId);
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }

  // 账号无密码（如 default 占位用户）禁止通过此接口设密，防止误用。
  if (!user.passwordHash) {
    res.status(403).json({ error: "This account cannot change password here" });
    return;
  }

  const valid = await verifyPassword(currentpassword, user.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Current password is incorrect" });
    return;
  }

  const newHash = await hashPassword(newpassword);
  setUserPassword(user.id, newHash);
  res.json({ ok: true });
});

// User routes (require auth for creation/deletion)
app.get("/api/users", (_req, res) => {
  res.json(listUsers());
});

app.get("/api/users/:id", (req, res) => {
  const user = getUser(req.params.id);
  if (!user) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  res.json(user);
});

app.delete("/api/users/:id", (req: any, res) => {
  const token = extractToken(req.headers.authorization);
  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  if (req.params.id === "default") {
    res.status(400).json({ error: "Cannot delete default user" });
    return;
  }

  deleteUser(req.params.id);
  res.json({ ok: true });
});

// API routes
app.get("/api/conversations", (req: any, res) => {
  // Prefer authenticated user, fallback to query param
  const token = extractToken(req.headers.authorization);
  let userId = req.query.userId as string | undefined;

  if (token) {
    const payload = verifyToken(token);
    if (payload) {
      userId = payload.userId;
    }
  }

  res.json(listConversations(userId));
});

app.get("/api/engines", (_req, res) => {
  res.json(listEngines());
});

app.get("/api/conversations/:id/messages", (req, res) => {
  res.json(getMessages(req.params.id));
});

app.delete("/api/conversations/:id", (req, res) => {
  deleteConversation(req.params.id);
  res.json({ ok: true });
});

const webDir = resolve(import.meta.dirname, "..", "web", "build");
app.use(express.static(webDir));
app.get("/{*splat}", (_req, res) => {
  res.sendFile(resolve(webDir, "index.html"));
});

getDb();
// 首次启动种入默认管理员账号 admin/123456（已存在则跳过）。
seedDefaultAdmin();

server.listen(config.port, () => {
  console.log(`Myclaw running at http://localhost:${config.port}`);
  console.log(`  Model: ${config.model}`);
  console.log(`  Provider: ${config.anthropicBaseUrl}`);
  console.log(`  Workspace: ${config.workspaceDir}`);

  // 清理上一进程留下的孤儿 Runner 容器
  cleanupOrphanRunners();
  // 启动预热池监控
  startWarmPoolMonitor();
  // 启动空闲 Runner 清理
  startIdleCleanup();
  // 启动空闲 Sandbox 清理
  startSandboxIdleCleanup();
});
