import assert from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { markOnboarded, saveSessionRoots } from "@owner-operator/core";
import { tempOoHome, waitFor } from "../gateway/test/helpers";
import { State } from "../state/state";
import { SessionMonitor } from "./monitor";

// OpenCode holds its database open in WAL mode, so a turn lands in the held-open `-wal` file while the
// database file itself stays unchanged until a checkpoint. On macOS the directory watch reports no
// write through that held descriptor, so the WAL's own watch must carry it to a database rescan.
const { dir, cleanup } = tempOoHome("oo-opencode-wal");
const state = new State(join(dir, "state.db"));
const data = join(dir, "opencode");
const database = join(data, "opencode.db");
mkdirSync(data);
saveSessionRoots(dir, [{ source: "opencode", root: join(data, "storage") }]);
markOnboarded(dir, { via: "test" });
const opencode = new DatabaseSync(database);
opencode.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE session (id TEXT);");
const scans: string[][] = [];

const monitor = new SessionMonitor(state, {
  since: "1h",
  debounceMs: 10,
  intervalMs: 100,
  scan: async (_since, _limit, files = []) => {
    scans.push([...files]);
    return [];
  },
});

try {
  monitor.watch();
  await monitor.poll();
  monitor.start();
  await waitFor(() => scans.some((files) => files.includes(database)), 2_000, "the database to be read once its watch is live");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = scans.length;
  opencode.exec("INSERT INTO session VALUES ('ses_wal')");
  await waitFor(() => scans.slice(before).some((files) => files.includes(database)), 2_000,
    "a commit into the held-open WAL to rescan the database");
  assert.ok(scans.slice(before).every((files) => !files.some((file) => file.endsWith("-wal"))), "the scan reads the database, never the WAL file");
  process.stdout.write("ok — a commit into OpenCode's held-open WAL rescans its database\n");
} finally {
  monitor.stop();
  opencode.close();
  state.close();
  cleanup();
}
