import assert from "node:assert";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markOnboarded, saveSessionRoots } from "@owner-operator/core";
import { fakeScanRow, tempOoHome, waitFor } from "../gateway/test/helpers";
import { State } from "../state/state";
import { SessionMonitor } from "./monitor";

// OpenCode keeps its sessions in a database beside its storage root. When that data directory first
// appears after start, the database already holds a running session before the directory's watch
// goes live, so no write is ever reported for it. Its session must still be found without a write.
const { dir, cleanup } = tempOoHome("oo-late-opencode");
const state = new State(join(dir, "state.db"));
const data = join(dir, "opencode");
const database = join(data, "opencode.db");
saveSessionRoots(dir, [{ source: "opencode", root: join(data, "storage") }]);
markOnboarded(dir, { via: "test" });
const scans: string[][] = [];

const monitor = new SessionMonitor(state, {
  since: "1h",
  debounceMs: 10,
  intervalMs: 100,
  scan: async (_since, _limit, files = []) => {
    scans.push([...files]);
    return files.includes(database)
      ? [fakeScanRow({ id: "ses_late", source: "opencode", transcriptPath: `${database}#ses_late`, lastMessageAt: new Date().toISOString() })]
      : [];
  },
});

try {
  monitor.watch();
  await monitor.poll();
  monitor.start();
  mkdirSync(data);
  writeFileSync(database, "sessions");
  await waitFor(() => state.listCurrentSessionState().some((row) => row.id === "ses_late"), 2_000,
    "a session in an OpenCode database created after start to be found without another write");
  assert.ok(scans.some((files) => files.includes(database)), "the database itself was read");
  process.stdout.write("ok — an OpenCode database created after start is read once its watch is live\n");
} finally {
  monitor.stop();
  state.close();
  cleanup();
}
