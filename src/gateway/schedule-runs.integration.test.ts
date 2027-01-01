// Integration: the widget's Scheduled tab reads recent runs, opens one in full, and marks it seen
// over the real Gateway and State, including the upgrade of a database that predates the mark.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  GatewayEventKind, ScheduleKind, ScheduledPayloadKind, ScheduleRunStatus, ScheduleRunTrigger,
  type ScheduleDefinition, type ScheduleRun, type ScheduleRunSummary,
} from "@owner-operator/core";
import { State } from "../state/state";
import { startGateway, type RunningGateway } from "./server";
import { fakeScanRow, tempOoHome } from "./test/helpers";

const { dir, cleanup } = tempOoHome("oo-schedule-runs");
const dbPath = join(dir, "state.db");
let nowMs = Date.parse("2026-12-01T10:00:00.000Z");
const clock = () => new Date(nowMs).toISOString();
const minutes = (count: number): void => { nowMs += count * 60_000; };
let state = new State(dbPath, { now: clock });

const start = (): Promise<RunningGateway> => startGateway({
  authToken: "token", state,
  monitor: { poll: async () => undefined },
  scheduler: {} as never, agentRuns: {} as never, worktrees: {} as never, chats: {} as never,
  query: {} as never, harness: {} as never, search: {} as never,
  health: () => ({ ok: true, port: 0, pid: process.pid, startedAt: "now", fingerprint: "runs", stale: false, repoRoot: "/test" }),
  ready: () => ({ ready: true, setupRequired: false, modules: { state: true, sessionMonitor: true, scheduler: true, gateway: true } }),
  port: 0,
});
const schedule = (id: string): ScheduleDefinition => state.saveSchedule({
  id, name: id, enabled: true, trigger: { kind: ScheduleKind.NeedsYou },
  payload: { kind: ScheduledPayloadKind.Command, argv: ["true"] },
  cwd: dir, timeoutSeconds: 60, revision: 1, createdAt: clock(), updatedAt: clock(), nextRunAt: null,
});
const begin = (job: ScheduleDefinition) => state.createScheduleRun(job, ScheduleRunTrigger.Manual, null);
const finish = (run: ScheduleRun, stdoutTail: string | null, error: string | null = null) => {
  minutes(1);
  return state.finishScheduleRun(run.id, run.scheduleId, {
    status: error ? ScheduleRunStatus.Failed : ScheduleRunStatus.Completed,
    exitCode: error ? null : 0, stdoutTail, stderrTail: null, error, transcriptId: null,
  });
};

const summary = schedule("summary");
const wake = schedule("wake");
let gateway = await start();
const headers = { authorization: "Bearer token" };
const url = (path: string) => `http://127.0.0.1:${gateway.port}${path}`;
const runs = async (job: ScheduleDefinition) =>
  (await (await fetch(url("/schedule-runs"), { headers })).json() as ScheduleRunSummary[]).filter((run) => run.scheduleId === job.id);
const unread = async (job: ScheduleDefinition) => (await runs(job)).map((run) => run.unread);
const seen = (id: string) => fetch(url(`/schedule-runs/${id}/seen`), { method: "POST", headers, body: "{}" });
const published: string[] = [];
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

try {
  assert.equal((await fetch(url("/schedule-runs"))).status, 401);
  assert.deepEqual(await runs(summary), [], "a schedule that never ran lists no runs");

  const quiet = finish(begin(summary), `[truncated to last 32768 bytes]\n\n  Quiet night.  \nNothing needed you.\n`);
  const failed = finish(begin(summary), null, "timed out after 300s");
  assert.deepEqual((await runs(summary)).map(({ id, preview, error, unread: waiting }) => ({ id, preview, error, waiting })), [
    { id: failed.id, preview: null, error: "timed out after 300s", waiting: true },
    { id: quiet.id, preview: "Quiet night.", error: null, waiting: true },
  ], "newest first, each previewing the first line it printed");
  finish(begin(wake), " \n");
  assert.deepEqual(await unread(wake), [false], "a run that succeeded and printed nothing leaves nothing to read");

  const detail = await (await fetch(url(`/schedule-runs/${quiet.id}`), { headers })).json() as ScheduleRun;
  assert.match(detail.stdoutTail ?? "", /Nothing needed you\.\n$/, "one run reads with its full output");
  assert.equal((await fetch(url("/schedule-runs/missing"), { headers })).status, 404);
  assert.equal((await seen("missing")).status, 404);

  state.bus.subscribe((event) => { published.push(event.kind); });
  assert.equal((await seen(quiet.id)).status, 200);
  assert.deepEqual(await unread(summary), [true, false], "opening an older run leaves the newer one unread");
  await seen(failed.id);
  await seen(quiet.id);
  await settle();
  assert.deepEqual(await unread(summary), [false, false], "the mark never moves back");
  assert.deepEqual(published, [GatewayEventKind.ScheduleRunChanged, GatewayEventKind.ScheduleRunChanged], "only an advance is announced");

  minutes(1);
  const going = begin(summary);
  await seen(going.id);
  assert.deepEqual(await unread(summary), [false, false, false]);
  finish(going, "Two sessions need a decision.");
  assert.deepEqual(await unread(summary), [true, false, false], "a run opened while it was going is unread once its result lands");

  for (let index = 0; index < 12; index += 1) finish(begin(wake), "woke");
  assert.equal((await runs(wake)).length, 10, "each schedule lists its latest ten runs");
  await seen((await runs(wake))[0]!.id);
  minutes(1);
  const missed = finish(begin(wake), null, "process exited 1");
  for (let index = 0; index < 12; index += 1) finish(begin(wake), "");
  assert.deepEqual((await runs(wake)).filter((run) => run.unread).map(({ id }) => id), [missed.id],
    "a failure behind more quiet runs than the list holds still waits");
  await seen(missed.id);
  assert.deepEqual([(await runs(wake)).length, (await unread(wake)).some(Boolean)], [10, false], "and leaves once it is opened");
  state.deleteSchedule(wake.id);
  assert.deepEqual(await runs(wake), [], "a deleted schedule lists nothing");

  const failedChat = fakeScanRow({
    id: "failed-chat", source: "pi", app: "Widget", surface: "widget", createdAt: clock(), lastMessageAt: clock(), lastTurnState: "error",
  });
  state.recordObservation(failedChat);
  const chatUnread = () => state.listWidgetChats().map((chat) => chat.unread);
  await gateway.close();
  state.close();
  const legacy = new DatabaseSync(dbPath);
  legacy.exec("ALTER TABLE schedules DROP COLUMN seen_through_run_at");
  legacy.close();
  state = new State(dbPath, { now: clock });
  gateway = await start();
  assert.deepEqual(await unread(summary), [false, false, false], "upgrading marks the runs already finished as seen");
  state.recordObservation({ ...failedChat, lastReplyAt: failedChat.lastMessageAt });
  assert.deepEqual(chatUnread(), [false], "a chat that failed before failures were unread stays quiet once a scan dates its failure");
  minutes(1);
  state.recordObservation({ ...failedChat, lastMessageAt: clock(), lastReplyAt: clock() });
  assert.deepEqual(chatUnread(), [true], "and its next failure is unread");
  finish(begin(state.scheduleById("summary")!), "New result");
  assert.deepEqual(await unread(summary), [true, false, false, false], "and the next result is unread");
  process.stdout.write("ok — schedule runs list, open, and mark seen through the Gateway\n");
} finally {
  await gateway.close();
  state.close();
  cleanup();
}
