/**
 * REST agent-run 路由（Phase 4）。
 *
 * POST /api/agent/run — 非 WS 入口触发 agent，SSE 返回事件流。
 * 复用 runAgent（agent-bridge），事件经 MessageBus 广播；这里 subscribe 后转 SSE。
 * 为 Phase 7 的 cron 和外部 API 调用打地基。
 */
import type { Express, Request, Response } from "express";
import { verifyToken, extractToken } from "../auth/index.js";
import { getUser, getExecutionEnv } from "../db/users.js";
import { createConversation } from "../db/index.js";
import { runAgent } from "../agent-bridge.js";
import type { AgentEvent } from "../engines/types.js";

export function registerAgentRunRoutes(app: Express): void {
  app.post("/api/agent/run", async (req: Request, res: Response) => {
    // 鉴权：必须带有效 token
    const token = extractToken(req.headers.authorization);
    const payload = token ? verifyToken(token) : null;
    if (!payload) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const user = getUser(payload.userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const engine = (req.body?.engine as string) || "claude-sdk";
    const content = (req.body?.content as string) || "";
    const thinking = !!req.body?.thinking;
    const conversationId = (req.body?.conversationId as string) || `rest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    if (!content.trim()) {
      res.status(400).json({ error: "content is required" });
      return;
    }

    // 确保 conversation 记录存在（messages 表有 FK 约束到 conversations）
    createConversation(conversationId, engine, user.id);

    // SSE
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const send = (event: AgentEvent) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const executionEnv = getExecutionEnv(user.id);
      for await (const event of runAgent(
        conversationId,
        content,
        engine,
        executionEnv,
        { thinking },
      )) {
        send(event);
      }
    } catch (err: any) {
      send({ type: "error", message: err.message ?? "Agent error" });
    } finally {
      res.end();
    }
  });
}
