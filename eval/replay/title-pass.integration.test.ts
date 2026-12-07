// Integration: a title-probe pass counts only when the owner sees the title it produced. The
// daemon's assessment keeps a stopped thread's Need You answer when the title call fails, and
// State accepts that write; the probe once counted such a pass, so two failed title calls
// compared `undefined` with `undefined` and recorded a held title.
import assert from "node:assert/strict";
import { join } from "node:path";
import type { EnrichmentCandidate } from "@owner-operator/core";
import { State } from "../../src/state/state";
import { fakeScanRow, tempOoHome } from "../../src/gateway/test/helpers";
import { createCandidateAssessment, type CandidateAssessors } from "../../src/daemon/assess-candidate";
import { createTitlePass } from "./title-pass";

const { dir, cleanup } = tempOoHome("oo-title-pass");
try {
  const state = new State(join(dir, "state.db"), { now: () => "2026-06-09T10:10:00.000Z", activeWindow: "1d" });
  const candidate = (id: string): EnrichmentCandidate => {
    const found = state.listEnrichmentCandidates().find((item) => item.id === id);
    assert.ok(found, `${id} is an enrichment candidate`);
    return found;
  };
  const titles: Array<string | Error> = [];
  const assessors: CandidateAssessors = {
    async needsYou() { return { needsYou: false, awaiting: false }; },
    async account() {
      const next = titles.shift();
      if (next === undefined || next instanceof Error) throw next ?? new Error("no title scripted");
      return { topic: next, statusSummary: `${next}: in progress.` };
    },
  };
  const pass = createTitlePass(state, createCandidateAssessment(state, () => undefined, assessors));
  const early = (id: string) => {
    state.recordObservation(fakeScanRow({ id, lastMessageAt: "2026-06-09T10:05:00.000Z" }));
    return pass(candidate(id), "early");
  };
  const late = (id: string) => {
    state.recordObservation(fakeScanRow({ id, lastMessageAt: "2026-06-09T10:06:00.000Z" }));
    return pass(candidate(id), "late");
  };

  // Both title calls succeed: each pass returns the title the owner now sees.
  titles.push("Wire the daemon", "Wire the daemon");
  assert.equal((await early("ok")).topic, "Wire the daemon");
  assert.equal((await late("ok")).topic, "Wire the daemon");

  // Both title calls fail: the lifecycle-only write lands, and the early pass fails the trial.
  titles.push(new Error("title model down"), new Error("title model down"));
  await assert.rejects(early("both-fail"), /early title call failed/);
  await assert.rejects(late("both-fail"), /late title call failed/);
  assert.equal(state.listSessionState().find((row) => row.id === "both-fail")?.state, "idle", "the lifecycle answer still applied");

  // Only the late title call fails: the early title stays on screen, but the pass measured nothing.
  titles.push("Ship the probe", new Error("title model down"));
  assert.equal((await early("late-fail")).topic, "Ship the probe");
  await assert.rejects(late("late-fail"), /late title call failed/);

  // An owner rename outranks the generated title, so the assessed title is not the one shown.
  titles.push("Generated title");
  state.recordObservation(fakeScanRow({ id: "renamed", lastMessageAt: "2026-06-09T10:05:00.000Z" }));
  assert.ok(state.renameThread("renamed", "Owner's title"));
  await assert.rejects(pass(candidate("renamed"), "early"), /is not the one shown \("Owner's title"\)/);

  process.stdout.write("ok — title probe passes count only titles the owner sees\n");
} finally {
  cleanup();
}
