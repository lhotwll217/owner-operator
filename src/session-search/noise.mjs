import path from "node:path";

const TOOL_NAMES = "Bash|Read|Edit|Write|Grep|Glob|Tool|WebFetch|Agent|Skill|Exec|Shell|TodoWrite|Task|TaskCreate|TaskList|TaskUpdate|Todo List|Question|Plan";
const TOOL_HEADER_LINE = new RegExp(`^\\[(?:${TOOL_NAMES})(?::[^\\n]*)?\\]$`);

const rules = [
  {
    category: "skill_body",
    includeOption: "includeSkillBodies",
    pattern: /^\s*Base directory for this skill:\s*(\S+)/,
    replacement: match => `[skill body omitted: ${path.basename(match[1])}]`,
  },
  {
    category: "skill_body",
    includeOption: "includeSkillBodies",
    pattern: /^\s*<skill>\s*<name>([^<]+)<\/name>/,
    replacement: match => `[skill body omitted: ${match[1].trim()}]`,
  },
  { category: "claude_hook_log", pattern: /^\s*Hook name:\s[^\n]+\n+Hook event:\s/ },
  { category: "heartbeat", pattern: /^\s*<heartbeat>\s*<automation_id>/ },
  { category: "task_notification", pattern: /^\s*<task-notification>/ },
  { category: "antigravity_internal", pattern: /^\s*agent_misalignment_response(?:_generation)?\b/ },
  {
    category: "tool_call",
    includeOption: "includeTools",
    harness: "antigravity",
    role: "assistant",
    pattern: /^Created At: \d{4}-\d{2}-\d{2}T\S+\r?\n(?:Completed At: \d{4}-\d{2}-\d{2}T\S+|Tool is running as a background task with task id: )/,
  },
  {
    category: "tool_call",
    includeOption: "includeTools",
    harness: "antigravity",
    role: "system",
    pattern: /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\n]*\s+<SYSTEM_MESSAGE>\s+\[Message\] timestamp=\S+ sender=\S+\/task-\d+ /,
  },
  {
    category: "tool_call",
    includeOption: "includeTools",
    excludeUser: true,
    pattern: /^\s*\{"(?:Path|CommandLine|Query|SearchPath|Target|DirectoryPath|Url)":/,
  },
  {
    category: "tool_call",
    includeOption: "includeTools",
    excludeUser: true,
    pattern: new RegExp(`^\\s*\\[(?:${TOOL_NAMES})(?::|\\])`),
  },
  { category: "compaction_boilerplate", pattern: /^\s*This session is being continued from a previous conversation/ },
  { category: "eval_grader", pattern: /^\s*\[\{"role":"system","content":"You are grading\b/ },
  { category: "eval_grader", pattern: /^\s*This is a fresh, private, closed-packet evaluation\./ },
  { category: "interrupted_stub", pattern: /^\s*\[Request interrupted by user(?:\s+for tool use)?\]\s*$/ },
];

export function classifyMessageNoise(text, { includeTools = false, includeSkillBodies = false, role = "", harness = "" } = {}) {
  const options = { includeTools, includeSkillBodies };
  for (const rule of rules) {
    if (options[rule.includeOption]) continue;
    if (rule.harness && (rule.harness !== harness || rule.role !== role)) continue;
    if (rule.excludeUser && role === "user") continue;
    const match = rule.pattern.exec(text);
    if (match) return {
      category: rule.category,
      ...(rule.replacement ? { replacement: rule.replacement(match) } : {}),
    };
  }
  return null;
}

export function stripInlineToolBlocks(text, { role = "", harness = "" } = {}) {
  if (role === "user") return text;
  const lines = text.split("\n");
  const kept = [];
  let stripped = false;
  let afterToolHeader = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if ((i > 0 || (harness === "antigravity" && role === "assistant")) && TOOL_HEADER_LINE.test(line)) {
      stripped = true;
      afterToolHeader = true;
      continue;
    }
    if (afterToolHeader && /^\$\s/.test(line)) {
      afterToolHeader = false;
      continue;
    }
    afterToolHeader = false;
    kept.push(line);
  }
  return stripped ? kept.join("\n").trim() : text;
}
