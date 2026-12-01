import type { AgentRun, AgentRunCreateInput, AgentRunEffort, AgentRunHarness, AgentRunLogRecord } from "./agent-runs";
import type { DelegatedBaseline, DelegatedBaselineApproval } from "./delegated-baselines";
import type { ParentAgentStateView } from "./agent-state";
import type { GatewayEvent } from "./events";
import type { ScheduleCreateInput, ScheduleDefinition, ScheduleRun } from "./scheduling";
import type { SessionSection, Snooze } from "./session-state";
import type { ThreadState, ThreadSurface } from "./status";
import type {
  ResolveWorktreeCwdRequest,
  ResolveWorktreeCwdResult,
  UseWorktreeRequest,
  UseWorktreeResult,
} from "./worktrees";

export const DEFAULT_DAEMON_PORT = 47711;

export interface DaemonInfo {
  port: number;
  pid: number;
  startedAt: string;
  fingerprint: string;
  authToken: string;
}

export interface DaemonHealth {
  ok: true;
  port: number;
  pid: number;
  startedAt: string;
  fingerprint: string;
  stale: boolean;
  /** The checkout the daemon runs from. Only a client from this checkout may replace it. */
  repoRoot: string;
}

export interface DaemonReady {
  ready: boolean;
  setupRequired: boolean;
  modules: {
    state: boolean;
    sessionMonitor: boolean;
    scheduler: boolean;
    gateway: boolean;
  };
}

/** Stable client projection. SQLite-specific fields stay behind the state seam. */
export interface SessionStateRow {
  id: string;
  source: string;
  repo: string;
  /** Current task cwd; a durable worktree selection overrides transcript provenance. */
  project: string | null;
  app: string;
  /** The Owner Operator surface the session began on; null for other harnesses. */
  surface: ThreadSurface | null;
  topic: string;
  generatedTopic: string;
  ownerTitle: string | null;
  /** Latest generated recap. Null until one exists; it is retained verbatim while refreshing. */
  statusSummary: string | null;
  /** A newer message, child, or working change is not reflected in `statusSummary` yet. */
  statusSummaryPending: boolean;
  state: ThreadState;
  stateSince: string;
  lastActive: string;
  lastActiveAt: string | null;
  createdAt: string | null;
  lastMessageAt: string | null;
  diffAdded: number | null;
  diffDeleted: number | null;
  /** Set when this thread is a delegated run's child session: the delegating thread's id. */
  parentThreadId: string | null;
  /** Outside caller that started this session's delegated run, such as `grok-bot`. A row with an
   * origin is a root even when its run names a parent. */
  origin: string | null;
  /** The row comes from an origin run's ledger entry because its transcript is not indexed yet.
   * There is no thread to mark done, snooze, or rename until it is. */
  awaitingTranscript: boolean;
  /** Display section. Rows arrive in display order; a child carries its parent's section. */
  section: SessionSection;
  /** Nesting under a visible delegated parent; 0 for a root. */
  depth: number;
  /** The owner's snooze while it holds; null otherwise. */
  snooze: Snooze | null;
  /** Deep link that opens this session in its own app; null when none is verified. */
  link: string | null;
}

export interface EnrichmentCandidate extends SessionStateRow {
  enrichedThroughMessageAt: string | null;
  children: Array<{ id: string; source: string; lastMessageAt: string | null; runId: string; status: AgentRun["status"] }>;
}

export interface MarkThreadsDoneResult {
  marked: SessionStateRow[];
  alreadyDoneIds: string[];
  missingIds: string[];
}

export enum DatabaseQueryAction {
  ListTables = "list_tables",
  DescribeTable = "describe_table",
  Query = "query",
}

export type DatabaseQueryRequest =
  | { action: DatabaseQueryAction.ListTables }
  | { action: DatabaseQueryAction.DescribeTable; table: string }
  | { action: DatabaseQueryAction.Query; sql: string };

export type DatabaseQueryResponse = unknown;

/** Inputs of one harness-details observation; the daemon runs it and returns the snapshot. */
export interface HarnessDetailsRequest {
  harnesses?: AgentRunHarness[];
  inspect?: Array<{ harness: AgentRunHarness; model: string; effort: AgentRunEffort | null }>;
  includeBaselineCandidates?: boolean;
}

export type HarnessDetailsResponse = unknown;

/** A read-only baseline proposal: what is approved, what the harness would choose unpinned, and
 * whether they differ. Its shape is src/agent-runs/launch-config.ts DelegatedBaselineProposal. */
export type DelegatedBaselineProposalResponse = unknown;

/** One privacy-aware transcript search, run by the daemon through the session-search wrapper. */
export interface SessionSearchRequest {
  /** The wrapper's own flags, forwarded unchanged. */
  args: string[];
  /** External coding session that is asking; excluded from open-ended discovery. */
  callerSessionId?: string | null;
  /** The Owner Operator session that is asking; excluded from open-ended discovery. */
  currentSessionId?: string | null;
  /** Absolute caller working directory; relative wrapper paths resolve from it. */
  cwd?: string;
}

export interface SessionSearchResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface GatewayApi {
  health(): Promise<DaemonHealth>;
  ready(): Promise<DaemonReady>;
  /** The main widget's rows, or only the rows that began on `surface`. */
  sessionState(surface?: ThreadSurface): Promise<SessionStateRow[]>;
  markDone(ids: readonly string[]): Promise<MarkThreadsDoneResult>;
  renameThread(id: string, title: string): Promise<void>;
  poll(options?: { reconcile?: Array<{ id: string; lastMessageAt: string }> }): Promise<{ ok: true; queuedIds: string[] }>;
  listSchedules(): Promise<ScheduleDefinition[]>;
  createSchedule(input: ScheduleCreateInput): Promise<ScheduleDefinition>;
  updateSchedule(id: string, input: ScheduleCreateInput): Promise<ScheduleDefinition>;
  deleteSchedule(id: string): Promise<{ ok: true }>;
  runSchedule(id: string): Promise<ScheduleRun>;
  /** Shared, surface-independent delegated-run presentation derived from durable rows. */
  agentState(parentThreadId?: string): Promise<ParentAgentStateView>;
  listAgentRuns(parentThreadId?: string): Promise<AgentRun[]>;
  agentRun(id: string): Promise<AgentRun>;
  delegateAgent(input: AgentRunCreateInput): Promise<AgentRun>;
  cancelAgentRun(id: string): Promise<AgentRun>;
  retryAgentRun(id: string): Promise<AgentRun>;
  resumeAgentRun(id: string, task: string): Promise<AgentRun>;
  /** A run's durable event log from GET /agent-runs/:id/events: replayed after `after`, then
   * tailed until the terminal record unless `follow` is false. Ends early if the stream drops. */
  agentRunLog(
    id: string,
    options?: { after?: number; follow?: boolean; signal?: AbortSignal },
  ): AsyncIterable<{ seq: number | null; record: AgentRunLogRecord }>;
  queryDatabase(request: DatabaseQueryRequest): Promise<DatabaseQueryResponse>;
  /** One ephemeral harness observation, run by the daemon that owns probe processes. */
  harnessDetails(request: HarnessDetailsRequest): Promise<HarnessDetailsResponse>;
  /** Discover the harness's unpinned candidate and compare it with the approved baseline; never saves. */
  proposeBaseline(harness: AgentRunHarness): Promise<DelegatedBaselineProposalResponse>;
  /** Persist exactly the owner-approved model and effort (null allowed) as the harness baseline. */
  approveBaseline(harness: AgentRunHarness, approval: DelegatedBaselineApproval): Promise<DelegatedBaseline>;
  sessionSearch(request: SessionSearchRequest): Promise<SessionSearchResult>;
  useWorktree(request: UseWorktreeRequest): Promise<UseWorktreeResult>;
  resolveWorktreeCwd(request: ResolveWorktreeCwdRequest): Promise<ResolveWorktreeCwdResult>;
  /** Connection callbacks bracket each live SSE stream, including replacement reconnects. */
  subscribe(
    listener: (event: GatewayEvent) => void,
    onConnected?: () => void,
    onDisconnected?: () => void,
  ): () => void;
  close(): void;
}

export type { GatewayEvent } from "./events";
