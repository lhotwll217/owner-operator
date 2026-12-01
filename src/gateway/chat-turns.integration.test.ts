// Widget chat turns through the Gateway, on real Pi sessions and transcripts over the faux provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createChatTurns, type ChatTurns } from "../agent/chat-turns";
import { ooSessionsDir, sessionIdentityCwd, type WidgetSessionOpener } from "../agent/agent";
import { startGateway, type ChatTurnEvent, type ChatView, type RunningGateway } from "./server";
import { tempOoHome } from "./test/helpers";

const { dir, cleanup } = tempOoHome("oo-chat-turns");
const faux = fauxProvider({ api: "chat-turns", provider: "chat-turns", tokensPerSecond: 200, tokenSize: { min: 1, max: 1 } });
const credentials = new InMemoryCredentialStore();
await credentials.modify("chat-turns", async () => ({ type: "api_key", key: "test-only" }));
const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });
const noCredentials = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });

const openFauxSession: WidgetSessionOpener = async (sessionManager, cwd) => await fauxSession(sessionManager, cwd, true);

async function fauxSession(sessionManager: SessionManager, cwd: string, withModel: boolean) {
  const settingsManager = SettingsManager.create(dir, dir, { projectTrusted: false });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => "test",
    appendSystemPromptOverride: () => [],
    extensionFactories: withModel ? [{
      name: "chat-turns-faux",
      factory: (pi) => {
        const model = faux.getModel();
        pi.registerProvider("chat-turns", {
          baseUrl: model.baseUrl,
          apiKey: "test-only",
          api: faux.api as any,
          models: [{
            id: model.id, name: model.name, reasoning: model.reasoning, input: model.input,
            cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
          }],
          streamSimple: faux.provider.streamSimple.bind(faux.provider),
        });
      },
    }] : [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: dir, modelRuntime: withModel ? modelRuntime : noCredentials, ...(withModel ? { model: faux.getModel() } : {}), resourceLoader: loader,
    sessionManager, settingsManager, tools: [],
  });
  return session;
}

const health = () => ({ ok: true as const, port: 0, pid: process.pid, startedAt: "now", fingerprint: "chat-turns", stale: false, repoRoot: "/test" });
const ready = () => ({ ready: true, setupRequired: false, modules: { state: true, sessionMonitor: true, scheduler: true, gateway: true } });
async function boot(chats: ChatTurns): Promise<RunningGateway> {
  return await startGateway({
    authToken: "token",
    state: { bus: { subscribe: () => () => undefined } } as never,
    monitor: {} as never, scheduler: {} as never, agentRuns: {} as never, worktrees: {} as never,
    query: {} as never, harness: {} as never, search: {} as never,
    chats, health, ready, port: 0,
  });
}

let chats = createChatTurns({ openSession: openFauxSession });
let gateway = await boot(chats);
const headers = { authorization: "Bearer token", "content-type": "application/json" };
const url = (path: string): string => `http://127.0.0.1:${gateway.port}${path}`;
const send = async (chatId: string, body: { prompt: string; sendId?: string }) => {
  const response = await fetch(url(`/chats/${chatId}/turns`), { method: "POST", headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { chatId: string; turnId: string; error?: string } };
};
const openChat = async (chatId: string) => {
  const response = await fetch(url(`/chats/${chatId}`), { headers });
  return { status: response.status, body: await response.json() as ChatView };
};
const stop = async (chatId: string, turnId: string) =>
  (await fetch(url(`/chats/${chatId}/turns/${turnId}/stop`), { method: "POST", headers })).status;

/** Reads a turn's events until the end, or until `until` says to hang up. */
async function follow(
  chatId: string,
  turnId: string,
  options: { lastEventId?: number; until?: (events: ChatTurnEvent[]) => boolean } = {},
): Promise<{ status: number; events: ChatTurnEvent[]; lastId: number }> {
  const hangUp = new AbortController();
  const response = await fetch(url(`/chats/${chatId}/turns/${turnId}/events`), {
    headers: { ...headers, ...(options.lastEventId ? { "last-event-id": String(options.lastEventId) } : {}) },
    signal: hangUp.signal,
  });
  const events: ChatTurnEvent[] = [];
  let lastId = options.lastEventId ?? 0;
  if (response.status !== 200) return { status: response.status, events, lastId };
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const id = /^id: (\d+)$/m.exec(frame)?.[1];
        const data = /^data: (.*)$/m.exec(frame)?.[1];
        if (id) lastId = Number(id);
        if (data) events.push(JSON.parse(data) as ChatTurnEvent);
        if (options.until?.(events)) {
          hangUp.abort();
          return { status: 200, events, lastId };
        }
      }
    }
  } catch (error) {
    if (!hangUp.signal.aborted) throw error;
  }
  return { status: 200, events, lastId };
}
const replyOf = (events: ChatTurnEvent[]): string =>
  events.map((event) => event.type === "text" ? event.delta : "").join("");
const endOf = (events: ChatTurnEvent[]) => events.find((event) => event.type === "end");
function transcript(chatId: string): any[] {
  const path = SessionManager.findById(sessionIdentityCwd(), chatId, ooSessionsDir());
  assert.ok(path, `chat ${chatId} has a transcript`);
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

let release = (): void => undefined;
try {
  const chatId = randomUUID();

  {
    const held = new Promise<void>((resolve) => { release = resolve; });
    faux.setResponses([async () => { await held; return fauxAssistantMessage("the first answer"); }]);
    const sent = await send(chatId, { prompt: "remember the word teal", sendId: "send-1" });
    assert.equal(sent.status, 202, "a send to a new chat starts a turn");
    assert.equal(sent.body.chatId, chatId, "the send answers with the chat id");
    assert.match(sent.body.turnId, /^[0-9a-f-]{36}$/, "the send answers with a turn id while the model is still held");

    const busy = await send(chatId, { prompt: "and another", sendId: "send-2" });
    assert.deepEqual([busy.status, busy.body.turnId], [409, sent.body.turnId], "a send while a turn runs is refused and names the running turn");
    const repeated = await send(chatId, { prompt: "remember the word teal", sendId: "send-1" });
    assert.deepEqual([repeated.status, repeated.body.turnId], [200, sent.body.turnId], "a repeated send id returns its turn");

    release();
    const { events } = await follow(chatId, sent.body.turnId);
    assert.equal(replyOf(events), "the first answer", "the reply streams as text events");
    assert.ok(events.filter((event) => event.type === "text").length > 1, "the reply arrives in more than one event");
    assert.deepEqual(endOf(events), { type: "end", state: "completed", text: "the first answer" }, "the turn ends completed with its reply");
    assert.equal(faux.state.callCount, 1, "the busy and repeated sends ran no model request");

    const lines = transcript(chatId);
    assert.equal(lines[0].id, chatId, "the chat is the session whose id the client chose");
    assert.equal(lines.find((line) => line.customType === "oo-provenance")?.data.surface, "widget", "the chat is stamped widget");
  }

  {
    let context = "";
    faux.setResponses([async (ctx) => { context = JSON.stringify(ctx); return fauxAssistantMessage("teal, as you said"); }]);
    const sent = await send(chatId, { prompt: "which word?", sendId: "send-3" });
    assert.equal(sent.status, 202);
    const { events } = await follow(chatId, sent.body.turnId);
    assert.equal(endOf(events)?.type === "end" && endOf(events)!.text, "teal, as you said");
    assert.ok(context.includes("remember the word teal") && context.includes("the first answer"), "the second turn continues the first turn's session");
  }

  {
    const reply = "a reply long enough to drop the stream partway and reattach to it";
    faux.setResponses([fauxAssistantMessage(reply)]);
    const sent = await send(chatId, { prompt: "say something long" });
    const first = await follow(chatId, sent.body.turnId, { until: (events) => events.length >= 3 });
    assert.ok(!endOf(first.events), "the first stream dropped before the end");
    const rest = await follow(chatId, sent.body.turnId, { lastEventId: first.lastId });
    assert.equal(replyOf([...first.events, ...rest.events]), reply, "after reattaching, the full reply arrives exactly once");
    const again = await follow(chatId, sent.body.turnId, { lastEventId: rest.lastId });
    assert.deepEqual(again.events, [endOf(rest.events)], "reattaching past the end returns the end again and closes");
  }

  {
    faux.setResponses([fauxAssistantMessage("word ".repeat(400))]);
    const sent = await send(chatId, { prompt: "talk for a while" });
    await follow(chatId, sent.body.turnId, { until: (events) => events.length >= 2 });
    assert.equal(await stop(chatId, randomUUID()), 409, "a stop naming another turn is refused");
    assert.equal(await stop(chatId, sent.body.turnId), 200, "a stop of the running turn is accepted");
    const { events } = await follow(chatId, sent.body.turnId);
    assert.equal(endOf(events)?.type === "end" && endOf(events)!.state, "stopped", "the stopped turn ends stopped");
    assert.equal(await stop(chatId, sent.body.turnId), 409, "a turn that already ended cannot be stopped");
    const ends = transcript(chatId).filter((line) => line.customType === "oo-chat-turn-end");
    assert.deepEqual(ends.at(-1).data, { turnId: sent.body.turnId, state: "stopped" }, "the transcript records the stop");
  }

  {
    faux.setResponses([fauxAssistantMessage("word ".repeat(400)), fauxAssistantMessage("the newer answer")]);
    const older = await send(chatId, { prompt: "start something" });
    await follow(chatId, older.body.turnId, { until: (events) => events.length >= 1 });
    await stop(chatId, older.body.turnId);
    await follow(chatId, older.body.turnId);
    const newer = await send(chatId, { prompt: "start the newer one" });
    assert.equal(await stop(chatId, older.body.turnId), 409, "a stale stop is refused");
    const { events } = await follow(chatId, newer.body.turnId);
    assert.equal(endOf(events)?.type === "end" && endOf(events)!.state, "completed", "the newer turn runs to completion after a stale stop");
  }

  let interrupted = "";
  {
    faux.setResponses([fauxAssistantMessage("word ".repeat(400))]);
    const sent = await send(chatId, { prompt: "run until the daemon stops" });
    interrupted = sent.body.turnId;
    await follow(chatId, interrupted, { until: (events) => events.length >= 1 });
    await chats.close();
    await gateway.close();
    chats = createChatTurns({ openSession: openFauxSession });
    gateway = await boot(chats);
    const { events } = await follow(chatId, interrupted);
    assert.equal(events.length, 1, "after a restart the turn reports only how it ended");
    assert.equal(endOf(events)?.type === "end" && endOf(events)!.state, "interrupted", "a turn cut off by shutdown reports interrupted");
    const { status } = await follow(chatId, randomUUID());
    assert.equal(status, 404, "an unknown turn is not found");

    const reopened = await openChat(chatId);
    assert.equal(reopened.status, 200, "a fresh daemon opens a saved chat by its id");
    assert.equal(reopened.body.activeTurnId, null, "a reopened chat with nothing running has no active turn");
    assert.deepEqual(
      reopened.body.turns.map(({ question, state }) => [question, state]),
      [
        ["remember the word teal", "completed"],
        ["which word?", "completed"],
        ["say something long", "completed"],
        ["talk for a while", "stopped"],
        ["start something", "stopped"],
        ["start the newer one", "completed"],
        ["run until the daemon stops", "interrupted"],
      ],
      "the reopened chat lists every question with how its turn ended",
    );
    assert.deepEqual(
      reopened.body.turns.slice(0, 2).map(({ answer }) => answer),
      ["the first answer", "teal, as you said"],
      "the reopened chat carries each saved answer",
    );
    assert.equal(reopened.body.turns.at(-1)!.turnId, interrupted, "each saved turn keeps its id");
    assert.equal((await openChat(randomUUID())).status, 404, "an unknown chat is not found");

    const held = new Promise<void>((resolve) => { release = resolve; });
    faux.setResponses([async () => { await held; return fauxAssistantMessage("back again"); }]);
    const next = await send(chatId, { prompt: "are you there?" });
    assert.equal(next.status, 202, "the chat accepts a new send after a restart");
    const running = await openChat(chatId);
    assert.equal(running.body.activeTurnId, next.body.turnId, "an open chat names its running turn");
    assert.deepEqual(running.body.turns.at(-1), {
      turnId: next.body.turnId, question: "are you there?", answer: "", state: "running",
    }, "the running turn reads as running");
    release();
    const after = await follow(chatId, running.body.activeTurnId!);
    assert.equal(endOf(after.events)?.type === "end" && endOf(after.events)!.text, "back again", "a client reattaches to the running turn by the id the chat named");
    const done = await openChat(chatId);
    assert.deepEqual([done.body.activeTurnId, done.body.turns.at(-1)!.state, done.body.turns.at(-1)!.answer], [null, "completed", "back again"]);
  }

  {
    const modelless = createChatTurns({ openSession: (sessionManager, cwd) => fauxSession(sessionManager, cwd, false) });
    await chats.close();
    await gateway.close();
    gateway = await boot(modelless);
    chats = modelless;
    const sent = await send(chatId, { prompt: "anyone there?" });
    const { events } = await follow(chatId, sent.body.turnId);
    const end = endOf(events);
    assert.ok(end?.type === "end" && end.state === "error" && end.error, `a turn with no model ends in an error event: ${JSON.stringify(end)}`);
    assert.equal(end.text, "", "the failed turn carries none of the chat's earlier replies");
  }

  {
    const failing = createChatTurns({ openSession: async () => { throw new Error("no model configured"); } });
    await chats.close();
    await gateway.close();
    gateway = await boot(failing);
    const sent = await send(randomUUID(), { prompt: "hello" });
    assert.equal(sent.status, 202);
    const { events } = await follow(sent.body.chatId, sent.body.turnId);
    assert.deepEqual(events, [{ type: "end", state: "error", text: "", error: "no model configured" }], "a turn that cannot reach its model ends in an error event");
    chats = failing;
  }

  for (const [path, body, why] of [
    ["/chats/-bad/turns", { prompt: "q" }, "an invalid chat id"],
    [`/chats/${chatId}/turns`, { prompt: "  " }, "a blank prompt"],
    [`/chats/${chatId}/turns`, { prompt: "q", sendId: 7 }, "a non-string send id"],
  ] as const) {
    const response = await fetch(url(path), { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 400, `rejects ${why}`);
  }

  process.stdout.write("ok — chat turns: ids on send, streaming, continuation, reconnect, stop, stale stop, repeated and busy sends, restart, reopen, error\n");
} finally {
  release();
  await chats.close();
  await gateway.close();
  cleanup();
}
