import assert from "node:assert/strict";
import { promptOnce, type OwnerOperatorSession } from "./agent";

type Session = OwnerOperatorSession["session"];

function fakeSession(reply: string, onPrompt: () => Promise<void> = async () => undefined) {
  const calls = { prompts: 0, aborts: 0, disposed: 0, shutdowns: 0 };
  const messages: unknown[] = [];
  const session = {
    state: { messages },
    extensionRunner: { emit: async () => { calls.shutdowns += 1; } },
    prompt: async () => {
      calls.prompts += 1;
      await onPrompt();
      messages.push({ role: "assistant", content: [{ type: "text", text: reply }] });
    },
    abort: async () => { calls.aborts += 1; },
    dispose: () => { calls.disposed += 1; },
  } as unknown as Session;
  return { session, calls };
}

{
  const { session, calls } = fakeSession("two rows need you");
  const result = await promptOnce(async () => session, "what needs me?", new AbortController().signal);
  assert.deepEqual(result, { text: "two rows need you", error: null }, "a turn answers with its final text");
  assert.deepEqual(calls, { prompts: 1, aborts: 0, disposed: 1, shutdowns: 1 }, "the session is torn down after the turn");
}

{
  const { session, calls } = fakeSession("late");
  const stop = new AbortController();
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const run = promptOnce(async () => { await opening; return session; }, "q", stop.signal);
  stop.abort();
  opened();
  await assert.rejects(run, "a stop while the session opens rejects the turn");
  assert.equal(calls.prompts, 0, "a stop while the session opens never starts the turn");
  assert.equal(calls.disposed, 1, "the opened session is still torn down");
}

{
  const stop = new AbortController();
  stop.abort();
  let opens = 0;
  await assert.rejects(promptOnce(async () => { opens += 1; return fakeSession("x").session; }, "q", stop.signal));
  assert.equal(opens, 0, "an already-stopped turn never opens a session");
}

{
  const stop = new AbortController();
  const { session, calls } = fakeSession("partial", async () => { stop.abort(); });
  await promptOnce(async () => session, "q", stop.signal);
  assert.equal(calls.aborts, 1, "a stop during the turn aborts the session");
}

process.stdout.write("ok — promptOnce: answers, honors a stop before, while opening, and during the turn, always tears down\n");
