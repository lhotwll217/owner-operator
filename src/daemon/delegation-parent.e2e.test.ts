// Every delegation names where it came from. Through `oo runs delegate` and the daemon: a parent
// the daemon knows (an indexed thread, a run's child session, or a transcript only the store
// holds) nests the run under it; --origin makes an outside caller's run its own root row; a
// parent that matches nothing, with no --origin, is rejected and creates no run. An origin outside
// the owner's allowedRunOrigins is refused the same way.
import assert from "node:assert";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRun,
  AgentRunHarness,
  approveDelegatedBaseline,
  type AgentRunLaunchRequest,
  type AgentRunLaunchResult,
} from "@owner-operator/core";
import type { AgentRunLauncher } from "../agent-runs/executor";
import { connectGateway } from "../gateway/client";
import { fakeScanRow, tempOoHome, waitFor } from "../gateway/test/helpers";
import { CALLER_SESSION_ENV } from "../shared/caller-session";
import { repoRoot } from "../shared/repo-root";
import { startDaemon } from "./runtime";

const { dir: ooHome, cleanup } = tempOoHome("oo-delegation-parent-e2e");
approveDelegatedBaseline(AgentRunHarness.Codex, { model: "test-codex", effort: "high" }, ooHome);
let releaseTurn = (): void => undefined;
const heldTurn = new Promise<void>((resolve) => { releaseTurn = resolve; });

const launcher: AgentRunLauncher = (request: AgentRunLaunchRequest): Promise<AgentRunLaunchResult> =>
  new Promise((_resolve, reject) => {
    request.onActivity({ activity: "child started", childSessionId: `child-of-${request.run.id}`, acpxRecordId: `acpx-${request.run.id}` });
    const abort = (): void => reject(request.signal.reason ?? new Error("aborted"));
    if (request.signal.aborted) return abort();
    request.signal.addEventListener("abort", abort, { once: true });
  });
launcher.reapOrphans = async () => undefined;

const daemon = await startDaemon({
  port: 0,
  watch: false,
  enableEnrichment: false,
  monitor: {
    scan: async () => [fakeScanRow({ id: "operator-thread", source: "pi", app: "Owner Operator", lastMessageAt: new Date().toISOString() })],
    intervalMs: 60_000,
  },
  scheduler: { tickMs: 60_000 },
  agentRuns: { launcher, tickMs: 20, maxConcurrent: 5, logger: () => undefined },
  transcriptExists: async (id) => id === "scheduled-operator",
  openWidgetSession: async () => {
    await heldTurn;
    throw new Error("test complete");
  },
});

const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => ![...CALLER_SESSION_ENV, "OO_CURRENT_SESSION_ID"].includes(name)));
const oo = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
  execFile(join(repoRoot, "oo"), ["runs", "delegate", "--json", "--harness", AgentRunHarness.Codex, "--cwd", ooHome, ...args], {
    env: { ...env, OO_AGENT: "1" },
    encoding: "utf8",
  }, (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr }));
});
const delegate = async (args: string[]): Promise<AgentRun> => {
  const result = await oo(args);
  assert.equal(result.code, 0, `delegate ${args.join(" ")} succeeds: ${result.stderr}`);
  return JSON.parse(result.stdout) as AgentRun;
};

const gateway = (await connectGateway())!;
try {
  await waitFor(() => daemon.state.knowsSession("operator-thread"), 1_000, "indexed Operator thread");

  const nested = await delegate(["--from-session", "operator-thread", "nest under the Operator"]);
  assert.equal(nested.parentThreadId, "operator-thread", "a known parent records the run as its child");
  assert.equal(nested.origin, null, "a local delegation carries no origin");

  const chatId = randomUUID();
  const { authToken } = JSON.parse(readFileSync(join(ooHome, "daemon.json"), "utf8"));
  const sent = await fetch(`http://127.0.0.1:${daemon.port}/chats/${chatId}/turns`, {
    method: "POST",
    headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Delegate this from my new widget chat" }),
  });
  assert.equal(sent.status, 202, "the first widget turn starts");
  assert.equal(daemon.state.knowsSession(chatId), false, "the widget chat has not been indexed");

  const direct = await delegate(["--from-session", chatId, "direct widget work"]);
  assert.equal(direct.parentThreadId, chatId);
  assert.equal(direct.origin, "oo-widget-chat");
  const directRow = (await gateway.sessionState()).find(({ topic }) => topic === direct.task);
  assert.ok(directRow, "direct widget work is visible before its transcript is indexed");
  assert.deepEqual([directRow.origin, directRow.parentThreadId, directRow.depth, directRow.awaitingTranscript],
    ["oo-widget-chat", null, 0, true]);

  const directSession = `child-of-${direct.id}`;
  await waitFor(() => daemon.state.knowsSession(directSession), 3_000, "widget child's session id");
  const followup = await delegate(["--from-session", directSession, "work delegated by the widget child"]);
  assert.equal(followup.parentThreadId, directSession);
  assert.equal(followup.origin, null);
  const followupSession = `child-of-${followup.id}`;
  await waitFor(() => daemon.state.knowsSession(followupSession), 3_000, "widget grandchild's session id");
  for (const id of [directSession, followupSession, `child-of-${nested.id}`]) {
    daemon.state.recordObservation(fakeScanRow({ id, lastMessageAt: new Date().toISOString() }));
  }
  const projected = await gateway.sessionState();
  assert.deepEqual(projected.filter(({ id }) => id === directSession || id === followupSession)
    .map(({ id, parentThreadId, depth, origin }) => [id, parentThreadId, depth, origin]), [
    [directSession, null, 0, "oo-widget-chat"],
    [followupSession, directSession, 1, null],
  ]);
  const terminalRow = projected.find(({ id }) => id === `child-of-${nested.id}`);
  assert.ok(terminalRow);
  assert.deepEqual([terminalRow.parentThreadId, terminalRow.depth, terminalRow.origin], ["operator-thread", 1, null]);

  const scheduled = await delegate(["--from-session", "scheduled-operator", "nest under an unindexed session"]);
  assert.equal(scheduled.parentThreadId, "scheduled-operator",
    "a parent found only in the transcript store, such as a scheduled Operator turn, is local");

  const childSession = `child-of-${nested.id}`;
  await waitFor(() => daemon.state.knowsSession(childSession), 3_000, "first child's session id");
  const grandchild = await delegate(["--from-session", childSession, "nest under a delegated child"]);
  assert.equal(grandchild.parentThreadId, childSession, "a delegated child's session is a local parent");
  assert.equal(grandchild.depth, 2, "a grandchild sits one level deeper");

  const before = (await gateway.listAgentRuns()).length;
  const rejected = await oo(["--from-session", "ghost-session", "no origin, unknown parent"]);
  assert.equal(rejected.code, 1, "an unknown parent without --origin fails");
  assert.match(rejected.stderr, /parent session ghost-session matches no session on this Mac/, "the error names the unknown parent");
  assert.match(rejected.stderr, /outside caller \(such as grok-bot\) passes --origin <name>/, "the error offers --origin to outside callers");
  assert.match(rejected.stderr, /local agent passes --from-session <id> with its real session id/, "the error offers --from-session to local agents");
  assert.equal((await gateway.listAgentRuns()).length, before, "a rejected delegation creates no run");

  const outside = await delegate(["--from-session", chatId, "--origin", "grok-bot", "explicit widget origin"]);
  assert.equal(outside.parentThreadId, chatId);
  assert.equal(outside.origin, "grok-bot", "--origin is recorded on the run");
  const row = (await gateway.sessionState()).find(({ origin }) => origin === "grok-bot");
  assert.ok(row, "the outside caller's run has its own session row");
  assert.equal(row.parentThreadId, null, "an origin run is a top-level row");

  const external = await delegate(["--from-session", "ghost-session", "--origin", "grok-bot", "outside caller task"]);
  assert.equal(external.origin, "grok-bot", "an allowed origin still admits an outside caller");

  const widget = await delegate(["--origin", "oo-widget-chat", "widget chat task"]);
  assert.equal(widget.origin, "oo-widget-chat", "oo-widget-chat is allowed by default");

  const unknown = await oo(["--from-session", "ghost-session", "--origin", "omalingua", "unlisted caller task"]);
  assert.equal(unknown.code, 1, "an origin outside the allowed set fails");
  assert.match(unknown.stderr, /origin omalingua is not allowed\. Allowed origins: grok-bot, oo-widget-chat\./,
    "the error names the refused origin and the default allowed ones");
  assert.match(unknown.stderr, /allowedRunOrigins in \$OO_HOME\/settings\.json/, "the error says where the owner sets them");

  writeFileSync(join(ooHome, "settings.json"), JSON.stringify({ allowedRunOrigins: ["omalingua"] }));
  const configured = await delegate(["--from-session", "ghost-session", "--origin", "omalingua", "configured caller task"]);
  assert.equal(configured.origin, "omalingua", "an origin the owner configured is accepted without a restart");
  const dropped = await oo(["--origin", "grok-bot", "default no longer listed"]);
  assert.match(dropped.stderr, /origin grok-bot is not allowed\. Allowed origins: omalingua\./,
    "the owner's list replaces the default");
  const refusedDefault = await oo(["--from-session", chatId, "default widget origin is refused"]);
  assert.match(refusedDefault.stderr, /origin oo-widget-chat is not allowed\. Allowed origins: omalingua\./);
  assert.equal((await gateway.listAgentRuns()).length, before + 4, "refused origins create no run");

  process.stdout.write("ok — delegation nests under a local parent, roots an origin run, rejects an unknown parent, and admits only allowed origins\n");
} finally {
  gateway.close();
  const closing = daemon.close();
  releaseTurn();
  await closing;
  cleanup();
}
