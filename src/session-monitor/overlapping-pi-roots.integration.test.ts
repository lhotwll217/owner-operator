// An external Pi root that also covers the product store must not claim product transcripts:
// the external observation would drop a widget chat's surface into the main widget.
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_SESSION_SOURCES, markOnboarded, parseSurfaceFilter } from "@owner-operator/core";
import { tempOoHome } from "../gateway/test/helpers";

const realHome = process.env.HOME;
const home = mkdtempSync(join(tmpdir(), "oo-overlap-home-"));
process.env.HOME = home;
const { dir, cleanup } = tempOoHome("oo-overlap");
markOnboarded(dir, { via: "test" });

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const writeWidgetChat = (file: string, id: string): void => writeFileSync(file, [
  { type: "session", version: 3, id, timestamp: at(10), cwd: dir },
  { type: "custom", customType: "oo-provenance", timestamp: at(9), data: {
    surface: "widget", origin: "owner", callerCwd: dir, callerRepo: "workspace", ppid: 1,
  } },
  { type: "message", timestamp: at(8), message: { role: "user", content: `question in ${id}` } },
  { type: "message", timestamp: at(7), message: {
    role: "assistant", content: [{ type: "text", text: "Which branch should I use?" }], stopReason: "stop",
  } },
].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

const sessions = join(dir, "sessions");
const elsewhere = join(home, "pi-sessions");
mkdirSync(sessions, { recursive: true });
mkdirSync(elsewhere, { recursive: true });
writeWidgetChat(join(sessions, "widget-chat.jsonl"), "widget-chat");
writeWidgetChat(join(elsewhere, "moved-chat.jsonl"), "moved-chat");
writeFileSync(join(dir, "session_sources.json"), JSON.stringify({
  disable: KNOWN_SESSION_SOURCES,
  add: [
    { source: "pi", root: `${sessions}/` },
    { source: "pi", root: dir },
    { source: "pi", root: elsewhere },
  ],
}));

try {
  const { State } = await import("../state/state");
  const { SessionMonitor } = await import("./monitor");
  const state = new State(join(dir, "state.db"));
  const monitor = new SessionMonitor(state, { since: "7d", limit: 50 });
  await monitor.poll();
  monitor.stop();
  const view = (query: string) => state.listCurrentSessionState(parseSurfaceFilter(new URLSearchParams(query)))
    .map(({ id, app, surface }) => ({ id, app, surface }));
  assert.deepEqual(
    view("surface=widget"),
    [{ id: "widget-chat", app: "Owner Operator", surface: "widget" }],
    "the product store claims its own transcript under overlapping external Pi roots",
  );
  assert.deepEqual(
    view(""),
    [{ id: "moved-chat", app: "Pi", surface: null }],
    "the main view leaves the widget chat out; a transcript outside the product store stays external",
  );
  state.close();
  process.stdout.write("ok — overlapping Pi roots: the product store owns its transcripts\n");
} finally {
  cleanup();
  rmSync(home, { recursive: true, force: true });
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
}
