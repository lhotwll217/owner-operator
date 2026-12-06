export type CallerSessionEnvKey =
  | "OO_FROM_SESSION"
  | "CODEX_THREAD_ID"
  | "CLAUDE_CODE_SESSION_ID"
  | "CURSOR_CONVERSATION_ID";

export type AmbientAgentEnvKey =
  | CallerSessionEnvKey
  | "OO_CALLER_SESSION_ID"
  | "OO_CURRENT_SESSION_ID"
  | "OO_AGENT"
  | "OO_AGENT_RUN_LEASE_ID"
  | "OO_RESTRICTED_TOOLS";

export const CALLER_SESSION_ENV: readonly CallerSessionEnvKey[];
export const AMBIENT_AGENT_ENV: readonly AmbientAgentEnvKey[];

export function scrubAmbientAgentEnv<T extends Record<string, string | undefined>>(env?: T): T;
export function withoutAmbientAgentEnv(env?: Record<string, string | undefined>): Record<string, string | undefined>;
