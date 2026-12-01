import assert from "node:assert/strict";
import { join } from "node:path";
import { State } from "../state/state";
import { startGateway, type GatewayAsk } from "./server";
import { tempOoHome, waitFor } from "./test/helpers";

const { dir, cleanup } = tempOoHome("oo-ask-gateway");
const state = new State(join(dir, "state.db"), { now: () => "2026-12-01T10:00:00.000Z", activeWindow: "1d" });
const asked: string[] = [];
let hungUp = 0;
const ask: GatewayAsk = {
  run: async (prompt, signal) => {
    asked.push(prompt);
    if (prompt === "fail") throw new Error("model turn stopped with an error");
    if (prompt === "hang") {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      hungUp += 1;
      // A stopped Pi turn resolves with its partial text rather than throwing.
      return { text: "partial narration", sessionId: "stopped-session" };
    }
    return { text: `answer to ${prompt}`, sessionId: "ask-session" };
  },
};
const gateway = await startGateway({
  authToken: "token",
  state,
  monitor: { poll: async () => undefined },
  scheduler: {} as never, agentRuns: {} as never, worktrees: {} as never,
  query: {} as never, harness: {} as never, search: {} as never, ask,
  health: () => ({ ok: true, port: 0, pid: process.pid, startedAt: "now", fingerprint: "ask", stale: false, repoRoot: "/test" }),
  ready: () => ({ ready: true, setupRequired: false, modules: { state: true, sessionMonitor: true, scheduler: true, gateway: true } }),
  port: 0,
});
let closed = false;
const post = (body: unknown, signal?: AbortSignal) => fetch(`http://127.0.0.1:${gateway.port}/ask`, {
  method: "POST",
  headers: { authorization: "Bearer token", "content-type": "application/json" },
  body: JSON.stringify(body),
  signal,
});

try {
  for (const body of [{}, { prompt: 7 }, { prompt: "   " }]) {
    assert.equal((await post(body)).status, 400, `rejects ${JSON.stringify(body)}`);
  }
  assert.equal(asked.length, 0, "a rejected ask never reaches the Operator");

  const answered = await post({ prompt: "  what needs me?\n" });
  assert.equal(answered.status, 200);
  assert.deepEqual(await answered.json(), { text: "answer to what needs me?", sessionId: "ask-session" }, "only the final text and its session come back");

  const failed = await post({ prompt: "fail" });
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: "model turn stopped with an error" }, "a failed turn reports its error");

  const caller = new AbortController();
  const pending = post({ prompt: "hang" }, caller.signal).catch(() => undefined);
  await waitFor(() => asked.includes("hang"), 1_000, "the hanging ask started");
  caller.abort();
  await pending;
  await waitFor(() => hungUp === 1, 1_000, "hanging up aborts the Operator turn");

  const open = post({ prompt: "hang" }).catch(() => undefined);
  await waitFor(() => asked.filter((p) => p === "hang").length === 2, 1_000, "a second hanging ask started");
  closed = true;
  const closedInTime = await Promise.race([
    gateway.close().then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000).unref()),
  ]);
  assert.ok(closedInTime, "closing does not wait out the turn");
  assert.equal(hungUp, 2, "closing the gateway aborts an open ask");
  await open;

  process.stdout.write("ok — gateway ask: validates the prompt, returns only the answer, reports failure, aborts on hang-up and on close\n");
} finally {
  if (!closed) await gateway.close();
  state.close();
  cleanup();
}
