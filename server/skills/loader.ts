/**
 * Skills loader — 目录式统一管理
 *
 * 路径规范（与引擎无关）：
 *   - 系统技能：/app/system-skills/<name>/SKILL.md
 *   - 用户技能：${workspaceDir}/skills/<name>/SKILL.md
 *
 * 加载顺序：先 system，再 user。同名 user 覆盖 system。
 * 注入策略（progressive disclosure）：
 *   - 元数据（name + description）永久写入 systemPrompt
 *   - body 仅在用户消息中以 /skill-name 触发时追加
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, join } from "node:path";

export interface Skill {
  name: string;
  description?: string;
  body: string;
  dir: string;          // 技能目录绝对路径，方便后续访问 scripts/assets
  source: "system" | "user";
}

const SYSTEM_SKILLS_DIR = process.env.SYSTEM_SKILLS_DIR ?? "/app/system-skills";

function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const m = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!m) return { meta: {}, body: content };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: m[2] };
}

function readSkillDir(dir: string, fallbackName: string, source: "system" | "user"): Skill | null {
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(skillFile)) return null;
  try {
    const raw = readFileSync(skillFile, "utf-8");
    const { meta, body } = parseFrontmatter(raw);
    return {
      name: meta.name || fallbackName,
      description: meta.description,
      body: body.trim(),
      dir,
      source,
    };
  } catch {
    return null;
  }
}

function scanSkillsRoot(rootDir: string, source: "system" | "user"): Skill[] {
  if (!existsSync(rootDir)) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(rootDir)) {
    const dir = join(rootDir, entry);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const skill = readSkillDir(dir, entry, source);
    if (skill) skills.push(skill);
  }
  return skills;
}

/**
 * 加载所有可用技能：system + user，user 覆盖同名 system。
 */
export function loadSkills(workspaceDir: string): Skill[] {
  const system = scanSkillsRoot(SYSTEM_SKILLS_DIR, "system");
  const user = scanSkillsRoot(resolve(workspaceDir, "skills"), "user");
  // user 优先，同名覆盖
  const byName = new Map<string, Skill>();
  for (const s of system) byName.set(s.name, s);
  for (const s of user) byName.set(s.name, s);
  return Array.from(byName.values());
}

/**
 * Progressive disclosure：只把 metadata（name + description + 路径）写入 systemPrompt。
 * 模型根据 description 判断要不要用，要用就通过 Read tool 读取 SKILL.md。
 *
 * 这是 DeepAgents 的标准做法，跟 SDK 自带 SkillsMiddleware 行为一致。
 */
export function formatSkillsForPrompt(skills: Skill[]): string {
  if (skills.length === 0) return "";
  const lines = [
    "",
    "## Available Skills",
    "",
    "Each skill is a markdown file with detailed instructions. Read the SKILL.md file using the Read tool when a skill is relevant to the user's task.",
    "",
  ];
  for (const s of skills) {
    const skillPath = join(s.dir, "SKILL.md");
    lines.push(`- **${s.name}**: ${s.description || "(no description)"}`);
    lines.push(`  - Path: \`${skillPath}\``);
  }
  lines.push("");
  lines.push("Users may also explicitly trigger a skill by writing `/skill-name` in their message. When that happens, the skill's full instructions appear below for direct use without needing to read the file.");
  return lines.join("\n");
}

/**
 * Slash 显式触发：用户消息含 /skill-name 时，把对应 skill 的完整 body 拼到 systemPrompt。
 * 这是标准 progressive disclosure 之外的 UX 快捷方式，跟自动选择不冲突。
 */
export function expandInvokedSkills(skills: Skill[], userMessage: string): string {
  if (skills.length === 0) return "";
  const invoked: Skill[] = [];
  for (const s of skills) {
    const re = new RegExp(`(^|\\s)/${s.name}(\\b|\\s|$)`);
    if (re.test(userMessage)) invoked.push(s);
  }
  if (invoked.length === 0) return "";
  const parts = ["", "## Invoked Skill Instructions", ""];
  for (const s of invoked) {
    parts.push(`### /${s.name}`, "", s.body, "");
  }
  return parts.join("\n");
}
