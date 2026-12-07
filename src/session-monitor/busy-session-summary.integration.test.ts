import assert from "node:assert/strict";
import { join } from "node:path";
import type { EnrichmentCandidate } from "@owner-operator/core";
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

  console.log("ok - a continuously active session's status line keeps updating");
} finally {
  monitor.stop();
  state.close();
  cleanup();
}
