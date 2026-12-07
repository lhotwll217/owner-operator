import assert from "node:assert";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import type { ScanRow } from "@owner-operator/core";
import { fakeScanRow, tempOoHome, waitFor } from "../gateway/test/helpers";
import { State } from "../state/state";
import { SessionMonitor } from "./monitor";

// Codex App creates a rollout and holds it open. When the store watch reports the file's creation,
// the rollout is still too short for the scan to name a session, and on macOS the store watch
// (FSEvents) reports no later write through the held descriptor. Here the scan names a session
// only once its transcript has two lines, so a session is found only if those later writes reach
// the monitor. A store whose root appears after the daemon starts must be found and watched too, and
// so must an old rollout a resumed session appends to. The scan, like the real one, reads a full
// pass only within the active window.
const { dir, cleanup } = tempOoHome("oo-discovery");
const state = new State(join(dir, "state.db"));
const root = join(dir, "codex");
const lateRoot = join(dir, "antigravity");
mkdirSync(root);
const descriptors: number[] = [];
const scans: string[][] = [];

function rowsFor(paths: readonly string[]): ScanRow[] {
  return paths
    .filter((path) => readFileSync(path, "utf8").split("\n").filter(Boolean).length >= 2)
    .map((path) => fakeScanRow({ id: basename(path), source: "codex", transcriptPath: path, lastMessageAt: new Date().toISOString() }));
}

function transcriptsUnder(path: string): string[] {
  try { return readdirSync(path).map((file) => join(path, file)); } catch { return []; }
}

const inWindow = (path: string) => statSync(path).mtimeMs >= Date.now() - 3_600_000;

function heldTranscript(path: string): number {
  const fd = openSync(path, "a");
  descriptors.push(fd);
  writeSync(fd, "{\"type\":\"session_meta\"}\n");
  return fd;
}

const visible = (id: string) => state.listCurrentSessionState().some((row) => row.id === id);

const monitor = new SessionMonitor(state, {
  since: "1h",
  debounceMs: 10,
  intervalMs: 100,
  scan: async (_since, _limit, files = []) => {
    scans.push([...files]);
    return rowsFor(files.length ? files : [...transcriptsUnder(root), ...transcriptsUnder(lateRoot)].filter(inWindow));
  },
});

try {
  const resumed = join(root, "resumed.jsonl");
  writeFileSync(resumed, "{\"type\":\"session_meta\"}\n{\"type\":\"user_message\"}\n");
  const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000);
  utimesSync(resumed, twoDaysAgo, twoDaysAgo);
  const preexisting = heldTranscript(join(root, "preexisting.jsonl"));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  monitor.watch([root, lateRoot]);
  await monitor.poll();
  monitor.start();

  const created = join(root, "rollout-created.jsonl");
  const fd = heldTranscript(created);
  await waitFor(() => scans.some((files) => files.includes(created)), 2_000, "the store watch to report the new rollout");
  assert.equal(visible("rollout-created.jsonl"), false, "a one-line rollout names no session yet");
  writeSync(fd, "{\"type\":\"user_message\"}\n");
  await waitFor(() => visible("rollout-created.jsonl"), 2_000, "a write through the held descriptor to surface the session");

  writeSync(preexisting, "{}\n");
  await waitFor(() => visible("preexisting.jsonl"), 2_000, "a write to a rollout created before the store was watched to surface it");

  assert.equal(visible("resumed.jsonl"), false, "a rollout last written before the active window names no current session");
  const resumedFd = openSync(resumed, "a");
  descriptors.push(resumedFd);
  writeSync(resumedFd, "{\"type\":\"user_message\"}\n");
  await waitFor(() => visible("resumed.jsonl"), 2_000, "an append through a held descriptor to an old rollout to surface its session");

  mkdirSync(lateRoot);
  heldTranscript(join(lateRoot, "early.jsonl"));
  writeSync(descriptors.at(-1)!, "{}\n");
  await waitFor(() => visible("early.jsonl"), 2_000, "a session in a store created after start to be found");
  const later = join(lateRoot, "later.jsonl");
  heldTranscript(later);
  await waitFor(() => scans.some((files) => files.includes(later)), 2_000, "the late store's new transcript to be reported by its watch");
  process.stdout.write("ok — new transcripts and late stores are found while their sessions run\n");
} finally {
  monitor.stop();
  for (const fd of descriptors) closeSync(fd);
  state.close();
  cleanup();
}
