import assert from "node:assert/strict";
import { join } from "node:path";
import { AgentRunHarness, GatewayEventKind, type ScanRow, type SessionStateRow } from "@owner-operator/core";
import type { WidgetChatRow } from "../state/database";
import { State } from "../state/state";
import { startGateway, type RunningGateway } from "./server";
import { fakeScanRow, tempOoHome, waitFor } from "./test/helpers";

const { dir, cleanup } = tempOoHome("oo-chat-history");
const dbPath = join(dir, "state.db");
const clock = () => "2026-06-12T10:00:00.000Z";
let state = new State(dbPath, { now: clock, activeWindow: "1d" });

const start = async (): Promise<RunningGateway> => await startGateway({
  authToken: "token",
  state,
  monitor: { poll: async () => undefined },
  scheduler: {} as never, agentRuns: {} as never, worktrees: {} as never, chats: {} as never,
  query: {} as never, harness: {} as never, search: {} as never,
  health: () => ({ ok: true, port: 0, pid: process.pid, startedAt: "now", fingerprint: "chats", stale: false, repoRoot: "/test" }),
  ready: () => ({ ready: true, setupRequired: false, modules: { state: true, sessionMonitor: true, scheduler: true, gateway: true } }),
  port: 0,
});
/** A widget chat whose latest message is the reply at `lastMessageAt`, unless `overrides` says otherwise. */
const chat = (id: string, lastMessageAt: string, overrides: Partial<ScanRow> = {}) => fakeScanRow({
  id, surface: "widget", source: "pi", app: "Widget", topic: id, lastMessageAt,
  lastRole: "assistant", lastReplyAt: lastMessageAt, lastReplyText: `re: ${id}`, ...overrides,
});

state.recordObservation(chat("oldest", "2026-06-09T10:00:00.000Z"));
state.recordObservation(chat("middle", "2026-06-10T10:00:00.000Z"));
state.recordObservation(chat("newest", "2026-06-11T10:00:00.000Z"));
state.recordObservation(fakeScanRow({ id: "coding", lastMessageAt: "2026-06-11T12:00:00.000Z" }));
state.appendEnrichment("middle", { attention: "needs-you", topic: "Pick a date", statusSummary: "Waiting on the owner." },
  "2026-06-10T10:00:00.000Z");
state.markThreadsDone(["oldest"]);

let gateway = await start();
const headers = { authorization: "Bearer token", "content-type": "application/json" };
const url = (path: string) => `http://127.0.0.1:${gateway.port}${path}`;
const chats = async () => await (await fetch(url("/chats"), { headers })).json() as WidgetChatRow[];
const byId = async (id: string) => (await chats()).find((row) => row.id === id);
const seen = (id: string, body: unknown) =>
  fetch(url(`/chats/${encodeURIComponent(id)}/seen`), { method: "POST", headers, body: JSON.stringify(body) });
const published: string[] = [];
state.bus.subscribe((event) => { if ("threadId" in event) published.push(event.threadId); });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

try {
  assert.equal((await fetch(url("/chats"))).status, 401, "the Gateway refuses /chats without the client token");

  const listed = await chats();
  assert.deepEqual(listed.map((row) => row.id), ["newest", "middle", "oldest"],
    "every widget chat, newest message first, and no coding session");
  assert.deepEqual(listed.map(({ attention, done }) => ({ attention, done })), [
    { attention: "idle", done: false },
    { attention: "needs-you", done: false },
    { attention: "idle", done: true },
  ], "each chat carries its attention, and a Done chat stays listed");
  assert.equal(listed[1]?.title, "Pick a date");
  assert.deepEqual({ preview: listed[0]?.preview, lastReplyAt: listed[0]?.lastReplyAt },
    { preview: "re: newest", lastReplyAt: "2026-06-11T10:00:00.000Z" }, "an answered chat previews its reply before enrichment");
  assert.ok(listed.every((row) => row.unread), "a chat the owner never viewed is unread");

  const main = await (await fetch(url("/session-state"), { headers })).json() as SessionStateRow[];
  assert.deepEqual(main.map((row) => row.id), ["coding"], "the main view still leaves widget chats out");

  state.createAgentRun({
    harness: AgentRunHarness.ClaudeCode, task: "check the calendar", cwd: "/tmp", depth: 1, timeoutSeconds: 60,
    parentThreadId: "middle",
  });
  assert.equal(state.listSessionState().find((row) => row.id === "middle")?.state, "working",
    "the session list shows the chat working on its pending child");
  assert.equal((await byId("middle"))?.attention, "needs-you", "a pending delegated child keeps the chat's Needs you");
  assert.equal(state.appendEnrichment("middle",
    { attention: "needs-you", topic: "Pick a date", statusSummary: "Checking the calendar." }, "2026-06-10T10:00:00.000Z"), true,
    "the chat is assessed while its child works");
  state.recordObservation(chat("middle", "2026-06-10T10:00:00.000Z"));
  assert.equal((await byId("middle"))?.attention, "needs-you", "Needs you survives that assessment and the next rescan");

  const frames: string[] = [];
  const events = new AbortController();
  const stream = await fetch(url("/events"), { headers, signal: events.signal });
  void (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream.body!) frames.push(decoder.decode(chunk));
    } catch { /* aborted at teardown */ }
  })();
  await waitFor(() => frames.some((frame) => frame.includes(":ready")), 1_000, "SSE ready");

  for (const body of [{}, { through: 7 }, { through: "soon" }]) {
    assert.equal((await seen("newest", body)).status, 400, `rejects ${JSON.stringify(body)}`);
  }
  assert.equal((await seen("missing", { through: "2026-06-11T10:00:00.000Z" })).status, 404);
  assert.equal((await seen("coding", { through: "2026-06-11T12:00:00.000Z" })).status, 404, "only a widget chat has a seen mark");

  assert.equal((await seen("newest", { through: "2026-06-11T11:00:00.000+02:00" })).status, 200);
  assert.equal((await byId("newest"))?.unread, true, "an offset instant older than the reply does not clear it");

  published.length = 0;
  const response = await seen("newest", { through: "2026-06-11T10:00:00.000Z" });
  assert.deepEqual({ status: response.status, body: await response.json() }, { status: 200, body: { ok: true } });
  assert.equal((await byId("newest"))?.unread, false, "seen through the latest reply reads as read");
  await waitFor(
    () => frames.some((frame) => frame.includes(JSON.stringify({ kind: GatewayEventKind.StateChanged }))),
    1_000,
    "state.changed after a seen mark",
  );
  events.abort();
  await settle();
  assert.deepEqual(published, ["newest"], "an advancing seen mark publishes once");

  published.length = 0;
  assert.equal((await seen("newest", { through: "2026-06-11T10:00:00.000Z" })).status, 200, "a repeated seen mark succeeds");
  assert.equal((await seen("newest", { through: "2026-06-01T00:00:00.000Z" })).status, 200, "a stale seen mark succeeds");
  await settle();
  assert.deepEqual(published, [], "a seen mark that does not advance publishes nothing");
  assert.equal((await byId("newest"))?.unread, false, "an older seen mark never moves the watermark back");

  state.recordObservation(chat("newest", "2026-06-11T11:00:00.000Z", {
    lastRole: "user", lastReplyAt: "2026-06-11T10:00:00.000Z", lastReplyText: "re: newest",
  }));
  assert.equal((await byId("newest"))?.unread, false, "the owner's follow-up leaves the chat read");
  state.recordObservation(chat("newest", "2026-06-11T11:05:00.000Z", { lastReplyText: "the follow-up answer" }));
  assert.deepEqual(
    (({ unread, preview }) => ({ unread, preview }))((await byId("newest"))!),
    { unread: true, preview: "the follow-up answer" },
    "the next reply reads unread and becomes the preview",
  );

  state.recordObservation(chat("newest", "2026-06-11T11:10:00.000Z", {
    lastRole: "user", lastReplyAt: "2026-06-11T11:05:00.000Z", lastReplyText: "the follow-up answer", lastTurnState: "stopped",
  }));
  assert.deepEqual(
    (({ preview, lastTurnState }) => ({ preview, lastTurnState }))((await byId("newest"))!),
    { preview: "the follow-up answer", lastTurnState: "stopped" },
    "a stopped follow-up reports its outcome beside the previous reply",
  );
  state.recordObservation(chat("newest", "2026-06-11T11:12:00.000Z", { lastReplyText: "the part that stream", lastTurnState: "stopped" }));
  assert.equal((await byId("newest"))?.unread, false, "text that streamed before the owner stopped the answer is not unread");

  await seen("newest", { through: "2026-06-11T11:05:00.000Z" });
  state.recordObservation(chat("newest", "2026-06-11T11:20:00.000Z", {
    lastRole: "user", lastReplyAt: "2026-06-11T11:21:00.000Z", lastReplyText: "the follow-up answer", lastTurnState: "error",
  }));
  assert.equal((await byId("newest"))?.unread, true, "a follow-up that failed waits on the owner");
  await seen("newest", { through: "2026-06-11T11:21:00.000Z" });
  assert.equal((await byId("newest"))?.unread, false, "opening it clears it");
  state.recordObservation(chat("newest", "2026-06-11T11:30:00.000Z", { lastReplyText: "the retried answer" }));

  await seen("middle", { through: "2026-06-30T00:00:00.000Z" });
  assert.equal((await byId("middle"))?.attention, "needs-you", "seen leaves attention alone");
  state.recordObservation(chat("middle", "2026-06-10T11:00:00.000Z"));
  assert.equal((await byId("middle"))?.unread, true, "a seen mark ahead of the latest reply does not cover a later reply");

  state.recordObservation(chat("oldest", "2026-06-12T09:00:00.000Z"));
  const reopened = await chats();
  assert.deepEqual({ first: reopened[0]?.id, done: reopened[0]?.done, unread: reopened[0]?.unread },
    { first: "oldest", done: false, unread: true }, "a new message reopens a Done chat at the top");

  await seen("oldest", { through: "2026-06-12T09:00:00.000Z" });
  await gateway.close();
  state.close();
  state = new State(dbPath, { now: clock, activeWindow: "1d" });
  gateway = await start();
  assert.deepEqual((await chats()).map(({ id, unread }) => ({ id, unread })), [
    { id: "oldest", unread: false },
    { id: "newest", unread: true },
    { id: "middle", unread: true },
  ], "seen marks persist across a restart");

  console.log("ok - GET /chats lists widget chats with Done, order, attention, preview, and unread by reply; POST /chats/:id/seen advances only");
} finally {
  await gateway.close();
  state.close();
  cleanup();
}
