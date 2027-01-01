import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveRepo } from "../../packages/core/src/session-cwd.mjs";
import {
  AGENT_HARNESS_DESCRIPTORS,
  AGENT_RUN_EFFORTS,
  AgentRunStatus,
  RETIRED_AGENT_TOOL_IDS,
  ScheduledPayloadKind,
  ScheduleKind,
  ScheduleRunStatus,
  ScheduleRunTrigger,
  arrangeSessionState,
  formatRelative,
  harnessIdentityObservation,
  isSessionBoilerplate,
  SESSION_HOST_DESCRIPTORS,
  withoutRetiredAgentTools,
  type AgentRun,
  type AgentRunActivityUpdate,
  type AgentRunHarness,
  type AgentRunEffort,
  type AgentRunRole,
  type AgentRunOutcome,
  type AgentRunLogRecord,
  type AgentRunResultRecord,
  type AgentRunStreamEvent,
  type ScheduleDefinition,
  type RunFinishedTriggerContext,
  type ScheduleRun,
  type ScheduleRunSummary,
  type ScheduleTriggerContext,
  type ScheduledPayload,
  type ScheduledPromptPayload,
  type ScheduleTrigger,
  type SessionStateRow,
  type SurfaceFilter,
  type Snooze,
  type ThreadDetails,
  type ThreadEnrichment,
  type ThreadState,
  type ThreadSurface,
  type ChatTurnEnd,
  type EnrichmentCandidate,
  type RegisteredWorktree,
  DEFAULT_AGENT_RUN_EVENT_LOG_MAX_BYTES,
} from "@owner-operator/core";
import { stateDatabasePath } from "../shared/paths";

export { type SessionStateRow } from "@owner-operator/core";

const AGENT_RUN_EFFORT_SQL = AGENT_RUN_EFFORTS.map((effort) => `'${effort}'`).join(", ");

/** How long a working session's assessment stands before it is made again. The owner asked for
 * roughly four minutes: long enough not to re-read a turn constantly, short enough that a row
 * they are watching keeps up with it. */
const WORKING_REASSESS_MS = 4 * 60 * 1_000;

/** The statuses a run holds while its child is live. Every other status is terminal
 * (`AGENT_RUN_TERMINAL_STATUSES`). One list keeps the active and finished predicates below from
 * drifting apart. */
const LIVE_AGENT_RUN_STATUS_SQL = `('${AgentRunStatus.Pending}', '${AgentRunStatus.Running}')`;

/** When one run's delegated work ended. `finished_at` is that moment for a status the run
 * reached through its own lifecycle. For `interrupted` and `lost` it is instead the clock of the
 * sweep that noticed, which runs whenever the next daemon starts and can land long after the
 * child stopped, even after the owner has continued the session. The sweep's clock says nothing
 * about the child, so those two statuses use the run's own last evidence of activity, the same
 * watermark the lost sweep itself reads. */
const AGENT_RUN_WORK_ENDED_SQL = `CASE
  WHEN ended_run.status IN ('${AgentRunStatus.Interrupted}', '${AgentRunStatus.Lost}')
    THEN COALESCE(ended_run.last_activity_at, ended_run.started_at, ended_run.created_at)
  ELSE ended_run.finished_at
END`;

/** Every thread with a live run somewhere below it, found by walking each live run's lineage
 * upward through the runs that issued its ancestors. Delegation nests to depth 5, so a check on
 * immediate children alone would let a thread with live work two levels down go Done and take
 * the live branch's last visible ancestor with it. `UNION` ends the walk even if the recorded
 * lineage ever cycles. */
const THREADS_ABOVE_LIVE_RUN_SQL = `(
  WITH RECURSIVE ancestor(thread_id) AS (
    SELECT live_run.parent_thread_id FROM agent_runs live_run
     WHERE live_run.status IN ${LIVE_AGENT_RUN_STATUS_SQL} AND live_run.parent_thread_id IS NOT NULL
    UNION
    SELECT issuing_run.parent_thread_id FROM agent_runs issuing_run
     JOIN ancestor ON issuing_run.child_session_id = ancestor.thread_id
     WHERE issuing_run.parent_thread_id IS NOT NULL
  )
  SELECT thread_id FROM ancestor
)`;

/** One State-owned definition of live delegated work below a thread, at any depth. Every
 * persisted owner-attention projection embeds this predicate instead of growing a parallel run
 * lifecycle. */
const HAS_LIVE_WORK_BELOW_SQL = `t.id IN ${THREADS_ABOVE_LIVE_RUN_SQL}`;

/** This thread is a delegated child, every run that issued it has reached a terminal status, and
 * no run below it is live. The run ledger is the only place that knows the child's work ended. A
 * transcript scan sees a yielded turn, and the classifier that writes `thread_details` guessed
 * `idle` or `needs-you`, which left the owner marking each finished child Done by hand.
 *
 * Nothing is written for this state, and it is released the way an owner Done mark is, by a
 * message newer than the mark. The mark here is the end of the child's last run, so continuing
 * that child by hand in its own harness wakes the row. A missing `last_message_at` compares as
 * older, the convention the snooze hold already uses. */
const CHILD_RUN_FINISHED_SQL = `(EXISTS (
  SELECT 1 FROM agent_runs issuing_run WHERE issuing_run.child_session_id = t.id
) AND NOT EXISTS (
  SELECT 1 FROM agent_runs live_run
  WHERE live_run.child_session_id = t.id AND live_run.status IN ${LIVE_AGENT_RUN_STATUS_SQL}
) AND COALESCE(t.last_message_at, '') <= (
  SELECT MAX(${AGENT_RUN_WORK_ENDED_SQL}) FROM agent_runs ended_run WHERE ended_run.child_session_id = t.id
) AND NOT ${HAS_LIVE_WORK_BELOW_SQL})`;

/** The session is the child of a live run an outside caller started. The ledger, not the
 * transcript, knows that run is still going. */
const HAS_ACTIVE_ORIGIN_RUN_SQL = `EXISTS (
  SELECT 1 FROM agent_runs origin_run
  WHERE origin_run.child_session_id = t.id AND origin_run.origin IS NOT NULL
    AND origin_run.status IN ${LIVE_AGENT_RUN_STATUS_SQL}
)`;

/** Live work below outranks the finished run that issued this thread, so Done never hides
 * delegated work still in flight. */
const EFFECTIVE_THREAD_STATE_SQL = `CASE
  WHEN detail.state = 'done' THEN 'done'
  WHEN ${HAS_LIVE_WORK_BELOW_SQL} OR ${HAS_ACTIVE_ORIGIN_RUN_SQL} THEN 'working'
  WHEN ${CHILD_RUN_FINISHED_SQL} THEN 'done'
  ELSE detail.state
END`;

const AWAITING_HOLDS_SQL = `COALESCE(t.awaiting_through_message_at = t.last_message_at, 0)`;

const OWNER_VISIBLE_THREAD_STATE_SQL = `CASE
  WHEN detail.state != 'done' AND ${AWAITING_HOLDS_SQL} THEN 'working'
  ELSE ${EFFECTIVE_THREAD_STATE_SQL}
END`;

/** An owner snooze holds until its instant passes on the injected clock (`$now`) or a message
 * newer than the one it was set against lands, the same release rule as owner Done. */
const SNOOZE_HOLDS_SQL = `(t.snoozed_through_message_at IS NOT NULL
  AND COALESCE(t.last_message_at, '') <= t.snoozed_through_message_at
  AND (t.snoozed_until IS NULL OR t.snoozed_until > $now))`;

/** A parent's delegated runs, read from the ledger. A child the monitor never scanned, such as
 * one under another harness home, still appears, with its run's harness and no message time. */
const CHILD_EVIDENCE_SQL = `(SELECT json_group_array(json_object(
  'id', id, 'source', source, 'lastMessageAt', last_message_at, 'runId', run_id, 'status', status
)) FROM (
  SELECT run.child_session_id AS id, COALESCE(child.source, run.harness) AS source, child.last_message_at,
    run.id AS run_id, run.status
  FROM agent_runs run LEFT JOIN threads child ON child.id = run.child_session_id
  WHERE run.parent_thread_id = t.id AND run.child_session_id IS NOT NULL
  ORDER BY run.status IN ('${AgentRunStatus.Pending}', '${AgentRunStatus.Running}') DESC,
    run.created_at DESC, run.id
))`;

export function defaultDbPath(): string {
  return stateDatabasePath();
}

export interface ThreadObservation {
  id: string;
  repo?: string;
  project?: string;
  app?: string;
  source?: string;
  transcriptPath?: string;
  createdAt?: string;
  lastActiveAt?: string;
  lastMessageAt?: string;
  rawTopic?: string;
  state: ThreadState;
  diffAdded?: number;
  diffDeleted?: number;
  /** Deep link into the session's own app. Every observation replaces it; absent clears it. */
  link?: string | null;
  /** Creation surface of a product session. Every observation replaces it, so a session that
   * moves to an external store reads NULL. */
  surface?: ThreadSurface | null;
  /** A widget chat's latest assistant reply and turn outcome. Every observation replaces them. */
  lastReplyAt?: string | null;
  lastReplyText?: string | null;
  lastTurnState?: ChatTurnEnd | null;
}

export interface ThreadResolutionRow {
  id: string;
  state: ThreadState;
  lastMessageAt: string | null;
  enrichedThroughMessageAt: string | null;
  enrichedWhileWorking: boolean;
  enrichedChildren: string;
  enrichmentContract: number;
  childrenEvidence: string;
}

export interface StatusSummaryRevision {
  version: number;
  createdAt: string;
  statusSummary: string;
  /** Message index this revision was written from, under a tool-inclusive read. */
  bookmarkIndex: number | null;
}

export interface DetailsRow {
  threadId: string;
  version: number;
  createdAt: string;
  writtenBy: "poll" | "model" | "owner";
  state: ThreadState;
  topic: string | null;
  statusSummary: string | null;
  /** Message index this revision was written from, under a tool-inclusive read. */
  bookmarkIndex: number | null;
  bookmarkMessageAt: string | null;
}

/** One widget chat on the Chats tab. Attention is the chat's own assessment: delegated
 * work below it does not turn a chat waiting on the owner into Working. */
export interface WidgetChatRow {
  id: string;
  title: string;
  /** The latest reply's text; null before the first reply. */
  preview: string | null;
  attention: "needs-you" | "idle";
  done: boolean;
  /** A reply landed after the latest one the owner viewed in the widget. */
  unread: boolean;
  createdAt: string | null;
  lastMessageAt: string | null;
  /** The `through` a seen mark sends once the owner has viewed this reply. */
  lastReplyAt: string | null;
  /** How the latest turn ended; null while a started turn has no end entry, whether it runs or the
   * daemon lost it. A stopped or failed follow-up leaves `preview` on the previous reply, so the
   * Chats tab reads the outcome here. A question asked outside a daemon turn reads as completed. */
  lastTurnState: ChatTurnEnd | null;
}

export type ChatSeenOutcome = "advanced" | "unchanged" | "missing";

export interface RecordScanResult {
  added: boolean;
  stateChanged: { from: ThreadState; to: ThreadState } | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  repo TEXT,
  project TEXT,
  app TEXT,
  source TEXT,
  transcript_path TEXT,
  created_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  last_active_at TEXT,
  last_message_at TEXT,
  last_checked_at TEXT,
  diff_added INTEGER,
  diff_deleted INTEGER,
  raw_topic TEXT,
  owner_title TEXT,
  snoozed_until TEXT,
  snoozed_through_message_at TEXT,
  awaiting_through_message_at TEXT,
  link TEXT,
  surface TEXT,
  last_reply_at TEXT,
  last_reply_text TEXT,
  last_turn_state TEXT,
  seen_through_reply_at TEXT,
  enriched_through_message_at TEXT,
  enriched_while_working INTEGER NOT NULL DEFAULT 0,
  enrichment_contract INTEGER NOT NULL DEFAULT 0,
  last_enriched_at TEXT
);

CREATE TABLE IF NOT EXISTS thread_details (
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  written_by TEXT NOT NULL CHECK (written_by IN ('poll', 'model', 'owner')),
  state TEXT NOT NULL CHECK (state IN ('needs-you', 'working', 'idle', 'done')),
  topic TEXT,
  status_summary TEXT,
  bookmark_index INTEGER,
  bookmark_message_at TEXT,
  PRIMARY KEY (thread_id, version)
);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL,
  trigger_kind TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  payload_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  cwd TEXT NOT NULL,
  timeout_seconds INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  next_run_at TEXT,
  deleted_at TEXT,
  seen_through_run_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_schedules_due
  ON schedules(enabled, next_run_at) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id),
  trigger TEXT NOT NULL,
  trigger_context_json TEXT,
  payload_snapshot_json TEXT NOT NULL,
  cwd TEXT NOT NULL,
  timeout_seconds INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  scheduled_for TEXT,
  started_at TEXT,
  finished_at TEXT,
  exit_code INTEGER,
  stdout_tail TEXT,
  stderr_tail TEXT,
  error TEXT,
  transcript_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  command_pid INTEGER
);

CREATE INDEX IF NOT EXISTS idx_schedule_runs_job_created
  ON schedule_runs(schedule_id, created_at DESC);

CREATE TABLE IF NOT EXISTS schedule_event_watermarks (
  schedule_id TEXT NOT NULL REFERENCES schedules(id),
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  last_message_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, thread_id)
);

CREATE TABLE IF NOT EXISTS schedule_run_finished_claims (
  schedule_id TEXT NOT NULL REFERENCES schedules(id),
  agent_run_id TEXT NOT NULL,
  schedule_run_id TEXT REFERENCES schedule_runs(id),
  claimed_at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, agent_run_id)
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  harness TEXT NOT NULL,
  task TEXT NOT NULL,
  cwd TEXT NOT NULL,
  parent_thread_id TEXT,
  model TEXT,
  effort TEXT CHECK (effort IS NULL OR effort IN (${AGENT_RUN_EFFORT_SQL})),
  effort_applied INTEGER NOT NULL DEFAULT 0 CHECK (effort_applied IN (0, 1)),
  harness_model TEXT,
  harness_effort TEXT CHECK (harness_effort IS NULL OR harness_effort IN (${AGENT_RUN_EFFORT_SQL})),
  harness_identity_observed INTEGER NOT NULL DEFAULT 0 CHECK (harness_identity_observed IN (0, 1)),
  depth INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'running', 'completed', 'failed', 'cancelled', 'interrupted', 'lost'
  )),
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  activity TEXT,
  last_activity_at TEXT,
  child_session_id TEXT,
  acpx_record_id TEXT,
  prompt_submitted INTEGER NOT NULL DEFAULT 0 CHECK (prompt_submitted IN (0, 1)),
  result_tail TEXT,
  error TEXT,
  retry_of_run_id TEXT REFERENCES agent_runs(id),
  resume_of_run_id TEXT REFERENCES agent_runs(id),
  completion_run_ids TEXT NOT NULL DEFAULT '[]',
  timeout_seconds INTEGER NOT NULL,
  origin TEXT,
  wake_schedule_id TEXT,
  role TEXT,
  CHECK (retry_of_run_id IS NULL OR resume_of_run_id IS NULL)
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_status_created
  ON agent_runs(status, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_runs_child_session
  ON agent_runs(child_session_id) WHERE child_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_runs_parent_created
  ON agent_runs(parent_thread_id, created_at DESC) WHERE parent_thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS agent_run_events (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  record TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE IF NOT EXISTS agent_run_event_sequences (
  run_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
  id TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  git_common_dir TEXT NOT NULL,
  created_by_thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS thread_worktrees (
  thread_id TEXT PRIMARY KEY,
  worktree_id TEXT NOT NULL REFERENCES worktrees(id),
  selected_at TEXT NOT NULL
);
`;

const CURRENT_ENRICHMENT_CONTRACT = 2;

const WORKTREE_COLUMNS = `
  id, repository, path, git_common_dir AS gitCommonDir,
  created_by_thread_id AS createdByThreadId, created_at AS createdAt`;

const JOINED_WORKTREE_COLUMNS = `
  w.id, w.repository, w.path, w.git_common_dir AS gitCommonDir,
  w.created_by_thread_id AS createdByThreadId, w.created_at AS createdAt`;

const AGENT_RUN_COLUMNS = `
  id, harness, task, cwd, parent_thread_id AS parentThreadId, model, effort,
  effort_applied AS effortApplied, harness_model AS harnessModel,
  harness_effort AS harnessEffort, harness_identity_observed AS harnessIdentityObserved,
  depth, status,
  created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
  activity, last_activity_at AS lastActivityAt, child_session_id AS childSessionId,
  acpx_record_id AS acpxRecordId, prompt_submitted AS promptSubmitted, result_tail AS resultTail, error,
  retry_of_run_id AS retryOfRunId,
  resume_of_run_id AS resumeOfRunId, completion_run_ids AS completionRunIds,
  timeout_seconds AS timeoutSeconds, origin, wake_schedule_id AS wakeScheduleId, role`;

/** A sweep that failed part way; `committed` lists the runs it had already finalized. */
export class PartialAgentRunSweepError extends Error {
  constructor(readonly committed: string[], cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "PartialAgentRunSweepError";
  }
}

export interface AgentRunLogEntry {
  seq: number;
  at: string;
  record: AgentRunLogRecord;
}

export interface AgentRunInsert {
  id: string;
  harness: AgentRunHarness;
  task: string;
  cwd: string;
  parentThreadId?: string | null;
  model?: string | null;
  effort?: AgentRunEffort | null;
  depth: number;
  timeoutSeconds: number;
  retryOfRunId?: string | null;
  resumeOfRunId?: string | null;
  completionRunIds?: readonly string[];
  childSessionId?: string | null;
  acpxRecordId?: string | null;
  origin?: string | null;
  wakeScheduleId?: string | null;
  role?: AgentRunRole | null;
}

type LiveRun = Pick<AgentRun, "id" | "harness" | "task" | "cwd" | "createdAt" | "childSessionId" | "parentThreadId" | "origin">;

/** The run harness's own CLI app (`Claude CLI`), the name the scanner falls back to for its
 * transcripts. A run harness is an agent harness id (`claude-code`) or, for Cursor, its
 * transcript format. */
function runApp(run: LiveRun): string {
  const format = AGENT_HARNESS_DESCRIPTORS.find(({ id, transcriptFormat }) => run.harness === id || run.harness === transcriptFormat)?.transcriptFormat;
  return SESSION_HOST_DESCRIPTORS.find((host) => host.fallback && format && host.formats?.includes(format))?.label ?? run.harness;
}

type AgentRunDbRow = Omit<AgentRun, "effortApplied" | "harnessIdentity" | "promptSubmitted" | "completionRunIds"> & {
  completionRunIds: string;
  effortApplied: number;
  promptSubmitted: number;
  harnessModel: string | null;
  harnessEffort: AgentRunEffort | null;
  harnessIdentityObserved: number;
};

const PREVIEW_CHARS = 280;

/** The first line with text, past the marker the scheduler puts on output it cut. */
function outputPreview(output: string | null): string | null {
  const line = (output ?? "").replace(/^\[truncated to last \d+ bytes\]\n/, "")
    .split("\n").map((text) => text.trim()).find(Boolean);
  return line?.slice(0, PREVIEW_CHARS) ?? null;
}

function toAgentRun(row: AgentRunDbRow | undefined): AgentRun | undefined {
  if (!row) return undefined;
  const { harnessModel, harnessEffort, harnessIdentityObserved, completionRunIds, ...run } = row;
  const harnessIdentity = harnessIdentityObservation({ model: harnessModel, effort: harnessEffort });
  void harnessIdentityObserved;
  return {
    ...run,
    effortApplied: Boolean(row.effortApplied),
    promptSubmitted: Boolean(row.promptSubmitted),
    harnessIdentity,
    completionRunIds: JSON.parse(completionRunIds) as string[],
  };
}

type DetailsPatch = Partial<{
  state: ThreadState;
  topic: string | null;
  statusSummary: string | null;
  bookmark: { index: number; messageAt: string } | null;
}>;

export class ThreadDb {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  /** Stored event-log bytes per run, loaded on first append; a run only streams in one daemon. */
  private readonly eventLogBytes = new Map<string, number>();

  private readonly eventLogMaxBytes: number;

  constructor(dbPath: string = defaultDbPath(), options: { now?: () => string; eventLogMaxBytes?: number } = {}) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.now = options.now ?? (() => new Date().toISOString());
    // Past the per-run budget the oldest stream events go first; the terminal record is never evicted.
    this.eventLogMaxBytes = options.eventLogMaxBytes ?? DEFAULT_AGENT_RUN_EVENT_LOG_MAX_BYTES;
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(SCHEMA);
    this.migrateSessionSummaries();
    this.migrateAgentRunEffort();
    this.migrateAgentRunPromptSubmission();
    this.migrateAgentRunCompletionReceipts();
    this.migrateAgentRunOrigin();
    this.migrateAgentRunWakeSchedule();
    this.migrateAgentRunRole();
    this.migrateScheduleRunCommandPid();
    this.migrateRetiredScheduleTools();
    this.migrateOwnerSnooze();
    this.migrateThreadLink();
    this.migrateThreadSurface();
    this.migrateWidgetChats();
    this.migrateScheduleSeen();
    this.migrateAwaitingWork();
    // Logs stored before the per-run counter existed continue from their highest stored record.
    this.db.exec(`INSERT OR IGNORE INTO agent_run_event_sequences (run_id, last_seq)
      SELECT run_id, MAX(seq) FROM agent_run_events GROUP BY run_id`);
  }

  private migrateSessionSummaries(): void {
    const columns = new Set(this.db.prepare("PRAGMA table_info(thread_details)").all().map((row) => row.name));
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!threads.has("enriched_while_working")) {
        this.db.exec("ALTER TABLE threads ADD COLUMN enriched_while_working INTEGER NOT NULL DEFAULT 0");
      }
      if (!threads.has("enriched_children")) {
        this.db.exec("ALTER TABLE threads ADD COLUMN enriched_children TEXT NOT NULL DEFAULT '[]'");
      }
      // Added columns, so every existing revision and its history survive the upgrade.
      if (!threads.has("last_enriched_at")) {
        this.db.exec("ALTER TABLE threads ADD COLUMN last_enriched_at TEXT");
      }
      if (!threads.has("enrichment_contract")) {
        this.db.exec("ALTER TABLE threads ADD COLUMN enrichment_contract INTEGER NOT NULL DEFAULT 0");
      }
      // The stored column takes the name the owner uses for it. A rename keeps every revision
      // and its history in place; the data is untouched.
      if (columns.has("summary") && !columns.has("status_summary")) {
        this.db.exec("ALTER TABLE thread_details RENAME COLUMN summary TO status_summary");
      }
      if (!columns.has("bookmark_index")) {
        this.db.exec("ALTER TABLE thread_details ADD COLUMN bookmark_index INTEGER");
        this.db.exec("ALTER TABLE thread_details ADD COLUMN bookmark_message_at TEXT");
      }
      if (columns.has("next_steps") || columns.has("state_reason")) {
        this.db.exec("UPDATE threads SET enriched_through_message_at = NULL");
        if (columns.has("next_steps")) this.db.exec("ALTER TABLE thread_details DROP COLUMN next_steps");
        if (columns.has("state_reason")) this.db.exec("ALTER TABLE thread_details DROP COLUMN state_reason");
      }
      // Priority was retired with the owner-action assessment (#196); nothing reads it.
      if (columns.has("priority")) this.db.exec("ALTER TABLE thread_details DROP COLUMN priority");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateOwnerSnooze(): void {
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    if (!threads.has("snoozed_until")) this.db.exec("ALTER TABLE threads ADD COLUMN snoozed_until TEXT");
    if (!threads.has("snoozed_through_message_at")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN snoozed_through_message_at TEXT");
    }
  }

  private migrateAwaitingWork(): void {
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    if (!threads.has("awaiting_through_message_at")) {
      this.db.exec("ALTER TABLE threads ADD COLUMN awaiting_through_message_at TEXT");
    }
  }

  private migrateThreadLink(): void {
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    if (threads.has("link")) return;
    this.db.exec("ALTER TABLE threads ADD COLUMN link TEXT");
    // Codex compresses old transcripts to .jsonl.zst, so a thread last observed before this
    // column existed may never be re-observed.
    this.db.exec("UPDATE threads SET link = 'codex://threads/' || id WHERE source = 'codex' AND app IN ('Codex App', 'Codex CLI')");
  }

  private migrateRetiredScheduleTools(): void {
    const rows = this.db.prepare(
      `SELECT id, payload_json AS payloadJson FROM schedules WHERE payload_kind = '${ScheduledPayloadKind.Prompt}'`,
    ).all() as Array<{ id: string; payloadJson: string }>;
    const update = this.db.prepare("UPDATE schedules SET payload_json = ? WHERE id = ?");
    for (const { id, payloadJson } of rows) {
      const payload = JSON.parse(payloadJson) as ScheduledPromptPayload;
      if (!payload.toolsAllow?.some((tool) => RETIRED_AGENT_TOOL_IDS.includes(tool))) continue;
      update.run(JSON.stringify({ ...payload, toolsAllow: withoutRetiredAgentTools(payload.toolsAllow) }), id);
    }
  }

  private migrateAgentRunPromptSubmission(): void {
    const columns = this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "prompt_submitted")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN prompt_submitted INTEGER NOT NULL DEFAULT 0 "
        + "CHECK (prompt_submitted IN (0, 1))");
    }
  }

  private migrateAgentRunCompletionReceipts(): void {
    const columns = this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "completion_run_ids")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN completion_run_ids TEXT NOT NULL DEFAULT '[]'");
    }
  }

  private migrateAgentRunOrigin(): void {
    const columns = this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "origin")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN origin TEXT");
    }
  }

  private migrateAgentRunWakeSchedule(): void {
    const columns = this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "wake_schedule_id")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN wake_schedule_id TEXT");
    }
  }

  private migrateAgentRunRole(): void {
    const columns = this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "role")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN role TEXT");
      return;
    }
    if (!this.agentRunColumnCheck("role")) return;
    // Roles were a fixed list enforced by a CHECK and are now workspace configuration. SQLite cannot
    // drop a CHECK, so rebuild; the former orchestrator role was renamed implementor.
    const names = columns.map(({ name }) => `"${name}"`).join(", ");
    const select = columns.map(({ name }) => name === "role"
      ? `CASE role WHEN 'orchestrator' THEN 'implementor' ELSE role END`
      : `"${name}"`).join(", ");
    this.rebuildAgentRunsTable("agent_runs_prior_role_constraint", (priorTable, currentTable) => {
      this.db.exec(`INSERT INTO ${currentTable} (${names}) SELECT ${select} FROM ${priorTable}`);
    });
  }

  private migrateScheduleRunCommandPid(): void {
    const columns = this.db.prepare("PRAGMA table_info(schedule_runs)").all() as Array<{ name: string }>;
    if (!columns.some(({ name }) => name === "command_pid")) {
      this.db.exec("ALTER TABLE schedule_runs ADD COLUMN command_pid INTEGER");
    }
  }

  /** Additive migration for issue #104. Existing rows deliberately retain NULL effort. */
  private migrateAgentRunEffort(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>)
        .map(({ name }) => name),
    );
    if (!columns.has("effort")) {
      this.db.exec(
        `ALTER TABLE agent_runs ADD COLUMN effort TEXT
         CHECK (effort IS NULL OR effort IN (${AGENT_RUN_EFFORT_SQL}))`,
      );
    }
    if (!columns.has("effort_applied")) {
      this.db.exec(
        "ALTER TABLE agent_runs ADD COLUMN effort_applied INTEGER NOT NULL DEFAULT 0 "
        + "CHECK (effort_applied IN (0, 1))",
      );
    }
    if (!columns.has("harness_model")) this.db.exec("ALTER TABLE agent_runs ADD COLUMN harness_model TEXT");
    if (!columns.has("harness_effort")) {
      this.db.exec(`ALTER TABLE agent_runs ADD COLUMN harness_effort TEXT
        CHECK (harness_effort IS NULL OR harness_effort IN (${AGENT_RUN_EFFORT_SQL}))`);
    }
    if (!columns.has("harness_identity_observed")) {
      this.db.exec("ALTER TABLE agent_runs ADD COLUMN harness_identity_observed INTEGER NOT NULL DEFAULT 0 "
        + "CHECK (harness_identity_observed IN (0, 1))");
    }
    this.migrateAgentRunRelationships();
    const currentColumns = new Set(
      (this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>)
        .map(({ name }) => name),
    );
    const currentEffortCheck = (column: "effort" | "harness_effort"): boolean =>
      this.agentRunCheckAllows(column, ["max", "ultra"]);
    if ((currentColumns.has("effort") && !currentEffortCheck("effort"))
      || (currentColumns.has("harness_effort") && !currentEffortCheck("harness_effort"))) {
      this.rebuildAgentRunsForCurrentEfforts();
    }
  }

  /** Split the former overloaded relationship column by the referenced run's terminal status. The
   * table rebuild preserves every row, exact self-reference, and documented index. */
  private migrateAgentRunRelationships(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>)
        .map(({ name }) => name),
    );
    if (columns.has("retry_of_run_id")) {
      if (!columns.has("resume_of_run_id")) throw new Error("agent_runs resume relationship column is missing");
      return;
    }
    if (!columns.has("resume_of_run_id")) throw new Error("agent_runs legacy relationship column is missing");

    const invalid = this.db.prepare(
      `SELECT run.id, run.resume_of_run_id AS referencedRunId, referenced.status
       FROM agent_runs AS run
       LEFT JOIN agent_runs AS referenced ON referenced.id = run.resume_of_run_id
       WHERE run.resume_of_run_id IS NOT NULL
         AND (referenced.id IS NULL OR referenced.status NOT IN ('completed','failed','interrupted','lost'))
       LIMIT 1`,
    ).get() as { id: string; referencedRunId: string; status: string | null } | undefined;
    if (invalid) {
      throw new Error(
        `cannot classify agent run ${invalid.id} relationship to ${invalid.referencedRunId}: `
        + `referenced status is ${invalid.status ?? "missing"}`,
      );
    }

    this.rebuildAgentRunsTable("agent_runs_overloaded_relationship", (priorTable, currentTable) => {
      this.db.exec(`
        INSERT INTO ${currentTable} (
          id, harness, task, cwd, parent_thread_id, model, effort, effort_applied,
          harness_model, harness_effort, harness_identity_observed, depth, status,
          created_at, started_at, finished_at, activity, last_activity_at, child_session_id,
          acpx_record_id, result_tail, error, retry_of_run_id, resume_of_run_id, timeout_seconds
        )
        SELECT
          run.id, run.harness, run.task, run.cwd, run.parent_thread_id, run.model, run.effort,
          run.effort_applied, run.harness_model, run.harness_effort, run.harness_identity_observed,
          run.depth, run.status, run.created_at, run.started_at, run.finished_at, run.activity,
          run.last_activity_at, run.child_session_id, run.acpx_record_id, run.result_tail, run.error,
          CASE WHEN referenced.status IN ('failed','interrupted','lost') THEN run.resume_of_run_id END,
          CASE WHEN referenced.status = 'completed' THEN run.resume_of_run_id END,
          run.timeout_seconds
        FROM ${priorTable} AS run
        LEFT JOIN ${priorTable} AS referenced ON referenced.id = run.resume_of_run_id
      `);
    });
  }

  /** The column's CHECK clause in the stored agent_runs definition, or "" when it has none. */
  private agentRunColumnCheck(column: string): string {
    const tableSql = (this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agent_runs'",
    ).get() as { sql: string }).sql;
    return new RegExp(`(?:^|[,\\n])\\s*${column}\\s+TEXT\\s+CHECK\\s*\\([^\\n]*`, "i").exec(tableSql)?.[0] ?? "";
  }

  /** Whether the stored agent_runs definition's CHECK on this TEXT column admits every value. */
  private agentRunCheckAllows(column: string, values: readonly string[]): boolean {
    const definition = this.agentRunColumnCheck(column);
    return values.every((value) => definition.includes(`'${value}'`));
  }

  /** SQLite cannot alter a CHECK constraint. Rebuild only this table, copying every column and
   * recreating its documented indexes; rows and self-referential retry/resume relationships are preserved. */
  private rebuildAgentRunsForCurrentEfforts(): void {
    const columns = (this.db.prepare("PRAGMA table_info(agent_runs)").all() as Array<{ name: string }>)
      .map(({ name }) => name);
    this.rebuildAgentRunsTable("agent_runs_prior_effort_constraint", (priorTable, currentTable) => {
      const names = columns.map((name) => `"${name}"`).join(", ");
      this.db.exec(`INSERT INTO ${currentTable} (${names}) SELECT ${names} FROM ${priorTable}`);
    });
  }

  /** Every agent_runs rebuild needs SQLite's same fail-closed table-rebuild transaction. */
  private rebuildAgentRunsTable(
    priorTable: "agent_runs_overloaded_relationship" | "agent_runs_prior_effort_constraint" | "agent_runs_prior_role_constraint",
    copyRows: (priorTable: string, currentTable: string) => void,
  ): void {
    const currentTable = "agent_runs_current";
    const createTable = SCHEMA.match(/CREATE TABLE IF NOT EXISTS agent_runs \([\s\S]*?\n\);/)?.[0];
    const indexes = [...SCHEMA.matchAll(/CREATE INDEX IF NOT EXISTS idx_agent_runs_[\s\S]*?;/g)]
      .map(([sql]) => sql);
    if (!createTable || indexes.length !== 3) throw new Error("agent_runs schema definition is incomplete");
    this.db.exec("PRAGMA foreign_keys = OFF");
    let transactionStarted = false;
    try {
      this.db.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      for (const index of indexes) {
        const name = /idx_agent_runs_[a-z_]+/.exec(index)?.[0];
        if (name) this.db.exec(`DROP INDEX IF EXISTS ${name}`);
      }
      this.db.exec(`ALTER TABLE agent_runs RENAME TO ${priorTable}`);
      this.db.exec(createTable.replace("agent_runs (", `${currentTable} (`));
      copyRows(priorTable, currentTable);
      this.db.exec(`DROP TABLE ${priorTable}`);
      this.db.exec(`ALTER TABLE ${currentTable} RENAME TO agent_runs`);
      for (const index of indexes) this.db.exec(index);
      const violations = this.db.prepare("PRAGMA foreign_key_check(agent_runs)").all();
      if (violations.length) throw new Error("agent_runs rebuild violated a foreign key");
      this.db.exec("COMMIT");
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
  }

  private migrateThreadSurface(): void {
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    if (!threads.has("surface")) this.db.exec("ALTER TABLE threads ADD COLUMN surface TEXT");
  }

  private migrateWidgetChats(): void {
    const threads = new Set(this.db.prepare("PRAGMA table_info(threads)").all().map((row) => row.name));
    for (const column of ["last_reply_at", "last_reply_text", "last_turn_state", "seen_through_reply_at"]) {
      if (!threads.has(column)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${column} TEXT`);
    }
  }

  /** Runs that finished before the widget listed them count as seen, and so do chats that had already
   * failed when failures began to count as unread, so an upgrade lights nothing up. */
  private migrateScheduleSeen(): void {
    const schedules = new Set(this.db.prepare("PRAGMA table_info(schedules)").all().map((row) => row.name));
    if (schedules.has("seen_through_run_at")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("ALTER TABLE schedules ADD COLUMN seen_through_run_at TEXT");
      this.db.prepare("UPDATE schedules SET seen_through_run_at = ?").run(this.now());
      this.db.prepare(
        "UPDATE threads SET seen_through_reply_at = ? WHERE surface = 'widget' AND last_turn_state IN ('error', 'interrupted')",
      ).run(this.now());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private appendDetailsInTx(
    threadId: string,
    patch: DetailsPatch,
    writtenBy: DetailsRow["writtenBy"],
  ): { version: number; from: ThreadState | null; to: ThreadState } | null {
    const latest = this.latestDetails(threadId);
    const merged = {
      state: patch.state ?? latest?.state ?? "idle",
      topic: "topic" in patch ? patch.topic ?? null : latest?.topic ?? null,
      statusSummary: "statusSummary" in patch ? patch.statusSummary ?? null : latest?.statusSummary ?? null,
      bookmark: "bookmark" in patch ? patch.bookmark ?? null : null,
    };
    // A revision is a change of meaning: the lifecycle state, the title, or the status summary.
    // A reassessment that lands on the same understanding keeps the existing revision and the position it was written from.
    if (
      latest && latest.state === merged.state &&
      latest.topic === merged.topic && latest.statusSummary === merged.statusSummary
    ) return null;
    const version = (latest?.version ?? 0) + 1;
    this.db.prepare(
      `INSERT INTO thread_details (
         thread_id, version, created_at, written_by, state,
         topic, status_summary, bookmark_index, bookmark_message_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      threadId, version, this.now(), writtenBy, merged.state,
      merged.topic, merged.statusSummary,
      merged.bookmark?.index ?? null, merged.bookmark?.messageAt ?? null,
    );
    return { version, from: latest?.state ?? null, to: merged.state };
  }

  recordScan(observation: ThreadObservation): RecordScanResult {
    const previous = this.resolutionRow(observation.id);
    if (previous?.lastMessageAt && (!observation.lastMessageAt || observation.lastMessageAt < previous.lastMessageAt)) {
      return { added: false, stateChanged: null };
    }
    const now = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        `INSERT INTO threads (
           id, repo, project, app, source, transcript_path, created_at,
           first_seen_at, last_seen_at, last_active_at, last_message_at,
           last_checked_at, diff_added, diff_deleted, raw_topic, link, surface, last_reply_at, last_reply_text,
           last_turn_state
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           repo = COALESCE(excluded.repo, threads.repo),
           project = COALESCE(excluded.project, threads.project),
           app = COALESCE(excluded.app, threads.app),
           source = COALESCE(excluded.source, threads.source),
           transcript_path = COALESCE(excluded.transcript_path, threads.transcript_path),
           created_at = COALESCE(excluded.created_at, threads.created_at),
           last_seen_at = excluded.last_seen_at,
           last_active_at = COALESCE(excluded.last_active_at, threads.last_active_at),
           last_message_at = COALESCE(excluded.last_message_at, threads.last_message_at),
           last_checked_at = excluded.last_checked_at,
           diff_added = CASE WHEN excluded.diff_added = 0 AND excluded.diff_deleted = 0 THEN NULL
             ELSE COALESCE(excluded.diff_added, threads.diff_added) END,
           diff_deleted = CASE WHEN excluded.diff_added = 0 AND excluded.diff_deleted = 0 THEN NULL
             ELSE COALESCE(excluded.diff_deleted, threads.diff_deleted) END,
           raw_topic = COALESCE(excluded.raw_topic, threads.raw_topic),
           link = excluded.link,
           surface = excluded.surface,
           last_reply_at = excluded.last_reply_at,
           last_reply_text = excluded.last_reply_text,
           last_turn_state = excluded.last_turn_state`,
      ).run(
        observation.id, observation.repo ?? null, observation.project ?? null,
        observation.app ?? null, observation.source ?? null, observation.transcriptPath ?? null,
        observation.createdAt ?? null, now, now, observation.lastActiveAt ?? null,
        observation.lastMessageAt ?? null, now, observation.diffAdded ?? null,
        observation.diffDeleted ?? null, observation.rawTopic ?? null, observation.link ?? null,
        observation.surface ?? null, observation.lastReplyAt ?? null, observation.lastReplyText ?? null,
        observation.lastTurnState ?? null,
      );
      const edge = this.appendDetailsInTx(
        observation.id,
        { state: observation.state },
        "poll",
      );
      this.db.exec("COMMIT");
      return {
        added: !previous,
        stateChanged: edge?.from && edge.from !== edge.to ? { from: edge.from, to: edge.to } : null,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendModelDetails(threadId: string, details: ThreadDetails, throughMessageAt?: string): number | null {
    const now = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR IGNORE INTO threads (id, first_seen_at, last_seen_at) VALUES (?, ?, ?)")
        .run(threadId, now, now);
      const edge = this.appendDetailsInTx(threadId, {
        topic: details.topic ?? null,
        statusSummary: details.statusSummary ?? null,
      }, "model");
      if (throughMessageAt !== undefined) {
        this.db.prepare("UPDATE threads SET enriched_through_message_at = ?, enrichment_contract = ? WHERE id = ?")
          .run(throughMessageAt, CURRENT_ENRICHMENT_CONTRACT, threadId);
      }
      this.db.exec("COMMIT");
      return edge?.version ?? null;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  appendModelDetailsIfFresh(
    threadId: string,
    details: ThreadEnrichment,
    throughMessageAt: string,
    children: EnrichmentCandidate["children"] = [],
  ): number | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.resolutionRow(threadId);
      const working = current?.state === "working" || this.hasLiveWorkBelow(threadId);
      const evidence = JSON.stringify(children);
      const fresh = current?.lastMessageAt === throughMessageAt && current.childrenEvidence === evidence;
      // A working session, or a busy delegated child below it, can move the evidence during every
      // assessment, so one made against evidence that has since moved still replaces an older
      // status line. The thread stays a candidate, and the next assessment catches up. Child
      // evidence has no order of its own, so an older child sample is kept from replacing a newer
      // one only by the monitor assessing each thread once per serialized pass.
      const behind = working && !fresh && throughMessageAt <= (current?.lastMessageAt ?? "");
      const progressed = current?.enrichedThroughMessageAt !== throughMessageAt || current.enrichedChildren !== evidence;
      // Guards that reject an assessment: the owner closed the thread, a stopped session has no
      // lifecycle answer, or it was made against evidence that has since moved and is not newer
      // than the status line shown. A repeat assessment of the same evidence is accepted — it
      // advances the reassessment clock and writes a revision only if the meaning changed.
      if (
        !current || current.state === "done" ||
        (!working && details.attention !== "idle" && details.attention !== "needs-you") ||
        (!fresh && !behind) ||
        (current.enrichedThroughMessageAt ?? "") > throughMessageAt ||
        (behind && !progressed)
      ) {
        this.db.exec("COMMIT");
        return null;
      }
      // The title identifies the work, so it holds still while the work stays the same thing:
      // a reworded title for the same task makes the owner re-read a row they already know.
      // Enrichment repeats the current title verbatim unless the task's identity changed
      // categorically, and a different string is what marks that change.
      const currentTitle = this.latestDetails(threadId)?.topic ?? null;
      const account = details.statusSummary !== undefined;
      const edge = this.appendDetailsInTx(threadId, {
        ...(!working ? { state: details.attention } : {}),
        ...(account ? {
          topic: details.topic || currentTitle,
          statusSummary: details.statusSummary,
          bookmark: details.bookmark ?? null,
        } : {}),
      }, "model");
      if (!working) this.db.prepare("UPDATE threads SET awaiting_through_message_at = ? WHERE id = ?")
        .run(details.awaiting ? throughMessageAt : null, threadId);
      // Without a title and status summary the thread stays a candidate, so the account is
      // retried while the lifecycle answer it arrived with already shows.
      if (account) this.db.prepare(
        `UPDATE threads SET enriched_through_message_at = ?, enriched_while_working = ?,
           enriched_children = ?, enrichment_contract = ?, last_enriched_at = ? WHERE id = ?`,
      ).run(
        throughMessageAt,
        Number(working),
        evidence,
        CURRENT_ENRICHMENT_CONTRACT,
        this.now(),
        threadId,
      );
      this.db.exec("COMMIT");
      return edge?.version ?? 0;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  latestDetails(threadId: string): DetailsRow | undefined {
    return this.db.prepare(
      `SELECT thread_id AS threadId, version, created_at AS createdAt,
              written_by AS writtenBy, state, topic, status_summary AS statusSummary,
              bookmark_index AS bookmarkIndex, bookmark_message_at AS bookmarkMessageAt
       FROM thread_details WHERE thread_id = ? ORDER BY version DESC LIMIT 1`,
    ).get(threadId) as unknown as DetailsRow | undefined;
  }

  /** Model-written status-summary revisions, newest first. Empty for a thread last assessed
   * under an older contract: those summaries are not offered as an account to keep. */
  statusSummaryHistory(threadId: string, limit: number): StatusSummaryRevision[] {
    return this.db.prepare(
      `SELECT d.version, d.created_at AS createdAt, d.status_summary AS statusSummary, d.bookmark_index AS bookmarkIndex
       FROM thread_details d JOIN threads t ON t.id = d.thread_id
       WHERE d.thread_id = ? AND d.written_by = 'model' AND d.status_summary IS NOT NULL
         AND t.enrichment_contract = ${CURRENT_ENRICHMENT_CONTRACT}
       ORDER BY d.version DESC LIMIT ?`,
    ).all(threadId, limit) as unknown as StatusSummaryRevision[];
  }

  /** The latest distinct status summaries, newest first. Revisions repeat a summary whenever only
   * the state changed. */
  recentStatusSummaries(threadId: string, limit: number): string[] {
    return (this.db.prepare(
      `SELECT d.status_summary AS statusSummary
       FROM thread_details d JOIN threads t ON t.id = d.thread_id
       WHERE d.thread_id = ? AND d.written_by = 'model' AND d.status_summary IS NOT NULL
         AND t.enrichment_contract = ${CURRENT_ENRICHMENT_CONTRACT}
       GROUP BY d.status_summary ORDER BY MAX(d.version) DESC LIMIT ?`,
    ).all(threadId, limit) as Array<{ statusSummary: string }>).map((row) => row.statusSummary);
  }

  latestDetailsMap(): Map<string, ThreadDetails> {
    const rows = this.db.prepare(
      `SELECT thread_id AS threadId, topic, status_summary AS statusSummary
       FROM thread_details detail
       WHERE version = (SELECT MAX(version) FROM thread_details WHERE thread_id = detail.thread_id)`,
    ).all() as unknown as Array<DetailsRow>;
    return new Map(rows.map((row) => [row.threadId, {
      ...(row.topic != null ? { topic: row.topic } : {}),
      ...(row.statusSummary != null ? { statusSummary: row.statusSummary } : {}),
    }]));
  }

  /** Widget chats whose reply was never read from their transcript, such as chats indexed before
   * the reply columns existed. Done chats are included: the Chats tab still lists them. */
  widgetTranscriptPathsMissingReply(): string[] {
    const rows = this.db.prepare(
      `SELECT transcript_path AS path FROM threads
       WHERE surface = 'widget' AND last_reply_at IS NULL AND transcript_path IS NOT NULL`,
    ).all() as unknown as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  transcriptPaths(threadIds: readonly string[]): string[] {
    if (!threadIds.length) return [];
    const rows = this.db.prepare(
      `SELECT transcript_path AS path FROM threads
       WHERE transcript_path IS NOT NULL AND id IN (${threadIds.map(() => "?").join(", ")})`,
    ).all(...threadIds) as unknown as Array<{ path: string }>;
    return rows.map((row) => row.path);
  }

  resolutionRow(threadId: string): ThreadResolutionRow | undefined {
    const row = this.db.prepare(
      `SELECT t.id, detail.state, t.last_message_at AS lastMessageAt,
              t.enriched_through_message_at AS enrichedThroughMessageAt,
              t.enriched_while_working AS enrichedWhileWorking,
              t.enriched_children AS enrichedChildren,
              t.enrichment_contract AS enrichmentContract,
              ${CHILD_EVIDENCE_SQL} AS childrenEvidence
       FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
        AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
       WHERE t.id = ?`,
    ).get(threadId) as unknown as ThreadResolutionRow | undefined;
    return row ? { ...row, enrichedWhileWorking: Boolean(row.enrichedWhileWorking) } : undefined;
  }

  listSessionState(options: { activeSince?: string; surface?: SurfaceFilter } = {}): SessionStateRow[] {
    // A held snooze stays visible because the Snoozed section is the only place to find or wake
    // it; a snooze that ended by time keeps its row visible for one window after the wake.
    const where = options.activeSince
      ? `WHERE ${EFFECTIVE_THREAD_STATE_SQL} != 'done'
           AND (t.last_active_at >= $since OR ${EFFECTIVE_THREAD_STATE_SQL} = 'needs-you'
             OR ${HAS_LIVE_WORK_BELOW_SQL} OR ${HAS_ACTIVE_ORIGIN_RUN_SQL} OR ${AWAITING_HOLDS_SQL} OR ${SNOOZE_HOLDS_SQL} OR t.snoozed_until >= $since)`
      : `WHERE ${EFFECTIVE_THREAD_STATE_SQL} != 'done'`;
    const statement = this.db.prepare(
      `SELECT t.id, COALESCE(t.source, '') AS source,
              COALESCE(selected_worktree.repository, t.repo, '') AS repo,
              COALESCE(selected_worktree.path, t.project) AS project,
              COALESCE(t.app, '') AS app, t.surface AS surface,
              COALESCE(t.owner_title, detail.topic, t.raw_topic, '') AS topic,
              COALESCE(detail.topic, '') AS generatedTopic, t.owner_title AS ownerTitle,
              detail.status_summary AS statusSummary,
              CASE WHEN t.enriched_through_message_at = t.last_message_at
                     AND t.enriched_children = ${CHILD_EVIDENCE_SQL}
                     AND t.enriched_while_working = (${EFFECTIVE_THREAD_STATE_SQL} = 'working')
                     AND t.enrichment_contract = ${CURRENT_ENRICHMENT_CONTRACT}
                   THEN 0 ELSE 1 END AS statusSummaryPending,
              ${OWNER_VISIBLE_THREAD_STATE_SQL} AS state,
              detail.created_at AS stateSince,
              t.last_active_at AS lastActiveAt,
              t.created_at AS createdAt, t.last_message_at AS lastMessageAt,
              t.diff_added AS diffAdded, t.diff_deleted AS diffDeleted,
              (SELECT run.parent_thread_id FROM agent_runs run
                WHERE run.child_session_id = t.id AND run.parent_thread_id IS NOT NULL
                ORDER BY run.created_at DESC LIMIT 1) AS parentThreadId,
              (SELECT run.origin FROM agent_runs run WHERE run.child_session_id = t.id
                ORDER BY run.created_at DESC LIMIT 1) AS origin,
              ${SNOOZE_HOLDS_SQL} AS snoozeHolds, t.snoozed_until AS snoozedUntil, t.link AS link
       FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
        AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
       LEFT JOIN thread_worktrees selection ON selection.thread_id = t.id
       LEFT JOIN worktrees selected_worktree ON selected_worktree.id = selection.worktree_id
       ${where}
       ORDER BY t.id`,
    );
    const now = this.now();
    const rows = statement.all(options.activeSince ? { now, since: options.activeSince } : { now }) as unknown as
      Array<Omit<SessionStateRow, "lastActive" | "section" | "depth" | "snooze"> & {
        state: Exclude<ThreadState, "done">;
        snoozeHolds: number;
        snoozedUntil: string | null;
      }>;
    const nowMs = Date.parse(now);
    const ago = (at: string): string => formatRelative((nowMs - Date.parse(at)) / 1000);
    const threadRows = rows
      // Generated/owner titles are deliberate user-facing labels. Apply the legacy
      // transport-noise classifier only to raw topics; its broad scan-time patterns must
      // never hide a real title produced after inspecting the conversation.
      .filter((row) => row.ownerTitle != null || row.generatedTopic.trim() || !isSessionBoilerplate(row.topic))
      .map(({ snoozeHolds, snoozedUntil, ...row }) => ({
        ...row,
        parentThreadId: row.origin ? null : row.parentThreadId,
        awaitingTranscript: false,
        statusSummaryPending: Boolean(row.statusSummaryPending),
        lastActive: row.lastMessageAt ? ago(row.lastMessageAt) : "",
        snooze: !snoozeHolds ? null
          : snoozedUntil ? { kind: "until" as const, until: snoozedUntil } : { kind: "next-message" as const },
      }));
    const shown = new Set(threadRows.map((row) => row.id));
    return arrangeSessionState([
      ...threadRows,
      ...this.liveRuns().filter((run) => !shown.has(run.childSessionId ?? run.id)).map((run) => ({
        id: run.childSessionId ?? run.id,
        source: run.harness,
        repo: resolveRepo(run.cwd) ?? run.cwd,
        project: run.cwd,
        app: runApp(run),
        surface: null,
        topic: run.task,
        generatedTopic: "",
        ownerTitle: null,
        statusSummary: null,
        statusSummaryPending: false,
        state: "working" as const,
        stateSince: run.createdAt,
        lastActive: ago(run.createdAt),
        lastActiveAt: run.createdAt,
        createdAt: run.createdAt,
        lastMessageAt: null,
        diffAdded: null,
        diffDeleted: null,
        parentThreadId: run.origin ? null : run.parentThreadId,
        origin: run.origin,
        awaitingTranscript: true,
        snooze: null,
        link: null,
      })),
    ], options.surface);
  }

  /** Every widget chat, newest message first. Done chats stay and nothing ages out. */
  listWidgetChats(): WidgetChatRow[] {
    const rows = this.db.prepare(
      `SELECT t.id, COALESCE(t.owner_title, detail.topic, t.raw_topic, '') AS title,
              t.last_reply_text AS preview, detail.state AS state,
              -- The owner was in the chat to stop it, so text that had streamed is not news.
              COALESCE(t.last_turn_state, '') != 'stopped'
                AND COALESCE(t.last_reply_at > COALESCE(t.seen_through_reply_at, ''), 0) AS unread,
              t.created_at AS createdAt, t.last_message_at AS lastMessageAt, t.last_reply_at AS lastReplyAt,
              t.last_turn_state AS lastTurnState
       FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
        AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
       WHERE t.surface = 'widget'
       ORDER BY t.last_message_at IS NULL, t.last_message_at DESC, t.id`,
    ).all() as unknown as Array<Omit<WidgetChatRow, "attention" | "done" | "unread"> & { state: ThreadState; unread: number }>;
    return rows.map(({ state, unread, ...row }) => ({
      ...row,
      attention: state === "needs-you" ? "needs-you" : "idle",
      done: state === "done",
      unread: Boolean(unread),
    }));
  }

  /** Move a widget chat's seen watermark forward to `through`, a canonical UTC instant, capped at
   * its latest reply so a reply that lands later still reads unread. */
  markChatSeen(chatId: string, through: string): ChatSeenOutcome {
    const target = `MIN(?, COALESCE(last_reply_at, ''))`;
    const advanced = Number(this.db.prepare(
      `UPDATE threads SET seen_through_reply_at = ${target}
       WHERE id = ? AND surface = 'widget' AND ${target} > COALESCE(seen_through_reply_at, '')`,
    ).run(through, chatId, through).changes) > 0;
    if (advanced) return "advanced";
    return this.db.prepare("SELECT 1 FROM threads WHERE id = ? AND surface = 'widget'").get(chatId) ? "unchanged" : "missing";
  }

  /** Live runs, except a child the owner marked Done since the run launched. A mark made before
   * a resume or retry belongs to the finished work, not to this launch. The caller shows each one whose child has
   * no shown thread row. The launch record already knows the child, so a transcript that is not
   * indexed yet, or an indexed thread the view filters out (outside the window, no title yet),
   * never hides a child while its run is live. */
  private liveRuns(): LiveRun[] {
    return this.db.prepare(
      `SELECT id, harness, task, cwd, created_at AS createdAt, child_session_id AS childSessionId,
              parent_thread_id AS parentThreadId, origin
       FROM agent_runs run
       WHERE status IN ${LIVE_AGENT_RUN_STATUS_SQL}
         AND NOT EXISTS (SELECT 1 FROM thread_details detail WHERE detail.thread_id = run.child_session_id
           AND detail.state = 'done' AND detail.created_at >= run.created_at
           AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = run.child_session_id))
       ORDER BY id`,
    ).all() as unknown as LiveRun[];
  }

  listEnrichmentCandidates(): EnrichmentCandidate[] {
    const reassessWorkingBefore = new Date(Date.parse(this.now()) - WORKING_REASSESS_MS).toISOString();
    const ids = this.db.prepare(
      `SELECT t.id, ${EFFECTIVE_THREAD_STATE_SQL} AS state FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
        AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
       WHERE detail.state IN ('needs-you', 'idle', 'working') AND t.last_message_at IS NOT NULL
         AND (t.enriched_through_message_at IS NULL OR t.enriched_through_message_at < t.last_message_at
           OR t.enrichment_contract != ${CURRENT_ENRICHMENT_CONTRACT}
           OR t.enriched_children != ${CHILD_EVIDENCE_SQL}
           OR (t.enriched_through_message_at = t.last_message_at
             AND t.enriched_while_working != (${EFFECTIVE_THREAD_STATE_SQL} = 'working'))
           -- A long turn writes no message for minutes while the owner reads that row, so a
           -- working session is reassessed on a cadence instead of waiting for the turn to end.
           OR (${EFFECTIVE_THREAD_STATE_SQL} = 'working'
             AND (t.last_enriched_at IS NULL OR t.last_enriched_at <= ?)))
       -- Enrichment takes candidates in this order, so it is what the owner waits on. A row
       -- with no title yet is showing raw prompt text, so it goes before rows that are only
       -- refreshing a title they already have; within each group, newest work first.
       ORDER BY (COALESCE(t.owner_title, detail.topic) IS NOT NULL) ASC, t.last_message_at DESC`,
    ).all(reassessWorkingBefore) as Array<{ id: string; state: EnrichmentCandidate["state"] }>;
    const rows = new Map(this.listSessionState().map((row) => [row.id, row]));
    return ids.flatMap(({ id, state }) => {
      const row = rows.get(id);
      const resolution = this.resolutionRow(id);
      return row ? [{
        ...row,
        state,
        enrichedThroughMessageAt: resolution?.enrichedThroughMessageAt ?? null,
        children: JSON.parse(resolution?.childrenEvidence ?? "[]") as EnrichmentCandidate["children"],
      }] : [];
    });
  }

  requestEnrichment(requests: readonly { id: string; lastMessageAt: string }[]): string[] {
    const reset = this.db.prepare(`UPDATE threads AS t SET enriched_through_message_at = NULL
      WHERE t.id = ? AND t.last_message_at = ?
        AND (SELECT state FROM thread_details WHERE thread_id = t.id ORDER BY version DESC LIMIT 1) IN ('idle', 'needs-you', 'working')`);
    return requests.flatMap(({ id, lastMessageAt }) => Number(reset.run(id, lastMessageAt).changes) ? [id] : []);
  }

  markDone(ids: readonly string[]): { markedIds: string[]; alreadyDoneIds: string[]; missingIds: string[] } {
    const unique = [...new Set(ids)];
    const markedIds: string[] = [];
    const alreadyDoneIds: string[] = [];
    const missingIds: string[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of unique) {
        if (!this.db.prepare("SELECT 1 FROM threads WHERE id = ?").get(id)) {
          missingIds.push(id);
          continue;
        }
        if (this.appendDetailsInTx(id, { state: "done" }, "owner")) markedIds.push(id);
        else alreadyDoneIds.push(id);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { markedIds, alreadyDoneIds, missingIds };
  }

  /** Set, overwrite, or clear (`null`) the owner snooze. The message watermark is captured in the
   * same statement, so the next newer message wakes the row. False when no such thread. */
  setSnooze(threadId: string, snooze: Snooze | null): boolean {
    const statement = snooze
      ? this.db.prepare(`UPDATE threads SET snoozed_until = ?,
          snoozed_through_message_at = COALESCE(last_message_at, '') WHERE id = ?`)
      : this.db.prepare("UPDATE threads SET snoozed_until = NULL, snoozed_through_message_at = NULL WHERE id = ?");
    const params = snooze ? [snooze.kind === "until" ? snooze.until : null, threadId] : [threadId];
    return Number(statement.run(...params).changes) > 0;
  }

  setOwnerTitle(threadId: string, title: string): boolean {
    return Number(this.db.prepare("UPDATE threads SET owner_title = ? WHERE id = ?")
      .run(title.trim() || null, threadId).changes) > 0;
  }

  purgeBlacklisted(blacklist: { paths: string[]; repos: string[] }): number {
    const conditions: string[] = [];
    const params: string[] = [];
    for (const repo of blacklist.repos) { conditions.push("lower(repo) = lower(?)"); params.push(repo); }
    for (const path of blacklist.paths) {
      conditions.push("(project = ? COLLATE NOCASE OR project LIKE ? || '/%' COLLATE NOCASE)");
      params.push(path, path);
    }
    if (!conditions.length) return 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const where = conditions.join(" OR ");
      this.db.prepare(
        `DELETE FROM schedule_event_watermarks WHERE thread_id IN (SELECT id FROM threads WHERE ${where})`,
      ).run(...params);
      const deleted = Number(this.db.prepare(`DELETE FROM threads WHERE ${where}`).run(...params).changes);
      this.db.exec("COMMIT");
      return deleted;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Saving a run-finished schedule claims every matching run already terminal, in the same
   * transaction, so creating, editing, or re-enabling it never replays history. */
  saveSchedule(schedule: ScheduleDefinition): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.upsertSchedule(schedule);
      if (schedule.trigger.kind === ScheduleKind.RunFinished) {
        this.db.prepare(
          `INSERT OR IGNORE INTO schedule_run_finished_claims (schedule_id, agent_run_id, claimed_at)
           SELECT :scheduleId, run.id, :updatedAt FROM agent_runs run
           WHERE run.wake_schedule_id = :scheduleId AND run.status NOT IN ${LIVE_AGENT_RUN_STATUS_SQL}`,
        ).run({ scheduleId: schedule.id, updatedAt: schedule.updatedAt });
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private upsertSchedule(schedule: ScheduleDefinition): void {
    this.db.prepare(
      `INSERT INTO schedules (
         id, name, enabled, trigger_kind, trigger_json, payload_kind, payload_json,
         cwd, timeout_seconds, revision, created_at, updated_at, next_run_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled,
         trigger_kind = excluded.trigger_kind, trigger_json = excluded.trigger_json,
         payload_kind = excluded.payload_kind, payload_json = excluded.payload_json,
         cwd = excluded.cwd, timeout_seconds = excluded.timeout_seconds,
         revision = excluded.revision, updated_at = excluded.updated_at,
         next_run_at = excluded.next_run_at, deleted_at = NULL`,
    ).run(
      schedule.id, schedule.name, schedule.enabled ? 1 : 0, schedule.trigger.kind,
      JSON.stringify(schedule.trigger), schedule.payload.kind, JSON.stringify(schedule.payload),
      schedule.cwd, schedule.timeoutSeconds, schedule.revision,
      schedule.createdAt, schedule.updatedAt, schedule.nextRunAt,
    );
  }

  listSchedules(options: { includeDeleted?: boolean } = {}): ScheduleDefinition[] {
    const rows = this.db.prepare(
      `SELECT id, name, enabled, trigger_json AS triggerJson, payload_json AS payloadJson,
              cwd, timeout_seconds AS timeoutSeconds, revision, created_at AS createdAt,
              updated_at AS updatedAt, next_run_at AS nextRunAt
       FROM schedules ${options.includeDeleted ? "" : "WHERE deleted_at IS NULL"}
       ORDER BY name COLLATE NOCASE`,
    ).all() as unknown as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id), name: String(row.name), enabled: Boolean(row.enabled),
      trigger: JSON.parse(String(row.triggerJson)) as ScheduleTrigger,
      payload: JSON.parse(String(row.payloadJson)) as ScheduledPayload,
      cwd: String(row.cwd), timeoutSeconds: Number(row.timeoutSeconds), revision: Number(row.revision),
      createdAt: String(row.createdAt), updatedAt: String(row.updatedAt),
      nextRunAt: row.nextRunAt == null ? null : String(row.nextRunAt),
    }));
  }

  scheduleById(id: string): ScheduleDefinition | undefined {
    return this.listSchedules().find((schedule) => schedule.id === id);
  }

  dueSchedules(nowIso: string): ScheduleDefinition[] {
    const ids = this.db.prepare(
      `SELECT id FROM schedules WHERE deleted_at IS NULL AND enabled = 1
       AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC, id ASC`,
    ).all(nowIso) as Array<{ id: string }>;
    return ids.flatMap(({ id }) => this.scheduleById(id) ?? []);
  }

  softDeleteSchedule(id: string): boolean {
    return Number(this.db.prepare(
      "UPDATE schedules SET enabled = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
    ).run(this.now(), this.now(), id).changes) > 0;
  }

  updateScheduleNextRun(
    id: string,
    nextRunAt: string | null,
    enabled: boolean,
    expectedRevision: number,
  ): boolean {
    return Number(this.db.prepare(
      `UPDATE schedules SET next_run_at = ?, enabled = ?, updated_at = ?, revision = revision + 1
       WHERE id = ? AND deleted_at IS NULL AND revision = ?`,
    ).run(nextRunAt, enabled ? 1 : 0, this.now(), id, expectedRevision).changes) > 0;
  }

  claimScheduledRun(params: {
    id: string;
    schedule: ScheduleDefinition;
    scheduledFor: string;
    nextRunAt: string | null;
    enabled: boolean;
    triggerContext: ScheduleTriggerContext;
  }): ScheduleRun | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = Number(this.db.prepare(
        `UPDATE schedules SET next_run_at = ?, enabled = ?, updated_at = ?, revision = revision + 1
         WHERE id = ? AND deleted_at IS NULL AND enabled = 1 AND revision = ? AND next_run_at = ?`,
      ).run(
        params.nextRunAt,
        params.enabled ? 1 : 0,
        this.now(),
        params.schedule.id,
        params.schedule.revision,
        params.scheduledFor,
      ).changes) > 0;
      if (!claimed) {
        this.db.exec("COMMIT");
        return null;
      }
      const run = this.insertScheduleRun({
        id: params.id,
        schedule: params.schedule,
        trigger: ScheduleRunTrigger.Scheduled,
        scheduledFor: params.scheduledFor,
        triggerContext: params.triggerContext,
        createdAt: this.now(),
      });
      this.db.exec("COMMIT");
      return run;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createScheduleRun(params: {
    id: string; schedule: ScheduleDefinition; trigger: ScheduleRunTrigger;
    scheduledFor: string | null; triggerContext?: ScheduleTriggerContext;
  }): ScheduleRun {
    return this.insertScheduleRun({ ...params, createdAt: this.now() });
  }

  private insertScheduleRun(params: {
    id: string;
    schedule: ScheduleDefinition;
    trigger: ScheduleRunTrigger;
    scheduledFor: string | null;
    triggerContext?: ScheduleTriggerContext;
    createdAt: string;
  }): ScheduleRun {
    this.db.prepare(
      `INSERT INTO schedule_runs (
         id, schedule_id, trigger, trigger_context_json, payload_snapshot_json,
         cwd, timeout_seconds, status, created_at, scheduled_for, started_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.id, params.schedule.id, params.trigger,
      params.triggerContext === undefined ? null : JSON.stringify(params.triggerContext),
      JSON.stringify(params.schedule.payload), params.schedule.cwd, params.schedule.timeoutSeconds,
      ScheduleRunStatus.Running, params.createdAt, params.scheduledFor, params.createdAt,
    );
    return this.scheduleRunById(params.id)!;
  }

  finishScheduleRun(id: string, outcome: {
    status: ScheduleRunStatus.Completed | ScheduleRunStatus.Failed | ScheduleRunStatus.Interrupted;
    exitCode: number | null; stdoutTail: string | null; stderrTail: string | null;
    error: string | null; transcriptId: string | null;
  }): ScheduleRun {
    this.db.prepare(
      `UPDATE schedule_runs SET status = ?, finished_at = ?, exit_code = ?, stdout_tail = ?,
       stderr_tail = ?, error = ?, transcript_id = ? WHERE id = ?`,
    ).run(
      outcome.status, this.now(), outcome.exitCode, outcome.stdoutTail,
      outcome.stderrTail, outcome.error, outcome.transcriptId, id,
    );
    return this.scheduleRunById(id)!;
  }

  recordScheduleRunCommandPid(id: string, pid: number): void {
    this.db.prepare("UPDATE schedule_runs SET command_pid = ? WHERE id = ?").run(pid, id);
  }

  runningScheduleRunCommandPids(): number[] {
    return (this.db.prepare(
      "SELECT command_pid FROM schedule_runs WHERE status = ? AND command_pid IS NOT NULL",
    ).all(ScheduleRunStatus.Running) as Array<{ command_pid: number }>).map((row) => row.command_pid);
  }

  markRunningScheduleRunsInterrupted(reason: string): number {
    return Number(this.db.prepare(
      "UPDATE schedule_runs SET status = ?, finished_at = ?, error = ? WHERE status = ?",
    ).run(ScheduleRunStatus.Interrupted, this.now(), reason, ScheduleRunStatus.Running).changes);
  }

  createAgentRun(insert: AgentRunInsert): AgentRun {
    this.db.prepare(
      `INSERT INTO agent_runs (
         id, harness, task, cwd, parent_thread_id, model, effort, depth, status, created_at,
         child_session_id, acpx_record_id, retry_of_run_id, resume_of_run_id, completion_run_ids, timeout_seconds,
         origin, wake_schedule_id, role
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      insert.id, insert.harness, insert.task, insert.cwd, insert.parentThreadId ?? null,
      insert.model ?? null, insert.effort ?? null, insert.depth, AgentRunStatus.Pending, this.now(),
      insert.childSessionId ?? null, insert.acpxRecordId ?? null,
      insert.retryOfRunId ?? null, insert.resumeOfRunId ?? null,
      JSON.stringify(insert.completionRunIds ?? []), insert.timeoutSeconds, insert.origin ?? null,
      insert.wakeScheduleId ?? null, insert.role ?? null,
    );
    return this.agentRunById(insert.id)!;
  }

  /** The most recent run whose child session equals this id, used for depth and monitor joins. */
  agentRunByChildSession(childSessionId: string): AgentRun | undefined {
    const row = this.db.prepare(
      `SELECT ${AGENT_RUN_COLUMNS} FROM agent_runs
       WHERE child_session_id = ? ORDER BY created_at DESC LIMIT 1`,
    ).get(childSessionId) as unknown as AgentRunDbRow | undefined;
    return toAgentRun(row);
  }

  /** Start the oldest pending run iff fewer than `maxRunning` rows are running — one transaction,
   * so a concurrent claim can never overshoot the cap. */
  claimNextPendingAgentRun(maxRunning: number): AgentRun | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const { running } = this.db.prepare(
        "SELECT COUNT(*) AS running FROM agent_runs WHERE status = ?",
      ).get(AgentRunStatus.Running) as { running: number };
      if (running >= maxRunning) {
        this.db.exec("COMMIT");
        return null;
      }
      const next = this.db.prepare(
        "SELECT id FROM agent_runs WHERE status = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
      ).get(AgentRunStatus.Pending) as { id: string } | undefined;
      if (!next) {
        this.db.exec("COMMIT");
        return null;
      }
      this.db.prepare(
        "UPDATE agent_runs SET status = ?, started_at = ? WHERE id = ?",
      ).run(AgentRunStatus.Running, this.now(), next.id);
      this.db.exec("COMMIT");
      return this.agentRunById(next.id)!;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Explicit activity from the child's runtime; rejected once the row is terminal. */
  recordAgentRunActivity(id: string, update: AgentRunActivityUpdate): AgentRun | null {
    const identity = update.harnessIdentity === undefined
      ? undefined
      : harnessIdentityObservation({
          model: update.harnessIdentity.observed ? update.harnessIdentity.model : undefined,
          effort: update.harnessIdentity.observed ? update.harnessIdentity.effort : undefined,
        });
    const changed = Number(this.db.prepare(
      `UPDATE agent_runs SET
         activity = COALESCE(?, activity),
         last_activity_at = ?,
         child_session_id = COALESCE(?, child_session_id),
         acpx_record_id = COALESCE(?, acpx_record_id),
         effort_applied = COALESCE(?, effort_applied),
         prompt_submitted = MAX(prompt_submitted, ?),
         harness_model = CASE WHEN ? IS NULL THEN harness_model ELSE ? END,
         harness_effort = CASE WHEN ? IS NULL THEN harness_effort ELSE ? END,
         harness_identity_observed = COALESCE(?, harness_identity_observed)
       WHERE id = ? AND status = ?`,
    ).run(
      update.activity ?? null, this.now(), update.childSessionId ?? null,
      update.acpxRecordId ?? null,
      update.effortApplied === undefined ? null : Number(update.effortApplied),
      Number(update.promptSubmitted === true),
      identity === undefined ? null : Number(identity.observed), identity?.observed ? identity.model ?? null : null,
      identity === undefined ? null : Number(identity.observed), identity?.observed ? identity.effort ?? null : null,
      identity === undefined ? null : Number(identity.observed),
      id, AgentRunStatus.Running,
    ).changes) > 0;
    return changed ? this.agentRunById(id)! : null;
  }

  /** Finalize a run. Terminal states are monotonic: only pending/running rows can finish. */
  /** Run `fn` as one SQLite savepoint: a terminal status and its result record, or a sequence
   * number and its event, commit together or not at all. Savepoints nest inside a transaction. */
  private atomically<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT agent_run_log");
    try {
      const result = fn();
      this.db.exec("RELEASE agent_run_log");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO agent_run_log");
      this.db.exec("RELEASE agent_run_log");
      this.eventLogBytes.clear(); // recounted from the rows on the next append
      throw error;
    }
  }

  finishAgentRun(id: string, outcome: AgentRunOutcome): AgentRun | null {
    return this.atomically(() => this.finishAgentRunInTransaction(id, outcome));
  }

  private finishAgentRunInTransaction(id: string, outcome: AgentRunOutcome): AgentRun | null {
    const changed = Number(this.db.prepare(
      `UPDATE agent_runs SET status = ?, finished_at = ?, result_tail = ?, error = ?,
         child_session_id = COALESCE(?, child_session_id),
         acpx_record_id = COALESCE(?, acpx_record_id)
       WHERE id = ? AND status IN (?, ?)`,
    ).run(
      outcome.status, this.now(), outcome.resultTail, outcome.error,
      outcome.childSessionId ?? null, outcome.acpxRecordId ?? null,
      id, AgentRunStatus.Pending, AgentRunStatus.Running,
    ).changes) > 0;
    if (!changed) return null;
    const run = this.agentRunById(id)!;
    this.appendResultRecord(run);
    return run;
  }

  markRunningAgentRunsInterrupted(reason: string): string[] {
    return this.atomically(() => this.markRunningAgentRunsInterruptedInTransaction(reason));
  }

  private markRunningAgentRunsInterruptedInTransaction(reason: string): string[] {
    const ids = (this.db.prepare(
      "SELECT id FROM agent_runs WHERE status = ? ORDER BY created_at ASC",
    ).all(AgentRunStatus.Running) as Array<{ id: string }>).map((row) => row.id);
    if (ids.length) {
      this.db.prepare(
        "UPDATE agent_runs SET status = ?, finished_at = ?, error = ? WHERE status = ?",
      ).run(AgentRunStatus.Interrupted, this.now(), reason, AgentRunStatus.Running);
      for (const id of ids) this.appendResultRecord(this.agentRunById(id)!);
    }
    return ids;
  }

  /** Reconciliation sweep: a running row with no live in-process turn and no activity since
   * the cutoff is lost. Liveness comes from the executor's active-turn set — persisted rows
   * alone never keep a run alive, and a live turn is never reclaimed. */
  markAgentRunsLost(liveRunIds: readonly string[], activityCutoffIso: string): string[] {
    const live = new Set(liveRunIds);
    const stale = (this.db.prepare(
      `SELECT id FROM agent_runs WHERE status = ?
        AND COALESCE(last_activity_at, started_at, created_at) < ?
       ORDER BY created_at ASC`,
    ).all(AgentRunStatus.Running, activityCutoffIso) as Array<{ id: string }>)
      .map((row) => row.id)
      .filter((id) => !live.has(id));
    const mark = this.db.prepare(
      "UPDATE agent_runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = ?",
    );
    const committed: string[] = [];
    for (const id of stale) {
      try {
        this.atomically(() => {
          mark.run(AgentRunStatus.Lost, this.now(), "run lost: no live turn and no recent activity", id, AgentRunStatus.Running);
          this.appendResultRecord(this.agentRunById(id)!);
        });
      } catch (error) {
        throw new PartialAgentRunSweepError(committed, error);
      }
      committed.push(id);
    }
    return committed;
  }

  /** Append one child stream event while the run is running; returns its sequence number. */
  appendAgentRunEvent(runId: string, event: AgentRunStreamEvent): number | null {
    const running = this.db.prepare("SELECT 1 FROM agent_runs WHERE id = ? AND status = ?")
      .get(runId, AgentRunStatus.Running);
    if (!running) return null;
    return this.atomically(() => {
      const seq = this.insertLogRecord(runId, event);
      this.enforceEventLogBudget(runId);
      return seq;
    });
  }

  /** The run's log after `afterSeq`, in order. The final entry is the terminal record once written. */
  /** The run's log after `afterSeq`, read lazily in order, so a consumer can stop at backpressure
   * without materializing the rest. Breaking out of the loop finalizes the statement. */
  *iterateAgentRunEvents(runId: string, afterSeq = 0): Generator<AgentRunLogEntry> {
    const rows = this.db.prepare(
      "SELECT seq, at, record FROM agent_run_events WHERE run_id = ? AND seq > ? ORDER BY seq",
    ).iterate(runId, afterSeq) as Iterable<{ seq: number; at: string; record: string }>;
    for (const row of rows) yield { seq: row.seq, at: row.at, record: JSON.parse(row.record) as AgentRunLogRecord };
  }

  /** The last sequence number ever issued for the run, or null for a run that never logged. */
  agentRunLastSeq(runId: string): number | null {
    return (this.db.prepare("SELECT last_seq FROM agent_run_event_sequences WHERE run_id = ?")
      .get(runId) as { last_seq: number } | undefined)?.last_seq ?? null;
  }

  agentRunEvents(runId: string, afterSeq = 0): AgentRunLogEntry[] {
    return (this.db.prepare(
      "SELECT seq, at, record FROM agent_run_events WHERE run_id = ? AND seq > ? ORDER BY seq",
    ).all(runId, afterSeq) as Array<{ seq: number; at: string; record: string }>)
      .map((row) => ({ seq: row.seq, at: row.at, record: JSON.parse(row.record) as AgentRunLogRecord }));
  }

  private appendResultRecord(run: AgentRun): void {
    const record: AgentRunResultRecord = {
      type: "result",
      runId: run.id,
      status: run.status,
      ...(run.error ? { error: { message: run.error } } : {}),
    };
    this.insertLogRecord(run.id, record);
  }

  private insertLogRecord(runId: string, record: AgentRunLogRecord): number {
    const text = JSON.stringify(record);
    const bytes = Buffer.byteLength(text);
    // The sequence lives apart from the retained rows, so eviction can never reuse a number a
    // follower has already seen. A run logged before this counter existed continues from its max.
    const { seq } = this.db.prepare(
      `INSERT INTO agent_run_event_sequences (run_id, last_seq)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_run_events WHERE run_id = ?))
       ON CONFLICT (run_id) DO UPDATE SET last_seq = last_seq + 1
       RETURNING last_seq AS seq`,
    ).get(runId, runId) as { seq: number };
    this.db.prepare(
      "INSERT INTO agent_run_events (run_id, seq, at, record, bytes) VALUES (?, ?, ?, ?, ?)",
    ).run(runId, seq, this.now(), text, bytes);
    const known = this.eventLogBytes.get(runId);
    if (known !== undefined) this.eventLogBytes.set(runId, known + bytes);
    return seq;
  }

  private enforceEventLogBudget(runId: string): void {
    let total = this.eventLogBytes.get(runId);
    if (total === undefined) {
      total = (this.db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM agent_run_events WHERE run_id = ?")
        .get(runId) as { total: number }).total;
      this.eventLogBytes.set(runId, total);
    }
    if (total <= this.eventLogMaxBytes) return;
    const oldest = this.db.prepare(
      "SELECT seq, bytes FROM agent_run_events WHERE run_id = ? ORDER BY seq",
    ).iterate(runId) as Iterable<{ seq: number; bytes: number }>;
    let through = 0;
    for (const row of oldest) {
      if (total <= this.eventLogMaxBytes) break;
      total -= row.bytes;
      through = row.seq;
    }
    this.db.prepare("DELETE FROM agent_run_events WHERE run_id = ? AND seq <= ?").run(runId, through);
    this.eventLogBytes.set(runId, total);
  }

  agentRunById(id: string): AgentRun | undefined {
    const row = this.db.prepare(
      `SELECT ${AGENT_RUN_COLUMNS} FROM agent_runs WHERE id = ?`,
    ).get(id) as unknown as AgentRunDbRow | undefined;
    return toAgentRun(row);
  }

  listAgentRuns(filter: { parentThreadId?: string } = {}): AgentRun[] {
    const sql = `SELECT ${AGENT_RUN_COLUMNS} FROM agent_runs
                 ${filter.parentThreadId !== undefined ? "WHERE parent_thread_id = ?" : ""}
                 ORDER BY created_at DESC, rowid DESC`;
    const statement = this.db.prepare(sql);
    const rows = (
      filter.parentThreadId !== undefined ? statement.all(filter.parentThreadId) : statement.all()
    ) as unknown as AgentRunDbRow[];
    return rows.map((row) => toAgentRun(row)!);
  }

  /** Register creation provenance and replace the root's selection in one SQLite transaction.
   * An existing exact path is reused only when its immutable repository identity agrees. */
  registerAndSelectWorktree(
    threadId: string,
    worktree: RegisteredWorktree,
    selectedAt: string,
  ): RegisteredWorktree {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.worktreeByPath(worktree.path);
      if (existing) {
        if (existing.repository !== worktree.repository || existing.gitCommonDir !== worktree.gitCommonDir) {
          throw new Error(`registered worktree identity conflicts at ${worktree.path}`);
        }
      } else {
        this.db.prepare(
          `INSERT INTO worktrees (
             id, repository, path, git_common_dir, created_by_thread_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          worktree.id,
          worktree.repository,
          worktree.path,
          worktree.gitCommonDir,
          worktree.createdByThreadId,
          worktree.createdAt,
        );
      }
      const selected = existing ?? worktree;
      this.upsertWorktreeSelection(threadId, selected.id, selectedAt);
      this.db.exec("COMMIT");
      return selected;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  selectWorktree(threadId: string, worktreeId: string, selectedAt: string): RegisteredWorktree {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const worktree = this.worktreeById(worktreeId);
      if (!worktree) throw new Error(`worktree not found: ${worktreeId}`);
      this.upsertWorktreeSelection(threadId, worktreeId, selectedAt);
      this.db.exec("COMMIT");
      return worktree;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  worktreeById(id: string): RegisteredWorktree | undefined {
    return this.db.prepare(`SELECT ${WORKTREE_COLUMNS} FROM worktrees WHERE id = ?`)
      .get(id) as unknown as RegisteredWorktree | undefined;
  }

  selectedWorktree(threadId: string): RegisteredWorktree | undefined {
    return this.db.prepare(
      `SELECT ${JOINED_WORKTREE_COLUMNS}
       FROM thread_worktrees selection
       JOIN worktrees w ON w.id = selection.worktree_id
       WHERE selection.thread_id = ?`,
    ).get(threadId) as unknown as RegisteredWorktree | undefined;
  }

  listWorktrees(repository?: string): RegisteredWorktree[] {
    const statement = this.db.prepare(
      `SELECT ${WORKTREE_COLUMNS} FROM worktrees
       ${repository === undefined ? "" : "WHERE repository = ?"}
       ORDER BY created_at ASC, id ASC`,
    );
    return (repository === undefined ? statement.all() : statement.all(repository)) as unknown as RegisteredWorktree[];
  }

  private worktreeByPath(path: string): RegisteredWorktree | undefined {
    return this.db.prepare(`SELECT ${WORKTREE_COLUMNS} FROM worktrees WHERE path = ?`)
      .get(path) as unknown as RegisteredWorktree | undefined;
  }

  private upsertWorktreeSelection(threadId: string, worktreeId: string, selectedAt: string): void {
    this.db.prepare(
      `INSERT INTO thread_worktrees (thread_id, worktree_id, selected_at)
       VALUES (?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         worktree_id = excluded.worktree_id, selected_at = excluded.selected_at`,
    ).run(threadId, worktreeId, selectedAt);
  }

  private hasLiveWorkBelow(threadId: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM threads t WHERE t.id = ? AND ${HAS_LIVE_WORK_BELOW_SQL}`,
    ).get(threadId));
  }

  listNeedsYouMessageVersions(): Array<{ threadId: string; lastMessageAt: string }> {
    return this.db.prepare(
      `SELECT t.id AS threadId, t.last_message_at AS lastMessageAt
       FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
        AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
       WHERE ${EFFECTIVE_THREAD_STATE_SQL} = 'needs-you' AND t.last_message_at IS NOT NULL
         AND NOT ${AWAITING_HOLDS_SQL} AND NOT ${SNOOZE_HOLDS_SQL}
       ORDER BY t.last_message_at ASC`,
    ).all({ now: this.now() }) as Array<{ threadId: string; lastMessageAt: string }>;
  }

  claimNeedsYouScheduleRun(params: {
    id: string; schedule: ScheduleDefinition;
    changes: readonly { threadId: string; lastMessageAt: string }[];
  }): { run: ScheduleRun; threadIds: string[]; observedThrough: string } | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const read = this.db.prepare(
        "SELECT last_message_at AS lastMessageAt FROM schedule_event_watermarks WHERE schedule_id = ? AND thread_id = ?",
      );
      const eligible = this.db.prepare(
        `SELECT 1 FROM threads t JOIN thread_details detail ON detail.thread_id = t.id
          AND detail.version = (SELECT MAX(version) FROM thread_details WHERE thread_id = t.id)
         WHERE t.id = ? AND t.last_message_at = ? AND ${EFFECTIVE_THREAD_STATE_SQL} = 'needs-you'
           AND NOT ${AWAITING_HOLDS_SQL} AND NOT ${SNOOZE_HOLDS_SQL}`,
      );
      const now = this.now();
      const fresh = params.changes.filter((change) => {
        if (!eligible.get({ now }, change.threadId, change.lastMessageAt)) return false;
        const prior = read.get(params.schedule.id, change.threadId) as { lastMessageAt: string } | undefined;
        return prior?.lastMessageAt !== change.lastMessageAt;
      });
      if (!fresh.length) { this.db.exec("COMMIT"); return null; }
      const observedThrough = fresh.reduce(
        (latest, change) => change.lastMessageAt > latest ? change.lastMessageAt : latest,
        fresh[0].lastMessageAt,
      );
      const threadIds = fresh.map((change) => change.threadId);
      const context = { threadIds, observedThrough };
      const createdAt = this.now();
      const run = this.insertScheduleRun({
        id: params.id,
        schedule: params.schedule,
        trigger: ScheduleRunTrigger.NeedsYou,
        scheduledFor: null,
        triggerContext: context,
        createdAt,
      });
      const write = this.db.prepare(
        `INSERT INTO schedule_event_watermarks (schedule_id, thread_id, last_message_at)
         VALUES (?, ?, ?) ON CONFLICT(schedule_id, thread_id)
         DO UPDATE SET last_message_at = excluded.last_message_at`,
      );
      for (const change of fresh) write.run(params.schedule.id, change.threadId, change.lastMessageAt);
      this.db.exec("COMMIT");
      return { run, threadIds, observedThrough };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** The oldest unclaimed terminal run that matches the schedule, claimed together with its schedule run. A claim
   * holds unless its schedule run ended `interrupted` (stopped or killed mid-wake); then the run is
   * claimed again, so delivery is at least once. A claim with no schedule run is history from
   * `saveSchedule` and always holds. The revision check ends a flush that outlived an edit, disable,
   * or delete. */
  claimRunFinishedScheduleRun(params: {
    id: string; schedule: ScheduleDefinition;
  }): { run: ScheduleRun; context: RunFinishedTriggerContext } | null {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db.prepare(
        "SELECT 1 FROM schedules WHERE id = ? AND deleted_at IS NULL AND enabled = 1 AND revision = ?",
      ).get(params.schedule.id, params.schedule.revision);
      const finished = current && this.db.prepare(
        `SELECT run.id AS runId, run.status, run.origin, run.finished_at AS finishedAt
         FROM agent_runs run
         WHERE run.wake_schedule_id = :scheduleId AND run.status NOT IN ${LIVE_AGENT_RUN_STATUS_SQL}
           AND NOT EXISTS (SELECT 1 FROM schedule_run_finished_claims claim
             LEFT JOIN schedule_runs wake ON wake.id = claim.schedule_run_id
             WHERE claim.schedule_id = :scheduleId AND claim.agent_run_id = run.id
               AND (wake.status IS NULL OR wake.status != '${ScheduleRunStatus.Interrupted}'))
         ORDER BY run.finished_at ASC, run.created_at ASC LIMIT 1`,
      ).get({ scheduleId: params.schedule.id }) as RunFinishedTriggerContext | undefined;
      if (!finished) { this.db.exec("COMMIT"); return null; }
      const context = { ...finished };
      const createdAt = this.now();
      const run = this.insertScheduleRun({
        id: params.id,
        schedule: params.schedule,
        trigger: ScheduleRunTrigger.RunFinished,
        scheduledFor: null,
        triggerContext: context,
        createdAt,
      });
      this.db.prepare(
        `INSERT INTO schedule_run_finished_claims (schedule_id, agent_run_id, schedule_run_id, claimed_at)
         VALUES (?, ?, ?, ?) ON CONFLICT (schedule_id, agent_run_id)
         DO UPDATE SET schedule_run_id = excluded.schedule_run_id, claimed_at = excluded.claimed_at`,
      ).run(params.schedule.id, context.runId, run.id, createdAt);
      this.db.exec("COMMIT");
      return { run, context };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listScheduleRuns(scheduleId?: string): ScheduleRun[] {
    const sql = `SELECT id, schedule_id AS scheduleId, trigger, status,
                        scheduled_for AS scheduledFor, started_at AS startedAt,
                        finished_at AS finishedAt, exit_code AS exitCode,
                        stdout_tail AS stdoutTail, stderr_tail AS stderrTail,
                        error, transcript_id AS transcriptId, attempt_count AS attemptCount
                 FROM schedule_runs ${scheduleId ? "WHERE schedule_id = ?" : ""}
                 ORDER BY created_at DESC, rowid DESC`;
    return (scheduleId ? this.db.prepare(sql).all(scheduleId) : this.db.prepare(sql).all()) as unknown as ScheduleRun[];
  }

  /** Each current schedule's latest runs, newest first within a schedule. When none of them is
   * unread, its newest older unread run follows, so quiet runs never push a failure out of sight. */
  recentScheduleRuns(perSchedule: number): ScheduleRunSummary[] {
    const schedules = this.db.prepare(
      "SELECT id, COALESCE(seen_through_run_at, '') AS seenThrough FROM schedules WHERE deleted_at IS NULL",
    ).all() as Array<{ id: string; seenThrough: string }>;
    const select = `SELECT id, schedule_id AS scheduleId, status, started_at AS startedAt, finished_at AS finishedAt,
                           error, stdout_tail AS stdoutTail
                    FROM schedule_runs WHERE schedule_id = ?`;
    const latest = this.db.prepare(`${select} ORDER BY created_at DESC, rowid DESC LIMIT ?`);
    const newestUnread = this.db.prepare(
      `${select} AND finished_at > ? AND (status != 'completed' OR TRIM(stdout_tail, CHAR(9, 10, 13, 32)) != '')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    type Row = Omit<ScheduleRunSummary, "preview" | "unread"> & { stdoutTail: string | null };
    return schedules.flatMap(({ id, seenThrough }) => {
      const summarize = (rows: unknown[]) => (rows as Row[]).map(({ stdoutTail, ...run }) => {
        const preview = outputPreview(stdoutTail);
        const worthReading = run.status !== ScheduleRunStatus.Completed || preview !== null;
        return { ...run, preview, unread: worthReading && run.finishedAt !== null && run.finishedAt > seenThrough };
      });
      const listed = summarize(latest.all(id, perSchedule));
      return listed.some(({ unread }) => unread) ? listed : [...listed, ...summarize(newestUnread.all(id, seenThrough))];
    });
  }

  /** Move the run's schedule forward to seen through this run. Opening a run that is still going
   * covers the runs before it and leaves its own result unread. */
  markScheduleRunSeen(id: string): boolean {
    return Number(this.db.prepare(
      `UPDATE schedules SET seen_through_run_at = run.through
       FROM (SELECT schedule_id, COALESCE(finished_at, created_at) AS through FROM schedule_runs WHERE id = ?) AS run
       WHERE schedules.id = run.schedule_id AND run.through > COALESCE(schedules.seen_through_run_at, '')`,
    ).run(id).changes) > 0;
  }

  scheduleRunById(id: string): ScheduleRun | undefined {
    return this.db.prepare(
      `SELECT id, schedule_id AS scheduleId, trigger, status,
              scheduled_for AS scheduledFor, started_at AS startedAt,
              finished_at AS finishedAt, exit_code AS exitCode,
              stdout_tail AS stdoutTail, stderr_tail AS stderrTail,
              error, transcript_id AS transcriptId, attempt_count AS attemptCount
       FROM schedule_runs WHERE id = ?`,
    ).get(id) as unknown as ScheduleRun | undefined;
  }

  close(): void {
    this.db.close();
  }
}
