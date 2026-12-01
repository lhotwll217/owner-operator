import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fakeScanRow, tempOoHome } from "../gateway/test/helpers";
import { State } from "../state/state";
import { SessionMonitor } from "./monitor";

const { dir, cleanup } = tempOoHome("oo-widget-reply-backfill");
const dbPath = join(dir, "state.db");
const transcriptPath = join(dir, "pi", "old-chat.jsonl");
const chat = fakeScanRow({
  id: "old-chat", source: "pi", app: "Widget", surface: "widget", transcriptPath,
  createdAt: "2026-06-01T09:00:00.000Z", lastMessageAt: "2026-06-01T10:00:00.000Z",
});

const seed = new State(dbPath);
seed.recordObservation(chat);
seed.markThreadsDone([chat.id]);
seed.close();
const legacy = new DatabaseSync(dbPath);
for (const column of ["last_reply_at", "last_reply_text", "last_turn_state", "seen_through_reply_at"]) {
  legacy.exec(`ALTER TABLE threads DROP COLUMN ${column}`);
}
legacy.close();

const state = new State(dbPath, { now: () => "2026-06-09T10:00:00.000Z", activeWindow: "1d" });
const scans: Array<readonly string[]> = [];
const monitor = new SessionMonitor(state, {
  scan: async (_since, _limit, files = []) => {
    scans.push(files);
    return files.includes(transcriptPath)
      ? [{ ...chat, lastReplyAt: chat.lastMessageAt, lastReplyText: "Four o'clock.", lastTurnState: "completed" as const }]
      : [];
  },
  canEnrich: () => false,
});

try {
  await monitor.poll();
  const [row] = state.listWidgetChats();
  assert.deepEqual(
    { done: row?.done, preview: row?.preview, lastReplyAt: row?.lastReplyAt, lastTurnState: row?.lastTurnState },
    { done: true, preview: "Four o'clock.", lastReplyAt: "2026-06-01T10:00:00.000Z", lastTurnState: "completed" },
    "a full poll after the upgrade reads an old Done chat's reply and keeps it Done",
  );

  scans.length = 0;
  await monitor.poll();
  assert.ok(scans.every((files) => !files.includes(transcriptPath)), "a chat whose reply is stored is not reread");
  console.log("ok - a full poll backfills the reply of a widget chat indexed before the reply columns, Done included");
} finally {
  state.close();
  cleanup();
}
