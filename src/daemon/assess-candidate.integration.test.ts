// Integration: the shared candidate assessment produces what the store needs to accept a
// stopped thread's write. The title probe once wrote only a title and summary for stopped
// threads; the store rejects that (no lifecycle answer), so the probe measured titles nobody saw.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { EnrichmentCandidate } from "@owner-operator/core";
import { State } from "../state/state";
import { fakeScanRow, tempOoHome } from "../gateway/test/helpers";
import { createCandidateAssessment, type CandidateAssessors } from "./assess-candidate";

const { dir, cleanup } = tempOoHome("oo-assess-candidate");
try {
  const state = new State(join(dir, "state.db"), { now: () => "2026-06-09T10:10:00.000Z", activeWindow: "1d" });
  state.recordObservation(fakeScanRow({ id: "stopped" }));
  state.recordObservation(fakeScanRow({ id: "running", working: true }));
  const candidate = (id: string): EnrichmentCandidate => {
    const found = state.listEnrichmentCandidates().find((item) => item.id === id);
    assert.ok(found, `${id} is an enrichment candidate`);
    return found;
  };

  const asked: string[] = [];
  const assessors: CandidateAssessors = {
    async needsYou(item) { asked.push(item.id); return { needsYou: false, awaiting: false }; },
    async account() { return { topic: "Wire the daemon", statusSummary: "Daemon wiring is in review." }; },
  };
  const assess = createCandidateAssessment(state, () => undefined, assessors);

  // The weed: a stopped thread's title-only write is refused by the store.
  const stopped = candidate("stopped");
  assert.equal(
    state.appendEnrichment("stopped", await assessors.account(stopped, state), stopped.lastMessageAt!, stopped.children),
    false,
    "a stopped thread's title-only write is rejected",
  );

  // The shared assessment answers Need You for a stopped thread, so its write lands.
  const stoppedDetails = await assess(stopped);
  assert.equal(stoppedDetails.attention, "idle");
  assert.equal(state.appendEnrichment("stopped", stoppedDetails, stopped.lastMessageAt!, stopped.children), true);
  assert.equal(state.listSessionState().find((row) => row.id === "stopped")?.topic, "Wire the daemon");

  // A working thread is not asked Need You, and its title-only write is accepted.
  const running = candidate("running");
  const runningDetails = await assess(running);
  assert.equal(runningDetails.attention, undefined);
  assert.deepEqual(asked, ["stopped"]);
  assert.equal(state.appendEnrichment("running", runningDetails, running.lastMessageAt!, running.children), true);

  // A failed title call on a stopped thread still returns the lifecycle answer.
  const logged: string[] = [];
  const degraded = createCandidateAssessment(state, (record) => { logged.push(String(record.error)); }, {
    ...assessors,
    async account() { throw new Error("title model down"); },
  });
  state.recordObservation(fakeScanRow({ id: "stopped", lastMessageAt: "2026-06-09T10:06:00.000Z" }));
  const again = await degraded(candidate("stopped"));
  assert.equal(again.attention, "idle");
  assert.equal(again.topic, undefined);
  assert.match(logged.join("\n"), /title model down/);
  process.stdout.write("ok — candidate assessment answers Need You for stopped threads\n");
} finally {
  cleanup();
}
