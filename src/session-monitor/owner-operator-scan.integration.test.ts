// Product-owned Owner Operator sessions share the Pi parser but retain independent store
// attribution, automation classification, and scan capacity.
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_SESSION_SOURCES } from "@owner-operator/core";

const here = dirname(fileURLToPath(import.meta.url));
const scan = join(here, "scan-active-transcripts.mjs");
const home = mkdtempSync(join(tmpdir(), "oo-product-scan-home-"));
const ooHome = mkdtempSync(join(tmpdir(), "oo-product-scan-store-"));
const externalRoot = join(home, "external-pi");
const productRoot = join(ooHome, "sessions");
mkdirSync(externalRoot, { recursive: true });
mkdirSync(productRoot, { recursive: true });
writeFileSync(join(ooHome, "session_sources.json"), JSON.stringify({
  disable: KNOWN_SESSION_SOURCES,
  add: [{ source: "pi", root: externalRoot }],
}));

const at = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const writePi = (
  root: string,
  id: string,
  minutesAgo: number,
  provenance?: Record<string, unknown> | Record<string, unknown>[],
): void => {
  const file = join(root, `${id}.jsonl`);
  const stamps = provenance === undefined ? [] : Array.isArray(provenance) ? provenance : [provenance];
  writeFileSync(file, [
    { type: "session", version: 3, id, timestamp: at(minutesAgo + 2), cwd: "(unknown)" },
    ...stamps.map((data, index) => ({
      type: "custom", customType: "oo-provenance", timestamp: at(minutesAgo + 1 - index / 10), data,
    })),
    { type: "message", timestamp: at(minutesAgo + 1), message: { role: "user", content: `task ${id}` } },
    { type: "message", timestamp: at(minutesAgo), message: {
      role: "assistant", content: [{ type: "text", text: `done ${id}` }], stopReason: "stop",
    } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
};

for (let index = 0; index < 52; index += 1) {
  writePi(externalRoot, `external-${String(index).padStart(2, "0")}`, 100 + index);
  writePi(productRoot, `product-${String(index).padStart(2, "0")}`, 200 + index);
}

const ownerChatId = "owner-chat";
writePi(productRoot, ownerChatId, 1, [
  { surface: "chat", origin: "owner", callerCwd: "/tasks/old", callerRepo: "old-repo", ppid: 1 },
  { surface: "chat", origin: "owner", callerCwd: "/tasks/issue-131", callerRepo: "issue-131", ppid: 2 },
  { surface: "bogus", origin: "owner", callerCwd: "/tasks/wrong", callerRepo: "wrong", ppid: 3 },
]);
const ownerInteractiveId = "owner-interactive";
writePi(productRoot, ownerInteractiveId, 2, {
  surface: "interactive", origin: "owner", callerCwd: "/tasks/interactive", callerRepo: "interactive-task", ppid: 4,
});

const widgetChatId = "widget-chat-resumed";
writePi(productRoot, widgetChatId, 2, [
  { surface: "widget", origin: "owner", callerCwd: "/workspace", callerRepo: "workspace", ppid: 6 },
  { surface: "chat", origin: "owner", callerCwd: "/tasks/resumed", callerRepo: "resumed-task", ppid: 7 },
]);

// Pi forks copy the parent's entries, original timestamps included, under a newer header.
const writeLines = (id: string, entries: Record<string, unknown>[]): void =>
  writeFileSync(join(productRoot, `${id}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
const widgetStamp = { surface: "widget", origin: "owner", callerCwd: "/workspace", callerRepo: "workspace", ppid: 8 };
const chatStamp = { surface: "chat", origin: "owner", callerCwd: "/tasks/fork", callerRepo: "fork-task", ppid: 9 };
const turn = (minutesAgo: number, text: string) => [
  { type: "message", timestamp: at(minutesAgo), message: { role: "user", content: text } },
  { type: "message", timestamp: at(minutesAgo - 0.1), message: {
    role: "assistant", content: [{ type: "text", text: `re: ${text}` }], stopReason: "stop",
  } },
];
const copiedWidgetTurn = [
  { type: "custom", customType: "oo-provenance", timestamp: at(9), data: widgetStamp },
  ...turn(8, "asked in the widget"),
];
const populatedForkId = "widget-chat-forked";
writeLines(populatedForkId, [
  { type: "session", version: 3, id: populatedForkId, timestamp: at(3), cwd: "(unknown)", parentSession: join(productRoot, `${widgetChatId}.jsonl`) },
  ...copiedWidgetTurn,
  ...turn(2, "continued in the terminal fork"),
]);
const emptyForkId = "chat-empty-fork";
writeLines(emptyForkId, [
  { type: "session", version: 3, id: emptyForkId, timestamp: at(3), cwd: "(unknown)", parentSession: join(productRoot, `${widgetChatId}.jsonl`) },
  { type: "custom", customType: "oo-provenance", timestamp: at(2.9), data: chatStamp },
  ...turn(2, "fresh fork"),
]);
const followUpId = "widget-chat-follow-up";
const followUpTurn = turn(6, "first ask");
writeLines(followUpId, [
  { type: "session", version: 3, id: followUpId, timestamp: at(7), cwd: "(unknown)" },
  { type: "custom", customType: "oo-provenance", timestamp: at(6.5), data: widgetStamp },
  ...followUpTurn,
  { type: "message", timestamp: at(5), message: { role: "user", content: "a follow-up" } },
]);
const widgetHeader = (id: string) => [
  { type: "session", version: 3, id, timestamp: at(7), cwd: "(unknown)" },
  { type: "custom", customType: "oo-provenance", timestamp: at(6.9), data: widgetStamp },
];
const answer = (minutesAgo: number, text: string, stopReason = "stop") => ({
  type: "message", timestamp: at(minutesAgo), message: { role: "assistant", content: [{ type: "text", text }], stopReason },
});
const ask = (minutesAgo: number, text: string) => ({ type: "message", timestamp: at(minutesAgo), message: { role: "user", content: text } });
const toolStepId = "widget-chat-tool-step";
const firstAnswer = answer(5.9, "Four o'clock.");
writeLines(toolStepId, [
  ...widgetHeader(toolStepId), ask(6, "when is it?"), firstAnswer,
  ask(5, "check the calendar"), answer(4.9, "I'll check the calendar.", "toolUse"),
]);
const headingAnswerId = "widget-chat-heading-answer";
const headingAnswer = answer(4.8, "# AGENTS.md\n\nThe draft.");
writeLines(headingAnswerId, [...widgetHeader(headingAnswerId), ask(6, "when is it?"), firstAnswer, ask(5, "draft AGENTS.md"), headingAnswer]);
// WC2's saved turn brackets (src/agent/agent.ts): the start carries the turn id and question.
const turnStart = (minutesAgo: number, turnId: string, question: string) =>
  ({ type: "custom", customType: "oo-chat-turn", timestamp: at(minutesAgo), data: { turnId, sendId: `send-${turnId}`, question } });
const turnEnd = (minutesAgo: number, turnId: string, state: string) =>
  ({ type: "custom", customType: "oo-chat-turn-end", timestamp: at(minutesAgo), data: { turnId, state } });
const answeredTurn = [turnStart(6.1, "t1", "when is it?"), ask(6, "when is it?"), firstAnswer, turnEnd(5.8, "t1", "completed")];
const failedEnd = turnEnd(4.9, "t2", "error");
const turnEnds = ["completed", "stopped", "error", "interrupted"].map((end) => {
  const id = `widget-chat-turn-${end}`;
  writeLines(id, [
    ...widgetHeader(id), ...answeredTurn,
    ...(end === "completed" ? [] : [turnStart(5.1, "t2", "and tomorrow?"), ask(5, "and tomorrow?"), { ...turnEnd(4.9, "t2", end), timestamp: failedEnd.timestamp }]),
  ]);
  return id;
});
const runningTurnId = "widget-chat-turn-running";
writeLines(runningTurnId, [
  ...widgetHeader(runningTurnId), ...answeredTurn, turnStart(5.1, "t2", "and tomorrow?"), ask(5, "and tomorrow?"),
  turnEnd(4.9, "t1", "stopped"),
]);
const failedFirstSendId = "widget-chat-failed-first-send";
const failedFirstEnd = turnEnd(5.9, "t1", "error");
writeLines(failedFirstSendId, [
  ...widgetHeader(failedFirstSendId), turnStart(6.1, "t1", "when is it?"), ask(6, "when is it?"), failedFirstEnd,
]);
const unbracketedId = "widget-chat-unbracketed-follow-up";
writeLines(unbracketedId, [
  ...widgetHeader(unbracketedId), turnStart(6.1, "t1", "when is it?"), ask(6, "when is it?"), turnEnd(5.9, "t1", "stopped"),
  ask(5, "asked from the terminal"), answer(4.9, "Answered there."),
]);
const unverifiedId = "turn-before-first-stamp";
writeLines(unverifiedId, [
  { type: "session", version: 3, id: unverifiedId, timestamp: at(10), cwd: "(unknown)" },
  ...turn(9, "before any stamp"),
  { type: "custom", customType: "oo-provenance", timestamp: at(3), data: chatStamp },
  ...turn(2, "after a terminal resume"),
]);

const automated = [
  ["oo-schedule", { surface: "schedule", origin: "owner" }],
  ["oo-scheduler", { surface: "chat", origin: "scheduler" }],
  ["oo-agent", { surface: "chat", origin: "agent" }],
] as const;
for (const [id, identity] of automated) {
  writePi(productRoot, id, 3, {
    ...identity, callerCwd: `/tasks/${id}`, callerRepo: id, ppid: 5,
  });
}

interface ScanThread {
  id: string;
  source: string;
  namespace?: string;
  ui: string;
  repo: string;
  project: string;
  automated: boolean;
  surface: string | null;
  lastMessageAt: string;
  lastReplyAt?: string;
  lastReplyText?: string;
  lastTurnState?: string | null;
}
const run = (...args: string[]): { count: number; threads: ScanThread[] } => JSON.parse(execFileSync(
  process.execPath,
  [scan, "--since", "7d", "--json", ...args],
  { encoding: "utf8", env: { ...process.env, HOME: home, OO_HOME: ooHome } },
));

try {
  const visible = run("--limit", "50");
  const external = visible.threads.filter(({ namespace }) => namespace !== "owner-operator");
  const product = visible.threads.filter(({ namespace }) => namespace === "owner-operator");
  assert.equal(external.length, 50, "the existing external scan slice remains intact");
  assert.equal(product.length, 50, "OO roots receive a separate bounded scan slice");
  assert.equal(visible.count, 100, "the two independently bounded slices merge for monitoring");

  const chat = visible.threads.find(({ id }) => id === ownerChatId)!;
  assert.deepEqual(
    { source: chat.source, namespace: chat.namespace, app: chat.ui, repo: chat.repo, project: chat.project },
    {
      source: "pi", namespace: "owner-operator", app: "Owner Operator",
      repo: "issue-131", project: "/tasks/issue-131",
    },
    "the latest valid OO provenance controls task attribution while the parser format stays Pi",
  );
  assert.ok(visible.threads.some(({ id }) => id === ownerInteractiveId), "owner interactive sessions are roots");
  assert.equal(chat.surface, "chat", "a product session records the surface it began on");

  const widget = visible.threads.find(({ id }) => id === widgetChatId);
  assert.ok(widget, "an owner widget chat is admitted as a root");
  assert.deepEqual(
    { surface: widget.surface, repo: widget.repo, project: widget.project },
    { surface: "widget", repo: "resumed-task", project: "/tasks/resumed" },
    "a widget chat resumed from the terminal keeps surface widget; the latest stamp still attributes the task",
  );
  assert.ok(external.every(({ surface }) => surface === null), "other harnesses have no surface");

  const followUp = visible.threads.find(({ id }) => id === followUpId)!;
  assert.deepEqual(
    { lastReplyAt: followUp.lastReplyAt, lastReplyText: followUp.lastReplyText, lastMessageAfterReply: followUp.lastMessageAt > followUp.lastReplyAt! },
    { lastReplyAt: followUpTurn[1]!.timestamp, lastReplyText: "re: first ask", lastMessageAfterReply: true },
    "a widget chat's owner follow-up moves its last message but not its latest reply",
  );
  assert.ok(visible.threads.filter(({ surface }) => surface !== "widget").every(({ lastReplyAt }) => lastReplyAt === undefined),
    "only widget chats carry their latest reply");

  const reply = (id: string) => (({ lastReplyAt, lastReplyText, lastTurnState }) => ({ lastReplyAt, lastReplyText, lastTurnState }))(
    visible.threads.find((thread) => thread.id === id)!,
  );
  assert.deepEqual(reply(toolStepId), { lastReplyAt: firstAnswer.timestamp, lastReplyText: "Four o'clock.", lastTurnState: "completed" },
    "tool-step narration in a running turn is not a reply");
  assert.deepEqual(reply(headingAnswerId), { lastReplyAt: headingAnswer.timestamp, lastReplyText: "# AGENTS.md\n\nThe draft.", lastTurnState: "completed" },
    "an answer that looks like injected boilerplate is still the reply");
  assert.deepEqual(turnEnds.map((id) => reply(id)), ["completed", "stopped", "error", "interrupted"].map((end) => ({
    lastReplyAt: end === "completed" || end === "stopped" ? firstAnswer.timestamp : failedEnd.timestamp,
    lastReplyText: "Four o'clock.", lastTurnState: end,
  })), "a failed turn moves the unread mark to its end and keeps the last actual reply's text; a stopped one moves nothing");
  assert.equal(reply(runningTurnId).lastTurnState, null,
    "a started turn with no end of its own has no outcome yet; an older turn's late end does not close it");
  assert.deepEqual(reply(failedFirstSendId), { lastReplyAt: failedFirstEnd.timestamp, lastReplyText: undefined, lastTurnState: "error" },
    "a first send that failed before any reply reports its error");
  assert.equal(reply(unbracketedId).lastTurnState, "completed", "a question asked outside a daemon turn reads as completed");

  const surfaceOf = (id: string) => visible.threads.find((thread) => thread.id === id)?.surface;
  assert.equal(surfaceOf(populatedForkId), null, "a populated fork does not inherit the parent's copied widget stamp");
  assert.equal(surfaceOf(widgetChatId), "widget", "the forked widget chat keeps its own surface");
  assert.equal(surfaceOf(emptyForkId), "chat", "an empty fork's own first stamp is its creation surface");
  const unverified = visible.threads.find(({ id }) => id === unverifiedId)!;
  assert.deepEqual(
    { surface: unverified.surface, repo: unverified.repo, project: unverified.project },
    { surface: null, repo: "fork-task", project: "/tasks/fork" },
    "a turn before the first valid stamp leaves the creation surface unknown; the resume stamp still attributes the task",
  );
  for (const [id] of automated) {
    assert.ok(!visible.threads.some((thread) => thread.id === id), `${id} stays out of owner-facing monitoring`);
    const direct = run("--thread", id);
    assert.equal(direct.threads[0]?.id, id, `${id} remains directly retrievable`);
    assert.equal(direct.threads[0]?.ui, "Owner Operator");
  }

  process.stdout.write("ok — OO product scan: provenance, automation, independent capacity, direct retrieval\n");
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(ooHome, { recursive: true, force: true });
}
