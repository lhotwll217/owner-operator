import assert from "node:assert/strict";
import { join } from "node:path";
import { AgentRunHarness, type EnrichmentCandidate } from "@owner-operator/core";
import { fakeScanRow, tempOoHome, waitFor } from "../gateway/test/helpers";
import { State } from "../state/state";
import { SessionMonitor } from "./monitor";

// A session that never pauses writes a new message during every summary call, so each
// summary describes a message that is already one behind when it lands (#286).
const { dir, cleanup } = tempOoHome("oo-busy-session");
const state = new State(join(dir, "state.db"));
const start = Date.now() - 60_000;
const at = (message: number) => new Date(start + message * 1_000).toISOString();
let message = 0;
let row = fakeScanRow({ id: "busy", working: true, lastMessageAt: at(0), secondsSinceLastMessage: 1, secondsSinceActivity: 1 });
const sampled: string[] = [];
const monitor = new SessionMonitor(state, {
  scan: async () => [row],
  enrich: async (candidate: EnrichmentCandidate) => {
    sampled.push(candidate.lastMessageAt!);
    row = { ...row, lastMessageAt: at(++message) };
    state.recordObservation(row);
    return { topic: "Busy work", statusSummary: `Through ${candidate.lastMessageAt}`, attention: "idle" };
  },
});
const busy = () => state.listSessionState().find(({ id }) => id === "busy")!;

try {
  await monitor.poll();
  await waitFor(() => busy().statusSummary === `Through ${at(0)}`, 1_000, "the first summary of a busy session");
  assert.equal(busy().statusSummaryPending, true, "a summary one message behind is marked pending");

  await monitor.poll();
  await waitFor(() => busy().statusSummary === `Through ${at(1)}`, 1_000, "the next summary replaces it");
  assert.equal(busy().state, "working");
  assert.deepEqual(sampled, [at(0), at(1)], "each pass summarizes newer evidence");

  assert.equal(state.appendEnrichment("busy", { topic: "Busy work", statusSummary: "Older", attention: "idle" }, at(0)), false, "a summary older than the one shown never replaces it");
  assert.equal(busy().statusSummary, `Through ${at(1)}`);

  // A parent is active while its delegated child runs, and the child's messages are its evidence.
  const parent = fakeScanRow({ id: "parent", lastMessageAt: at(0), secondsSinceLastMessage: 4000, secondsSinceActivity: 4000 });
  state.recordObservation(parent);
  const run = state.createAgentRun({ harness: AgentRunHarness.ClaudeCode, task: "Export", cwd: dir, parentThreadId: parent.id, depth: 1, timeoutSeconds: 60 });
  let child = fakeScanRow({ id: "child", working: true, lastMessageAt: at(10), secondsSinceLastMessage: 1, secondsSinceActivity: 1 });
  state.recordObservation(child);
  state.claimNextPendingAgentRun(1);
  state.recordAgentRunActivity(run.id, { childSessionId: child.id });
  const sample = () => state.listEnrichmentCandidates().find(({ id }) => id === parent.id);
  const parentLine = () => state.listSessionState().find(({ id }) => id === parent.id)!;
  const childWrites = (message: number) => { child = { ...child, lastMessageAt: at(message) }; state.recordObservation(child); };

  const first = sample()!;
  childWrites(11);
  assert.equal(state.appendEnrichment(parent.id, { topic: "Export", statusSummary: "Child at message 10", attention: "idle" }, first.lastMessageAt!, first.children), true, "a busy child does not freeze its parent's status line");
  assert.equal(parentLine().statusSummary, "Child at message 10");
  assert.equal(parentLine().statusSummaryPending, true);
  assert.equal(state.appendEnrichment(parent.id, { topic: "Export", statusSummary: "Again", attention: "idle" }, first.lastMessageAt!, first.children), false, "the same evidence twice is no progress");
  const second = sample()!;
  childWrites(12);
  assert.equal(state.appendEnrichment(parent.id, { topic: "Export", statusSummary: "Child at message 11", attention: "idle" }, second.lastMessageAt!, second.children), true);
  assert.equal(parentLine().statusSummary, "Child at message 11", "the parent's line follows its child");

  console.log("ok - a continuously active session's status line keeps updating, its own or its delegated child's");
} finally {
  monitor.stop();
  state.close();
  cleanup();
}
