// Widget chat turns through the Gateway, on real Pi sessions and transcripts over the faux provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { ooSessionsDir, sessionIdentityCwd, stampProvenance, type WidgetSessionOpener } from "../agent/agent";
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

async function reboot(next: ChatTurns): Promise<void> {
  await chats.close();
  await gateway.close();
  chats = next;
  gateway = await boot(next);
}
const ended = async (chatId: string, turnId: string) => endOf((await follow(chatId, turnId)).events);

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
    await reboot(createChatTurns({ openSession: openFauxSession }));
    const retried = randomUUID();
    faux.setResponses([fauxAssistantMessage("answer A"), fauxAssistantMessage("answer B")]);
    const a = await send(retried, { prompt: "question A", sendId: "a" });
    await ended(retried, a.body.turnId);
    const b = await send(retried, { prompt: "question B", sendId: "b" });
    await ended(retried, b.body.turnId);
    const calls = faux.state.callCount;
    const late = await send(retried, { prompt: "question A", sendId: "a" });
    assert.deepEqual([late.status, late.body.turnId], [200, a.body.turnId], "a retry after a later turn returns the original turn");
    await reboot(createChatTurns({ openSession: openFauxSession }));
    const afterRestart = await send(retried, { prompt: "question A", sendId: "a" });
    assert.deepEqual([afterRestart.status, afterRestart.body.turnId], [200, a.body.turnId], "a retry after a restart returns the original turn");
    assert.equal(faux.state.callCount, calls, "neither retry ran the model again");
    const { events } = await follow(retried, a.body.turnId);
    assert.deepEqual(endOf(events), { type: "end", state: "completed", text: "answer A" }, "the retried turn's events are its saved result");

    const gone = transcript(retried);
    const path = SessionManager.findById(sessionIdentityCwd(), retried, ooSessionsDir())!;
    rmSync(path);
    assert.equal((await follow(retried, b.body.turnId)).status, 404, "a finished turn is served from its transcript, not held in memory");
    writeFileSync(path, gone.map((line) => `${JSON.stringify(line)}\n`).join(""));
  }

  {
    const worktree = mkdtempSync(join(tmpdir(), "oo-chat-worktree-"));
    let openedIn = "";
    await reboot(createChatTurns({
      openSession: async (sessionManager, cwd) => { openedIn = cwd; return await openFauxSession(sessionManager, cwd); },
      resolveCwd: async (threadId, fallbackCwd) => threadId === chatId ? worktree : fallbackCwd,
    }));
    faux.setResponses([fauxAssistantMessage("in the worktree")]);
    const sent = await send(chatId, { prompt: "where are you?" });
    await ended(chatId, sent.body.turnId);
    assert.equal(openedIn, worktree, "a turn runs in the chat's selected worktree");

    let opened = false;
    await reboot(createChatTurns({
      openSession: async (sessionManager, cwd) => { opened = true; return await openFauxSession(sessionManager, cwd); },
      resolveCwd: async () => { throw new Error("selected worktree is unavailable"); },
    }));
    const refused = await send(chatId, { prompt: "edit the checkout" });
    assert.deepEqual(
      await ended(chatId, refused.body.turnId),
      { type: "end", state: "error", text: "", error: "selected worktree is unavailable" },
      "an unavailable worktree selection ends the turn in an error",
    );
    assert.equal(opened, false, "no session opens when the selected worktree is unavailable");
    rmSync(worktree, { recursive: true, force: true });
  }

  {
    await reboot(createChatTurns({ openSession: (sessionManager, cwd) => fauxSession(sessionManager, cwd, false) }));
    const fresh = randomUUID();
    const sent = await send(fresh, { prompt: "first words" });
    const end = await ended(fresh, sent.body.turnId);
    assert.ok(end?.type === "end" && end.state === "error", "a new chat's first turn fails before any message");
    const reopened = await openChat(fresh);
    assert.equal(reopened.status, 200, "a new chat whose first turn failed still opens");
    assert.deepEqual(
      reopened.body.turns.map(({ turnId, question, state }) => ({ turnId, question, state })),
      [{ turnId: sent.body.turnId, question: "first words", state: "error" }],
      "the failed first turn keeps its question and state",
    );

    let openGate!: () => void;
    const opening = new Promise<void>((resolve) => { openGate = resolve; });
    await reboot(createChatTurns({ openSession: async (sessionManager, cwd) => { await opening; return await openFauxSession(sessionManager, cwd); } }));
    const early = randomUUID();
    const pending = await send(early, { prompt: "never mind" });
    assert.equal(await stop(early, pending.body.turnId), 200);
    openGate();
    assert.equal((await ended(early, pending.body.turnId))?.type === "end" && (await openChat(early)).body.turns[0]?.state, "stopped");
    assert.deepEqual(
      (await openChat(early)).body.turns.map(({ question, state }) => [question, state]),
      [["never mind", "stopped"]],
      "a new chat stopped while its session opened keeps its question and the stop",
    );

    await reboot(createChatTurns({ openSession: async () => { throw new Error("opener failed"); } }));
    const failed = await send(chatId, { prompt: "this one fails to open" });
    await ended(chatId, failed.body.turnId);
    assert.deepEqual(
      (await openChat(chatId)).body.turns.at(-1),
      { turnId: failed.body.turnId, question: "this one fails to open", answer: "", state: "error", error: "opener failed" },
      "an existing chat's failed turn keeps its question",
    );
  }

  {
    const elsewhere = SessionManager.create(sessionIdentityCwd(), ooSessionsDir());
    stampProvenance(elsewhere, { surface: "chat", origin: "owner", callerCwd: dir, callerRepo: "repo", ppid: 1 });
    elsewhere.appendMessage({ role: "user", content: "a terminal question", timestamp: Date.now() });
    const foreign = elsewhere.getSessionId();
    const refused = await send(foreign, { prompt: "take over this thread" });
    assert.equal(refused.status, 409, "a send to a thread begun elsewhere is refused");
    assert.equal((await openChat(foreign)).status, 404, "a thread begun elsewhere does not open as a chat");
    assert.equal(transcript(foreign).filter((line) => line.customType === "oo-chat-turn").length, 0, "nothing was appended to it");

    const resumed = SessionManager.open(SessionManager.findById(sessionIdentityCwd(), chatId, ooSessionsDir())!, ooSessionsDir());
    stampProvenance(resumed, { surface: "chat", origin: "owner", callerCwd: dir, callerRepo: "repo", ppid: 1 });
    assert.equal((await openChat(chatId)).status, 200, "a widget chat resumed from the terminal still opens");
  }

  {
    await reboot(createChatTurns({ openSession: openFauxSession }));
    const branched = randomUUID();
    faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("abandoned reply")]);
    const first = await send(branched, { prompt: "first question" });
    await ended(branched, first.body.turnId);
    const abandoned = await send(branched, { prompt: "abandoned question" });
    await ended(branched, abandoned.body.turnId);
    const session = SessionManager.open(SessionManager.findById(sessionIdentityCwd(), branched, ooSessionsDir())!, ooSessionsDir());
    const firstEnd = session.getEntries().find((entry) =>
      entry.type === "custom" && entry.customType === "oo-chat-turn-end" && (entry.data as { turnId?: string }).turnId === first.body.turnId)!;
    session.branch(firstEnd.id);
    session.appendMessage({ role: "user", content: "a different follow-up", timestamp: Date.now() });
    session.appendMessage(fauxAssistantMessage("the follow-up reply"));
    assert.deepEqual(
      (await openChat(branched)).body.turns.map(({ question, answer }) => [question, answer]),
      [["first question", "first reply"], ["a different follow-up", "the follow-up reply"]],
      "a reopened chat shows the active branch only",
    );
    assert.equal((await ended(branched, abandoned.body.turnId))?.type === "end" && (await ended(branched, abandoned.body.turnId) as any).text, "abandoned reply", "a turn on an abandoned branch is still found by its id");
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

  process.stdout.write("ok — chat turns: ids on send, streaming, continuation, reconnect, stop, stale stop, repeated and busy sends, restart, reopen, delayed retry, worktree, durable start, foreign thread, active branch, release, error\n");
} finally {
  release();
  await chats.close();
  await gateway.close();
  cleanup();
}
