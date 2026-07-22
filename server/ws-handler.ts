import { WebSocket, WebSocketServer } from "ws";
import { runAgent, type AgentEvent } from "./agent-bridge.js";
import { createSession, restoreSession, type ActiveSession } from "./session-store.js";
import { insertMessage } from "./db/index.js";
import { verifyToken } from "./auth/index.js";
import { getOrCreateRunner } from "./runner/index.js";
import { config } from "./config.js";

// Pre-warm 用户的独立 Runner 容器，让第一条消息无冷启。
// 所有 Runner-backed 引擎（claude-sdk / deepagent / nanobot）都预热。
function prewarmRunnerForSession(session: ActiveSession): void {
  if (session.executionEnv.type !== "container") return;
  // 任何走 Runner 容器的引擎都预热；新增引擎无需改这里。
  const isClaude = session.engine === "claude-sdk";

  const userId = session.executionEnv.workspaceDir.split("/").pop() || "default";

  getOrCreateRunner({
    userId,
    userName: session.executionEnv.userName,
    conversationId: session.conversationId,
    engine: session.engine as "claude-sdk" | "deepagent" | "nanobot" | "hermes",
    workspaceDir: session.executionEnv.workspaceDir,
    apiKey: isClaude ? config.anthropicApiKey : config.openaiApiKey,
    baseUrl: isClaude ? config.anthropicBaseUrl : undefined,
    openaiBaseUrl: isClaude ? undefined : config.openaiBaseUrl,
    model: config.model,
  }).then(r => console.log(`[WS] Pre-warmed ${session.engine} runner ${r.id}`))
    .catch(err => console.warn(`[WS] Pre-warm runner failed: ${err.message}`));
}

export function setupWebSocket(wss: WebSocketServer) {
  wss.on("connection", (ws) => {
    let session: ActiveSession | null = null;
    let abortController: AbortController | null = null;
    let authenticatedUserId: string | null = null;

    ws.on("message", async (raw) => {
      let data: any;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        send(ws, { type: "error", message: "Invalid JSON" });
        return;
      }

      if (data.type === "init") {
        // Verify auth token if provided
        if (data.token) {
          const payload = verifyToken(data.token);
          if (payload) {
            authenticatedUserId = payload.userId;
          } else {
            send(ws, { type: "error", message: "Invalid or expired token" });
            return;
          }
        }

        // Use authenticated userId or require login
        const userId = authenticatedUserId || data.userId;
        if (!userId) {
          send(ws, { type: "error", message: "Authentication required" });
          return;
        }

        if (data.conversationId) {
          const restored = restoreSession(data.conversationId);
          if (restored) {
            session = restored;
            if (typeof data.thinking === "boolean") session.thinking = data.thinking;
            send(ws, { type: "session_init", sessionId: session.sdkSessionId, conversationId: session.conversationId, engine: session.engine, thinking: session.thinking });
            prewarmRunnerForSession(session);
            return;
          }
        }

        try {
          const engine = (data.engine as string) || "claude-sdk";
          session = createSession(engine, userId);
          if (typeof data.thinking === "boolean") session.thinking = data.thinking;
          send(ws, { type: "session_init", conversationId: session.conversationId, engine: session.engine, thinking: session.thinking });
          prewarmRunnerForSession(session);
        } catch (err: any) {
          console.error(`[WS] Failed to create session: ${err.message}`);
          send(ws, { type: "error", message: `Failed to create session: ${err.message}` });
        }
        return;
      }

      if (data.type === "set_thinking" && session) {
        session.thinking = !!data.thinking;
        return;
      }

      if (data.type === "user_message" && session) {
        const content = data.content ?? "";
        if (!content.trim()) return;

        insertMessage({ conversation_id: session.conversationId, role: "user", content });

        abortController?.abort();
        abortController = new AbortController();

        try {
          for await (const event of runAgent(session.conversationId, content, session.engine, session.executionEnv, { thinking: session.thinking })) {
            if (abortController.signal.aborted) break;
            send(ws, event);
          }
        } catch (err: any) {
          send(ws, { type: "error", message: err.message ?? "Agent error" });
        }
        return;
      }

      if (data.type === "stop") {
        abortController?.abort();
        return;
      }
    });

    ws.on("close", () => {
      abortController?.abort();
    });
  });
}

function send(ws: WebSocket, event: AgentEvent) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(event));
  }
}
