import type { AgentRunStatus } from "./agent-runs";

/** Closed scheduler vocabulary shared by clients, state, and the daemon runtime. */
export enum ScheduleKind {
  At = "at",
  Every = "every",
  Cron = "cron",
  NeedsYou = "needs-you",
  RunFinished = "run-finished",
}

export enum ScheduledPayloadKind {
  Prompt = "prompt",
  Command = "command",
}

export enum ScheduleRunStatus {
  Running = "running",
  Completed = "completed",
  Failed = "failed",
  Interrupted = "interrupted",
}

export enum ScheduleRunTrigger {
  Scheduled = "scheduled",
  Manual = "manual",
  NeedsYou = "needs-you",
  RunFinished = "run-finished",
}

export enum AgentToolId {
  Bash = "bash",
  Edit = "edit",
  Find = "find",
  Grep = "grep",
  Ls = "ls",
  Read = "read",
  Write = "write",
}

/** Tool ids retired for `oo` verbs (adr/0001-agent-uses-its-own-cli.md). The agent reaches
 * those verbs through bash, so a stored `toolsAllow` naming one is migrated to bash. */
export const RETIRED_AGENT_TOOL_IDS: readonly string[] = [
  "get_current_session_state",
  "mark_thread_done",
  "query_database",
  "schedule_prompt",
  "manage_schedule",
  "delegate_agent",
  "manage_agent_run",
  "get_harness_details",
  "manage_delegated_baseline",
  "use_worktree",
];

/** `tools` with each retired id replaced by bash, order kept, duplicates dropped. */
export function withoutRetiredAgentTools(tools: readonly string[]): AgentToolId[] {
  return [...new Set(tools.map((tool) => RETIRED_AGENT_TOOL_IDS.includes(tool) ? AgentToolId.Bash : tool))] as AgentToolId[];
}

export type ScheduleTrigger =
  | { kind: ScheduleKind.At; at: string }
  | { kind: ScheduleKind.Every; everyMs: number; anchorMs: number }
  | { kind: ScheduleKind.Cron; expression: string; timeZone: string }
  | { kind: ScheduleKind.NeedsYou }
  | { kind: ScheduleKind.RunFinished };

export interface ScheduledPromptPayload {
  kind: ScheduledPayloadKind.Prompt;
  prompt: string;
  toolsAllow?: readonly AgentToolId[];
}

export interface ScheduledCommandPayload {
  kind: ScheduledPayloadKind.Command;
  argv: readonly [string, ...string[]];
}

export type ScheduledPayload = ScheduledPromptPayload | ScheduledCommandPayload;

export interface ScheduleDefinition {
  id: string;
  name: string;
  enabled: boolean;
  trigger: ScheduleTrigger;
  payload: ScheduledPayload;
  /** Absolute working directory captured when the job is created. */
  cwd: string;
  timeoutSeconds: number;
  /** Monotonic optimistic-concurrency token for future-trigger mutations. */
  revision: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string | null;
}

export type ScheduleCreateInput = Pick<
  ScheduleDefinition,
  "name" | "enabled" | "trigger" | "payload" | "cwd" | "timeoutSeconds"
>;

export interface ScheduleExecutionResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  transcriptId?: string;
}

/** Runtime request passed from the scheduler to the isolated Pi prompt harness. */
export interface ScheduledPromptRunRequest {
  payload: ScheduledPromptPayload;
  cwd: string;
  schedule: ScheduleDefinition;
  runId: string;
  signal: AbortSignal;
  triggerContext?: ScheduleTriggerContext;
}

export interface NeedsYouTriggerContext {
  threadIds: readonly string[];
  observedThrough: string;
}

export interface ScheduledTimeTriggerContext {
  scheduledFor: string | null;
  startedAfterMs: number;
  missedOccurrences: number;
}

/** Thin on purpose: the woken caller reads the rest with `oo runs get <runId>`. */
export interface RunFinishedTriggerContext {
  runId: string;
  status: Exclude<AgentRunStatus, AgentRunStatus.Pending | AgentRunStatus.Running>;
  origin: string | null;
  finishedAt: string;
}

export type ScheduleTriggerContext =
  | NeedsYouTriggerContext
  | ScheduledTimeTriggerContext
  | RunFinishedTriggerContext;

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  trigger: ScheduleRunTrigger;
  status: ScheduleRunStatus;
  scheduledFor: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdoutTail: string | null;
  stderrTail: string | null;
  error: string | null;
  transcriptId: string | null;
  attemptCount: 1;
}

/** A run as a list shows it, without its output. */
export interface ScheduleRunSummary
  extends Pick<ScheduleRun, "id" | "scheduleId" | "status" | "startedAt" | "finishedAt" | "error"> {
  /** The first line of the run's output; null when it printed nothing. */
  preview: string | null;
  /** The run failed or printed something, and the owner has not opened it or a later run. */
  unread: boolean;
}
