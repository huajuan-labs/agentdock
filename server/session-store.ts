import { randomUUID } from "node:crypto";
import { createConversation, getConversation, setSdkSessionId } from "./db/index.js";
import { getExecutionEnv, type ExecutionEnv } from "./db/users.js";

export interface ActiveSession {
  conversationId: string;
  sdkSessionId: string | null;
  engine: string;
  userId: string;
  executionEnv: ExecutionEnv;
  lastActive: number;
  createdAt: number;
  thinking: boolean;
}

const sessions = new Map<string, ActiveSession>();

export function createSession(engine: string = "claude-sdk", userId: string = "default"): ActiveSession {
  const id = randomUUID();
  createConversation(id, engine, userId);

  const executionEnv = getExecutionEnv(userId);
  const session: ActiveSession = {
    conversationId: id,
    sdkSessionId: null,
    engine,
    userId,
    executionEnv,
    lastActive: Date.now(),
    createdAt: Date.now(),
    thinking: false,
  };
  sessions.set(id, session);
  return session;
}

export function getSession(id: string): ActiveSession | undefined {
  return sessions.get(id);
}

export function restoreSession(id: string): ActiveSession | undefined {
  if (sessions.has(id)) return sessions.get(id);
  const conv = getConversation(id);
  if (!conv) return undefined;

  const userId = (conv as any).user_id || "default";
  const executionEnv = getExecutionEnv(userId);

  const session: ActiveSession = {
    conversationId: id,
    sdkSessionId: conv.sdk_session_id,
    engine: conv.engine || "claude-sdk",
    userId,
    executionEnv,
    lastActive: Date.now(),
    createdAt: Date.now(),
    thinking: false,
  };
  sessions.set(id, session);
  return session;
}

export function setSdkSession(conversationId: string, sdkSessionId: string): void {
  const session = sessions.get(conversationId);
  if (session) session.sdkSessionId = sdkSessionId;
  setSdkSessionId(conversationId, sdkSessionId);
}

export function setThinking(conversationId: string, thinking: boolean): void {
  const session = sessions.get(conversationId);
  if (session) session.thinking = thinking;
}
