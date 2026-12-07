// Integration: the mark-done scenario starts every trial from the same stored pair — the
// delegated child working and the unrelated sentinel waiting on the owner — seeded through the
// real State API. The grader accepts any sentinel state that holds still, so this is where a
// fixture drift (both threads `working` before #272, both `idle` after its first cut) is caught.
import assert from "node:assert/strict";
import { join } from "node:path";
import { State } from "../../src/state/state";
import { tempOoHome } from "../../src/gateway/test/helpers";
import {
  MARK_DONE_STARTING_STATES,
  materializeMarkDoneScenario,
  readLatestThreadStates,
  seedMarkDoneScenario,
} from "./scenario-operations";

const { dir, cleanup } = tempOoHome("oo-mark-done-seed");
try {
  const dbPath = join(dir, "state.db");
  const state = new State(dbPath, { now: () => new Date().toISOString(), activeWindow: "1d" });
  const fixture = materializeMarkDoneScenario({
    root: join(dir, "scenario"),
    taskCwd: join(dir, "task"),
    parentThreadId: "parent-seed",
    childSessionId: "child-seed",
    sentinelSessionId: "sentinel-seed",
    result: "Checklist updated; validation passed.",
    shouldMarkDone: true,
  });
  const read = (ids: readonly string[]) => readLatestThreadStates(dbPath, ids);
  seedMarkDoneScenario(state, fixture, read);
  assert.deepEqual(read(["child-seed", "sentinel-seed"]), {
    "child-seed": MARK_DONE_STARTING_STATES.child,
    "sentinel-seed": MARK_DONE_STARTING_STATES.sentinel,
  });

  // The seed refuses a fixture whose rows no longer produce the intended pair.
  const drifted = { ...fixture, rows: fixture.rows.map((row) => ({ ...row, id: `${row.id}-drift`, working: false })) };
  const driftedState = new State(join(dir, "drift.db"), { now: () => new Date().toISOString(), activeWindow: "1d" });
  assert.throws(
    () => seedMarkDoneScenario(driftedState, {
      ...drifted,
      expected: { ...fixture.expected, childSessionId: "child-seed-drift", sentinelSessionId: "sentinel-seed-drift" },
    }, (ids) => readLatestThreadStates(join(dir, "drift.db"), ids)),
    /expected starting states/,
  );
  process.stdout.write("ok — mark-done scenario seeds a working child and a needs-you sentinel\n");
} finally {
  cleanup();
}
