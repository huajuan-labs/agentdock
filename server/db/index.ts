import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "../config.js";
import { migrateUserTables } from "./users.js";

let db: Database.Database;

export function getDb(): Database.Database {
  if (db) return db;

  mkdirSync(dirname(config.dbPath), { recursive: true });
  db = new Database(config.dbPath);
  db.pragma("journal_mode = WAL");
  migrate(db);
  migrateUserTables();
  return db;
}

function migrate(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      sdk_session_id TEXT,
      engine TEXT NOT NULL DEFAULT 'claude-sdk',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat',
      tool_name TEXT,
      tool_arguments TEXT,
      tool_result TEXT,
      tool_ok INTEGER,
      timestamp TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
  `);

  // Migration: add engine column if missing (for existing databases)
  const cols = db.pragma("table_info(conversations)") as { name: string }[];
  if (!cols.some(c => c.name === "engine")) {
    db.exec("ALTER TABLE conversations ADD COLUMN engine TEXT NOT NULL DEFAULT 'claude-sdk'");
  }
}

export function createConversation(id: string, engine: string = "claude-sdk", userId: string = "default"): void {
  getDb().prepare("INSERT INTO conversations (id, engine, user_id) VALUES (?, ?, ?)").run(id, engine, userId);
}

export function getConversation(id: string): { id: string; sdk_session_id: string | null; engine: string; user_id: string | null } | undefined {
  return getDb().prepare("SELECT id, sdk_session_id, engine, user_id FROM conversations WHERE id = ?").get(id) as any;
}

export function setSdkSessionId(conversationId: string, sdkSessionId: string): void {
  getDb()
    .prepare("UPDATE conversations SET sdk_session_id = ?, updated_at = datetime('now') WHERE id = ?")
    .run(sdkSessionId, conversationId);
}

export function insertMessage(msg: {
  conversation_id: string;
  role: string;
  content: string;
  kind?: string;
  tool_name?: string;
  tool_arguments?: string;
  tool_result?: string;
  tool_ok?: boolean;
}): void {
  getDb()
    .prepare(
      `INSERT INTO messages (conversation_id, role, content, kind, tool_name, tool_arguments, tool_result, tool_ok)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      msg.conversation_id,
      msg.role,
      msg.content,
      msg.kind ?? "chat",
      msg.tool_name ?? null,
      msg.tool_arguments ?? null,
      msg.tool_result ?? null,
      msg.tool_ok === true ? 1 : msg.tool_ok === false ? 0 : null
    );
}

export function getMessages(conversationId: string): any[] {
  return getDb().prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id").all(conversationId);
}

export function listConversations(userId?: string): any[] {
  if (userId) {
    return getDb().prepare(`
      SELECT c.*, m.content as first_msg
      FROM conversations c
      LEFT JOIN messages m ON m.conversation_id = c.id AND m.role = 'user' AND m.kind = 'chat'
        AND m.id = (SELECT MIN(id) FROM messages WHERE conversation_id = c.id AND role = 'user' AND kind = 'chat')
      WHERE c.user_id = ?
      ORDER BY c.updated_at DESC LIMIT 50
    `).all(userId);
  }
  return getDb().prepare(`
    SELECT c.*, m.content as first_msg
    FROM conversations c
    LEFT JOIN messages m ON m.conversation_id = c.id AND m.role = 'user' AND m.kind = 'chat'
      AND m.id = (SELECT MIN(id) FROM messages WHERE conversation_id = c.id AND role = 'user' AND kind = 'chat')
    ORDER BY c.updated_at DESC LIMIT 50
  `).all();
}

export function deleteConversation(id: string): void {
  getDb().prepare("DELETE FROM messages WHERE conversation_id = ?").run(id);
  getDb().prepare("DELETE FROM conversations WHERE id = ?").run(id);
}
