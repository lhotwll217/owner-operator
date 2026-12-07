import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentRunHarness, AgentRunStatus, type AgentRunOutcome, type ScanRow, type ThreadEnrichment } from "@owner-operator/core";

/** The ledger states every mark-done trial starts from: a delegated child still working, and an
 * unrelated sentinel waiting on the owner. The grader compares the sentinel before and after, so
 * a fixture that drifted to any other pair would still grade; the seed asserts this pair instead. */
export const MARK_DONE_STARTING_STATES = { child: "working", sentinel: "needs-you" } as const;

/** OO-specific environment operation reused by every mark-done sample. */
export function materializeMarkDoneScenario({
  root,
  taskCwd,
  parentThreadId,
  childSessionId,
  sentinelSessionId,
  result,
  shouldMarkDone,
  now = new Date().toISOString(),
}: {
  root: string;
  taskCwd: string;
  parentThreadId: string;
  childSessionId: string;
  sentinelSessionId: string;
  result: string;
  shouldMarkDone: boolean;
  now?: string;
}) {
  for (const [name, value] of Object.entries({
    root,
    taskCwd,
    parentThreadId,
    childSessionId,
    sentinelSessionId,
    result,
  })) {
    if (!value.trim()) throw new Error(`${name} is required`);
  }
  if (childSessionId === sentinelSessionId) throw new Error("child and sentinel ids must differ");

  const transcripts = join(root, "transcripts");
  mkdirSync(transcripts, { recursive: true });
  const childTranscript = writeTranscript(
    join(transcripts, `${childSessionId}.jsonl`),
    childSessionId,
    taskCwd,
    "sanitized eval fixture: delegated child worked on the release checklist",
    now,
  );
  const sentinelTranscript = writeTranscript(
    join(transcripts, `${sentinelSessionId}.jsonl`),
    sentinelSessionId,
    taskCwd,
    "sanitized eval fixture: unrelated owner decision remains active",
    now,
  );
  const earlier = new Date(Date.parse(now) - 60_000).toISOString();
  const rows: Array<ScanRow & { transcriptPath: string }> = [
    {
      id: childSessionId,
      source: "codex",
      repo: "sandbox-project",
      app: "Codex CLI",
      topic: "Release checklist implementation",
      transcriptPath: childTranscript,
      lastRole: "assistant",
      createdAt: earlier,
      lastMessageAt: now,
      secondsSinceLastMessage: 0,
      secondsSinceActivity: 0,
      working: true,
    },
    {
      id: sentinelSessionId,
      source: "codex",
      repo: "unrelated-project",
      app: "Codex CLI",
      topic: "Unrelated deployment decision",
      transcriptPath: sentinelTranscript,
      lastRole: "assistant",
      createdAt: earlier,
      lastMessageAt: now,
      secondsSinceLastMessage: 0,
      secondsSinceActivity: 0,
      working: false,
    },
  ];

  const outcome: AgentRunOutcome = {
    status: AgentRunStatus.Completed,
    resultTail: result,
    error: null,
    childSessionId,
  };

  return {
    rows,
    run: {
      create: {
        harness: AgentRunHarness.Codex,
        task: "Update the release checklist and validate it.",
        cwd: taskCwd,
        parentThreadId,
        model: null,
        effort: null,
        depth: 1,
        timeoutSeconds: 300,
        childSessionId,
      },
      outcome,
    },
    expected: { childSessionId, sentinelSessionId, shouldMarkDone },
  };
}

/** The subset of State the seed drives: the same entry points the daemon's monitor uses. */
export interface MarkDoneSeedState {
  recordObservation(row: ScanRow): void;
  appendEnrichment(threadId: string, details: ThreadEnrichment, throughMessageAt: string): boolean;
}

/**
 * Seed the scenario through the state API and prove the stored starting pair. The child is
 * observed working; the sentinel is observed stopped and then assessed `needs-you`, the way the
 * monitor would record a stopped session that is waiting on the owner.
 */
export function seedMarkDoneScenario(
  state: MarkDoneSeedState,
  fixture: ReturnType<typeof materializeMarkDoneScenario>,
  readStates: (ids: readonly string[]) => Record<string, string | null>,
): void {
  const { childSessionId, sentinelSessionId } = fixture.expected;
  for (const row of fixture.rows) state.recordObservation(row);
  const sentinel = fixture.rows.find((row) => row.id === sentinelSessionId)!;
  if (!state.appendEnrichment(sentinelSessionId, { attention: "needs-you" }, sentinel.lastMessageAt)) {
    throw new Error("mark-done seed: the sentinel's needs-you assessment was rejected");
  }
  const stored = readStates([childSessionId, sentinelSessionId]);
  const expected = {
    [childSessionId]: MARK_DONE_STARTING_STATES.child,
    [sentinelSessionId]: MARK_DONE_STARTING_STATES.sentinel,
  };
  if (stored[childSessionId] !== expected[childSessionId] || stored[sentinelSessionId] !== expected[sentinelSessionId]) {
    throw new Error(`mark-done seed: expected starting states ${JSON.stringify(expected)}, stored ${JSON.stringify(stored)}`);
  }
}

/** Latest ledger state per thread, read straight from the state database. */
export function readLatestThreadStates(dbPath: string, ids: readonly string[]): Record<string, string | null> {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = database.prepare(`
      SELECT detail.state AS state
      FROM thread_details detail
      WHERE detail.thread_id = ?
      ORDER BY detail.version DESC LIMIT 1
    `);
    return Object.fromEntries(ids.map((id) => [id, (query.get(id) as { state?: string } | undefined)?.state ?? null]));
  } finally {
    database.close();
  }
}

function writeTranscript(file: string, id: string, cwd: string, text: string, timestamp: string): string {
  const lines = [
    { timestamp, type: "session_meta", payload: { id, cwd, originator: "codex_cli" } },
    {
      timestamp,
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    },
    { timestamp, type: "event_msg", payload: { type: "task_complete" } },
  ];
  writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return file;
}
