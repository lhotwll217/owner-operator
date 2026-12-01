import assert from "node:assert/strict";
import { connect } from "node:net";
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
      // An ask may resolve after its abort; the Gateway must still close promptly.
      return { text: "partial narration", sessionId: "stopped-session" };
    }
    return { text: `answer to ${prompt}`, sessionId: "ask-session" };
  },
};
const startAskGateway = () => startGateway({
  authToken: "token",
  state,
  monitor: { poll: async () => undefined },
  scheduler: {} as never, agentRuns: {} as never, worktrees: {} as never,
  query: {} as never, harness: {} as never, search: {} as never, ask,
  health: () => ({ ok: true, port: 0, pid: process.pid, startedAt: "now", fingerprint: "ask", stale: false, repoRoot: "/test" }),
  ready: () => ({ ready: true, setupRequired: false, modules: { state: true, sessionMonitor: true, scheduler: true, gateway: true } }),
  port: 0,
});
const gateway = await startAskGateway();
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

  const open = post({ prompt: "hang" });
  await waitFor(() => asked.filter((p) => p === "hang").length === 2, 1_000, "a second hanging ask started");
  closed = true;
  const closedInTime = await Promise.race([
    gateway.close().then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000).unref()),
  ]);
  assert.ok(closedInTime, "closing does not wait out the turn");
  assert.equal(hungUp, 2, "closing the gateway aborts an open ask");
  const shutDown = await open;
  assert.equal(shutDown.status, 502, "an ask aborted by close is no answer, even when its runner resolves");
  assert.deepEqual(await shutDown.json(), { error: "Owner Operator is shutting down" }, "it says why");

  /** Sends one body byte, starts the close, then sends the rest; resolves with the raw reply. */
  const finishDuringClose = async (prompt: string): Promise<string> => {
    const late = await startAskGateway();
    const body = JSON.stringify({ prompt });
    const socket = connect(late.port, "127.0.0.1");
    let reply = "";
    socket.on("data", (chunk) => { reply += String(chunk); });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`POST /ask HTTP/1.1\r\nhost: 127.0.0.1\r\nauthorization: Bearer token\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body.slice(0, 1)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const lateClosing = late.close();
    const replied = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.write(body.slice(1));
    const closedInTime = await Promise.race([
      Promise.all([lateClosing, replied]).then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000).unref()),
    ]);
    assert.ok(closedInTime, `a request finishing after close starts does not hold the close open (${JSON.stringify(prompt)})`);
    return reply;
  };
  assert.match(await finishDuringClose("arrived after close"), /^HTTP\/1\.1 503/, "an ask that lands during close is refused as shutting down");
  assert.ok(!asked.includes("arrived after close"), "an ask whose body finishes after close starts never reaches the Operator");
  assert.match(await finishDuringClose(""), /^HTTP\/1\.1 400/, "any reply sent during close closes its connection");

  process.stdout.write("ok — gateway ask: validates the prompt, returns only the answer, reports failure, aborts on hang-up and on close, refuses asks that land during close\n");
} finally {
  if (!closed) await gateway.close();
  state.close();
  cleanup();
}
