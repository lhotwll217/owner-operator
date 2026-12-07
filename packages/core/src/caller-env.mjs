/** Environment variables that name the coding session invoking `oo`, in precedence order:
 * explicit `OO_FROM_SESSION`, then Codex (`CODEX_THREAD_ID`), Claude Code
 * (`CLAUDE_CODE_SESSION_ID`), and Cursor (`CURSOR_CONVERSATION_ID`). OpenCode exports none. */
export const CALLER_SESSION_ENV = Object.freeze([
  "OO_FROM_SESSION",
  "CODEX_THREAD_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CURSOR_CONVERSATION_ID",
]);

/** Every ambient agent/caller identity or policy variable that must not leak into a daemon or
 * hermetic test process started from an agent shell. */
export const AMBIENT_AGENT_ENV = Object.freeze([
  ...CALLER_SESSION_ENV,
  "OO_CALLER_SESSION_ID",
  "OO_CURRENT_SESSION_ID",
  "OO_AGENT",
  "OO_AGENT_RUN_LEASE_ID",
  "OO_RESTRICTED_TOOLS",
]);

/** Delete every ambient agent variable from `env` in place. */
export function scrubAmbientAgentEnv(env = process.env) {
  for (const name of AMBIENT_AGENT_ENV) delete env[name];
}

export function withoutAmbientAgentEnv(env = process.env) {
  const copy = { ...env };
  for (const name of AMBIENT_AGENT_ENV) delete copy[name];
  return copy;
}
