import assert from "node:assert";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpRuntime } from "acpx/runtime";
import {
  AgentRunHarness,
  AgentRunStatus,
  type AgentRun,
  type AgentRunActivityUpdate,
} from "@owner-operator/core";
import {
  claudeAcpAgentCommand,
  codexAcpAgentCommand,
  codexInitialAgentMode,
  createAcpLauncher,
  cursorAcpAgentCommand,
  delegatedChildTaskEnvelope,
} from "./acp-launcher";

// The command is `[INITIAL_AGENT_MODE=<mode>] "<node>" "<entrypoint>"`; the entrypoint must be a real installed file, not
// just a plausible path — Claude's is joined by convention rather than export resolution.
const installedEntrypoint = (command: string): string => {
  const match = /^(?:INITIAL_AGENT_MODE=[\w-]+ )?"[^"]+" "([^"]+)"$/.exec(command);
  assert.ok(match, `adapter command carries a quoted node + entrypoint pair: ${command}`);
  accessSync(match[1], constants.R_OK);
  return match[1];
};

const claudeCommand = claudeAcpAgentCommand();
assert.match(claudeCommand, /claude-agent-acp\/dist\/index\.js"?$/,
  "Claude uses Owner Operator's exact installed adapter");
assert.doesNotMatch(claudeCommand, /npx|\^0\.60\.0/,
  "Claude does not reuse ACPX's cached npx range");
assert.match(installedEntrypoint(claudeCommand), /node_modules\/@agentclientprotocol\/claude-agent-acp\//,
  "the Claude entrypoint is the package-lock-installed adapter");

const codexCommand = codexAcpAgentCommand();
assert.match(codexCommand, /codex-acp\/dist\/index\.js"?$/, "Codex uses Owner Operator's pinned adapter");
assert.doesNotMatch(codexCommand, /npx|0\.0\.44/, "Codex does not fall back to acpx's registry command");
assert.match(installedEntrypoint(codexCommand), /node_modules\/@agentclientprotocol\/codex-acp\//,
  "the Codex entrypoint is the package-lock-installed adapter");

// codex-acp ignores config.toml's sandbox_mode, so the owner's top-level setting becomes the
// adapter's initial mode; a table's sandbox_mode or an unknown value leaves the adapter default.
assert.equal(codexInitialAgentMode('sandbox_mode = "danger-full-access"\n'), "agent-full-access");
assert.equal(codexInitialAgentMode("sandbox_mode='read-only'"), "read-only");
assert.equal(codexInitialAgentMode('sandbox_mode = "workspace-write"'), "agent");
assert.equal(codexInitialAgentMode('[profiles.x]\nsandbox_mode = "danger-full-access"'), undefined);
assert.equal(codexInitialAgentMode(undefined), undefined);

// Cursor speaks ACP first-party: the resolved local CLI in server mode, no adapter package.
try {
  const cursorCommand = cursorAcpAgentCommand();
  assert.match(cursorCommand, /^"\/.*cursor-agent" acp$/, "Cursor runs the absolute local CLI as an ACP server");
} catch (error) {
  assert.match((error as Error).message, /cursor-agent CLI not found/,
    "a machine without the Cursor CLI gets the actionable resolution error");
}

// A relative PATH entry must still resolve to an absolute command: a later spawn from a
// different working directory would otherwise re-resolve it against the wrong location.
{
  const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { isAbsolute, join } = await import("node:path");
  const { cursorAgentBinaryPath } = await import("./acp-launcher");
  const pathRoot = realpathSync(mkdtempSync(join(tmpdir(), "oo-cursor-path-")));
  mkdirSync(join(pathRoot, "bin"));
  writeFileSync(join(pathRoot, "bin", "cursor-agent"), "#!/bin/sh\n", { mode: 0o755 });
  const previousPath = process.env.PATH;
  const previousCwd = process.cwd();
  try {
    process.chdir(pathRoot);
    process.env.PATH = "bin";
    const resolved = cursorAgentBinaryPath();
    assert.ok(isAbsolute(resolved), "a relative PATH entry still yields an absolute command");
    assert.equal(resolved, join(pathRoot, "bin", "cursor-agent"));
  } finally {
    process.env.PATH = previousPath;
    process.chdir(previousCwd);
    rmSync(pathRoot, { recursive: true, force: true });
  }
}

{
  const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { antigravityAcpAgentCommand } = await import("./acp-launcher");
  const pathRoot = realpathSync(mkdtempSync(join(tmpdir(), "oo-agy-path-")));
  writeFileSync(join(pathRoot, "agy"), "#!/bin/sh\n", { mode: 0o755 });
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = pathRoot;
    assert.equal(antigravityAcpAgentCommand(), `${JSON.stringify(join(pathRoot, "agy"))} acp`,
      "Antigravity runs the installed agy CLI's acp subcommand, not ACPX's agy_acp_server.par");
  } finally {
    process.env.PATH = previousPath;
    rmSync(pathRoot, { recursive: true, force: true });
  }
}

const oversized = `${"x".repeat(70 * 1024)}newest-tail`;
const handle = { agentSessionId: "child-session", acpxRecordId: "acpx-record" };
const appliedOptions: Array<{ key: string; value: string }> = [];
const turnTexts: string[] = [];
const runtimeCalls: string[] = [];
const runtime = {
  ensureSession: async () => { runtimeCalls.push("ensure"); return handle; },
  setConfigOption: async ({ key, value }: { key: string; value: string }) => {
    runtimeCalls.push("set-effort");
    appliedOptions.push({ key, value });
  },
  getStatus: async () => {
    runtimeCalls.push("status");
    return {
      models: { currentModelId: "harness-resolved-model" },
      details: {
        configOptions: [{
          id: "reasoning_effort",
          name: "Reasoning effort",
          type: "select",
          currentValue: "ultra",
          options: [{ value: "ultra", name: "Ultra" }],
        }],
      },
    };
  },
  startTurn: ({ text }: { text: string }) => {
    runtimeCalls.push("turn");
    turnTexts.push(text);
    return {
      promptStarted: Promise.resolve(),
      events: (async function* () {
        yield { type: "text_delta", stream: "output", text: oversized };
      })(),
      result: Promise.resolve({ status: "completed" }),
    };
  },
} as unknown as AcpRuntime;

const run: AgentRun = {
  id: "run-1",
  harness: AgentRunHarness.ClaudeCode,
  task: "produce a report",
  cwd: process.cwd(),
  parentThreadId: "parent",
  model: "harness-resolved-model",
  effort: "ultra",
  effortApplied: false,
  promptSubmitted: false,
  harnessIdentity: { observed: false },
  depth: 1,
  status: AgentRunStatus.Running,
  createdAt: "2026-07-20T00:00:00.000Z",
  startedAt: "2026-07-20T00:00:00.000Z",
  finishedAt: null,
  activity: null,
  lastActivityAt: null,
  childSessionId: null,
  acpxRecordId: null,
  resultTail: null,
  error: null,
  retryOfRunId: null,
  resumeOfRunId: null,
  completionRunIds: [],
  timeoutSeconds: 3_600,
  origin: null,
  role: "implementor",
};

const ooHome = mkdtempSync(join(tmpdir(), "oo-acp-launcher-"));
process.env.OO_HOME = ooHome;
process.on("exit", () => rmSync(ooHome, { recursive: true, force: true }));
const instructionsPath = join(ooHome, "workspace", "delegated-implementor-instructions.md");

const activity: AgentRunActivityUpdate[] = [];
const result = await createAcpLauncher({ runtimeFactory: () => runtime })({
  run,
  turnIntent: { kind: "fresh" },
  signal: new AbortController().signal,
  onActivity: (update) => activity.push(update),
});

assert.equal(activity.filter((update) => update.promptSubmitted === true).length, 1,
  "launcher records prompt submission when promptStarted resolves");

assert.equal(result.status, AgentRunStatus.Completed);
assert.equal(result.childSessionId, handle.agentSessionId);
assert.equal(result.acpxRecordId, handle.acpxRecordId);
assert.ok(Buffer.byteLength(result.resultText) <= 64 * 1024, "one oversized event stays within the launcher cap");
assert.ok(result.resultText.endsWith("newest-tail"), "the rolling buffer preserves the newest bytes");
assert.deepEqual(activity[0], { childSessionId: "child-session", acpxRecordId: "acpx-record" });
assert.deepEqual(appliedOptions, [{ key: "reasoning_effort", value: "ultra" }], "the launcher applies the exact selected identity");
assert.deepEqual(activity[1], {
  effortApplied: true,
  harnessIdentity: { observed: true, model: "harness-resolved-model", effort: "ultra" },
}, "confirmed identity and effort application become durable together before the turn");
assert.deepEqual(
  runtimeCalls.slice(0, 5),
  ["ensure", "status", "set-effort", "status", "turn"],
  "the delegated task starts only after exact state is read back",
);
const depthOneBoundary = "You may delegate through Owner Operator up to depth 5. "
  + "Use OO_AGENT=1 oo runs delegate --from-session child-session so the child is linked to this conversation and returns a pending run id. "
  + "If the child is still running, report its id and remaining work. Owner Operator will continue this saved conversation automatically when its children finish. "
  + "Do not launch untracked harness-native or background agents.";
assert.equal(turnTexts[0], `produce a report\n\n${depthOneBoundary}`,
  "with no instructions file the first message is the task and the delegation boundary");
assert.match(turnTexts[0] ?? "", /may delegate through Owner Operator up to depth 5/i);
assert.doesNotMatch(turnTexts[0] ?? "", /Do not launch nested or background agents/i);
assert.match(turnTexts[0] ?? "", /--from-session child-session/);
assert.match(turnTexts[0] ?? "", /continue this saved conversation automatically/i);
assert.match(delegatedChildTaskEnvelope("finish", "implementor", 5, "child-session"), /do not launch further agents/i);
assert.doesNotMatch(delegatedChildTaskEnvelope("finish", "implementor", 5, "child-session"), /may delegate/i);
assert.match(delegatedChildTaskEnvelope("finish", "implementor", 4), /No child session identity was confirmed/);

{
  mkdirSync(join(ooHome, "workspace"), { recursive: true });
  const launchText = async (role: AgentRun["role"] = "implementor"): Promise<string> => {
    const before = turnTexts.length;
    await createAcpLauncher({ runtimeFactory: () => runtime })({
      run: { ...run, role }, turnIntent: { kind: "fresh" }, signal: new AbortController().signal, onActivity: () => {},
    });
    assert.equal(turnTexts.length, before + 1, "each launch sends one first message");
    return turnTexts[before];
  };

  writeFileSync(instructionsPath, "Read the poteto-mode skill first.\n\nThen work.\n");
  assert.equal(await launchText(), `produce a report\n\nRead the poteto-mode skill first.\n\nThen work.\n\n${depthOneBoundary}`,
    "instructions appear between the task and the delegation boundary");

  writeFileSync(instructionsPath, "Edited between runs.");
  assert.match(await launchText(), /\n\nEdited between runs\.\n\n/, "an edit applies to the next launch");

  writeFileSync(instructionsPath, " \n\t\n");
  assert.equal(await launchText(), `produce a report\n\n${depthOneBoundary}`,
    "a whitespace-only file adds no instructions section");

  rmSync(instructionsPath);
  mkdirSync(instructionsPath);
  const turnsBeforeReadFailure = turnTexts.length;
  await assert.rejects(launchText(), { code: "EISDIR" }, "an unreadable instructions file fails the launch");
  assert.equal(turnTexts.length, turnsBeforeReadFailure, "an unreadable instructions file submits no turn");
  rmSync(instructionsPath, { recursive: true });

  assert.equal(
    delegatedChildTaskEnvelope("finish", "implementor", 5, "child-session", "Owner rule."),
    "finish\n\nOwner rule.\n\nThis run is at delegation depth 5, the maximum. Complete the work directly; do not launch further agents.",
    "instructions precede the boundary at max depth too",
  );

  const workerPath = join(ooHome, "workspace", "delegated-worker-instructions.md");
  writeFileSync(instructionsPath, "Implementor rule.");
  writeFileSync(workerPath, "Worker rule.\n");
  assert.equal(await launchText(null), "produce a report", "a plain run's message is the task alone");
  assert.equal(await launchText("worker"),
    "produce a report\n\nWorker rule.\n\nComplete the work directly; do not launch further agents.",
    "a worker gets the worker instructions and is told to work directly");
  assert.equal(await launchText("implementor"), `produce a report\n\nImplementor rule.\n\n${depthOneBoundary}`,
    "an implementor gets the implementor instructions and may delegate");
  rmSync(workerPath);
  assert.equal(await launchText("worker"),
    "produce a report\n\nComplete the work directly; do not launch further agents.",
    "a missing worker file adds nothing");
  rmSync(instructionsPath);

  const legacyPath = join(ooHome, "workspace", "delegated-child-instructions.md");
  writeFileSync(legacyPath, "Legacy implementor rule.");
  assert.equal(await launchText("implementor"), `produce a report\n\nLegacy implementor rule.\n\n${depthOneBoundary}`,
    "an install with only the pre-rename file keeps its implementor instructions");
  assert.ok(existsSync(instructionsPath) && !existsSync(legacyPath), "the pre-rename file moves to the implementor name");
  rmSync(instructionsPath);
}

// Every child event reaches the run's event log, in order, including thought and status.
const streamed = [
  { type: "text_delta", stream: "thought", text: "thinking" },
  { type: "tool_call", text: "read", title: "Read file", toolCallId: "t1", status: "pending" },
  { type: "status", text: "working" },
  { type: "text_delta", stream: "output", text: "done" },
];
const logged: unknown[] = [];
const unpinnedActivity: AgentRunActivityUpdate[] = [];
const unpinnedOptions: Array<{ key: string; value: string }> = [];
const unpinnedRuntime = {
  ...runtime,
  setConfigOption: async ({ key, value }: { key: string; value: string }) => { unpinnedOptions.push({ key, value }); },
  startTurn: () => ({
    promptStarted: Promise.resolve(),
    events: (async function* () { yield* streamed; })(),
    result: Promise.resolve({ status: "completed" }),
  }),
} as unknown as AcpRuntime;
const unpinned = await createAcpLauncher({ runtimeFactory: () => unpinnedRuntime })({
  run: { ...run, model: null, effort: null },
  turnIntent: { kind: "fresh" },
  signal: new AbortController().signal,
  onActivity: (update) => unpinnedActivity.push(update),
  onEvent: (event) => logged.push(event),
});
assert.deepEqual(logged, streamed, "the launcher forwards every ACP event verbatim and in order");
assert.equal(unpinned.status, AgentRunStatus.Completed, "an unpinned run launches with the harness's own choice");
assert.deepEqual(unpinnedOptions, [], "an unpinned run changes nothing on the session");
assert.deepEqual(unpinnedActivity[1], {
  effortApplied: false,
  harnessIdentity: { observed: true, model: "harness-resolved-model", effort: "ultra" },
}, "the harness-confirmed model and thought level are recorded");

const cursorModel = "grok-4.6[effort=high,fast=true]";
const cursorTerminalError = "Error: RetriableError: [internal] Failed to run step, exceeded max retries";
const cursorStatus = async () => ({
  models: { currentModelId: cursorModel, availableModelIds: [cursorModel] },
  details: { configOptions: [{
    id: "model", name: "Model", category: "model", type: "select", currentValue: cursorModel,
    options: [{ value: cursorModel, name: "grok-4.6" }],
  }] },
});
const cursorRuntimeEmitting = (...texts: string[]) => ({
  ensureSession: async () => handle,
  getStatus: cursorStatus,
  startTurn: () => ({
    promptStarted: Promise.resolve(),
    events: (async function* () {
      for (const text of texts) yield { type: "text_delta", stream: "output", text };
    })(),
    result: Promise.resolve({ status: "completed" }),
  }),
}) as unknown as AcpRuntime;
for (const terminalError of [
  cursorTerminalError,
  "Error: RetriableError: WritableIterable is closed",
  "Error: NonRetriableError: Provider Error Too many MCP tools are enabled for this model. Please disable some MCP servers and try again.",
]) {
  const cursorErrorResult = await createAcpLauncher({ runtimeFactory: () => cursorRuntimeEmitting(`\n\n${terminalError}`) })({
    run: { ...run, harness: AgentRunHarness.Cursor, model: cursorModel, effort: null },
    turnIntent: { kind: "fresh" },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  });
  assert.equal(cursorErrorResult.status, AgentRunStatus.Failed,
    `Cursor output ending in a harness error is not a completed task: ${terminalError}`);
  assert.equal(cursorErrorResult.error, terminalError);
  assert.equal(cursorErrorResult.resultText, `\n\n${terminalError}`,
    "the exact harness failure text remains available as bounded result evidence");
}
const cursorErrorRuntime = cursorRuntimeEmitting(`\n\n${cursorTerminalError}`);
// Chunks a live Grok turn streamed when asked to echo an error line: a completed answer.
const echoedError = await createAcpLauncher({
  runtimeFactory: () => cursorRuntimeEmitting("Error", ":", " Ret", "ri", "able", "Error", ":", " example"),
})({
  run: { ...run, harness: AgentRunHarness.Cursor, model: cursorModel, effort: null },
  turnIntent: { kind: "fresh" },
  signal: new AbortController().signal,
  onActivity: () => undefined,
});
assert.deepEqual(
  { status: echoedError.status, resultText: echoedError.resultText, error: echoedError.error },
  { status: AgentRunStatus.Completed, resultText: "Error: RetriableError: example", error: null },
  "a Cursor answer that quotes error text is not a harness failure",
);

// Owner ruling 2026-11-21: a Cursor run uses only Grok, whatever the Cursor account's default.
{
  const accountDefault = "claude-fable-5[thinking=true,context=300k,effort=high]";
  const grok47 = "grok-4.7[context=256k,reasoning_effort=high,fast=true]";
  const advertised = ["default[]", grok47, cursorModel, "composer-2.5[fast=true]", accountDefault];
  const launchCursor = async (model: string | null) => {
    let current = accountDefault;
    const turns: string[] = [];
    const identities: AgentRunActivityUpdate[] = [];
    const grokRuntime = {
      ensureSession: async () => handle,
      getStatus: async () => ({
        models: { currentModelId: current, availableModelIds: advertised },
        details: { configOptions: [] },
      }),
      setModel: async ({ model: selected }: { model: string }) => { current = selected; },
      startTurn: ({ text }: { text: string }) => {
        turns.push(text);
        return {
          promptStarted: Promise.resolve(),
          events: (async function* () {})(),
          result: Promise.resolve({ status: "completed" }),
        };
      },
    } as unknown as AcpRuntime;
    const launched = createAcpLauncher({ runtimeFactory: () => grokRuntime })({
      run: { ...run, harness: AgentRunHarness.Cursor, model, effort: null },
      turnIntent: { kind: "fresh" },
      signal: new AbortController().signal,
      onActivity: (update) => { if (update.harnessIdentity) identities.push(update); },
    });
    return { launched, turns, identities };
  };

  for (const [requested, expected] of [
    [null, grok47],
    ["grok-4.7", grok47],
    ["grok-4.6", cursorModel],
    [cursorModel, cursorModel],
  ] as const) {
    const { launched, turns, identities } = await launchCursor(requested);
    assert.equal((await launched).status, AgentRunStatus.Completed);
    assert.deepEqual(identities[0]?.harnessIdentity, { observed: true, model: expected },
      `Cursor --model ${requested ?? "(none)"} runs and records ${expected}`);
    assert.equal(turns.length, 1);
  }

  for (const requested of [accountDefault, "claude-fable-5", "composer-2.5[fast=true]", "grok-4"]) {
    const { launched, turns } = await launchCursor(requested);
    await assert.rejects(launched, /Cursor runs only Grok/, `Cursor refuses --model ${requested}`);
    assert.equal(turns.length, 0, "a refused Cursor model never starts the task");
  }
}

const cursorRecoveredRuntime = {
  ...cursorErrorRuntime,
  startTurn: () => ({
    promptStarted: Promise.resolve(),
    events: (async function* () {
      yield { type: "text_delta", stream: "output", text: `${cursorTerminalError}\nRecovered and completed successfully.` };
    })(),
    result: Promise.resolve({ status: "completed" }),
  }),
} as unknown as AcpRuntime;
const cursorRecoveredResult = await createAcpLauncher({ runtimeFactory: () => cursorRecoveredRuntime })({
  run: { ...run, harness: AgentRunHarness.Cursor, model: cursorModel, effort: null },
  turnIntent: { kind: "fresh" },
  signal: new AbortController().signal,
  onActivity: () => undefined,
});
assert.equal(cursorRecoveredResult.status, AgentRunStatus.Completed,
  "non-terminal retry text does not downgrade an otherwise valid completed turn");

const unadvertisedOptions: Array<{ key: string; value: string }> = [];
let unadvertisedTurns = 0;
const unadvertisedRuntime = {
  ensureSession: async () => handle,
  getStatus: async () => ({
    models: { currentModelId: run.model },
    details: { configOptions: [{
      id: "model", name: "Model", type: "select", currentValue: run.model,
      options: [{ value: run.model, name: "Model" }],
    }] },
  }),
  setConfigOption: async (option: { key: string; value: string }) => { unadvertisedOptions.push(option); },
  startTurn: () => {
    unadvertisedTurns += 1;
    return {
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result: Promise.resolve({ status: "completed" }),
    };
  },
} as unknown as AcpRuntime;
await assert.rejects(
  () => createAcpLauncher({ runtimeFactory: () => unadvertisedRuntime })({
    run,
    turnIntent: { kind: "fresh" },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  }),
  /ACP_SELECTION_SELECTOR_MISSING.*harness-resolved-model.*ultra/,
);
assert.deepEqual(unadvertisedOptions, [], "effort is not applied when the session does not advertise reasoning_effort");
assert.equal(unadvertisedTurns, 0, "a forced selection mismatch never starts the delegated task");

const backendOnlyRuntime = {
  ensureSession: async () => ({ backendSessionId: "backend-session", acpxRecordId: "backend-record" }),
  getStatus: async () => ({
    models: { currentModelId: "harness-resolved-model" },
    details: { configOptions: [] },
  }),
  startTurn: () => ({
    promptStarted: Promise.resolve(),
    events: (async function* () {})(),
    result: Promise.resolve({ status: "completed" }),
  }),
} as unknown as AcpRuntime;
const backendIdentity = await createAcpLauncher({ runtimeFactory: () => backendOnlyRuntime })({
  run: { ...run, effort: null },
  turnIntent: { kind: "fresh" },
  signal: new AbortController().signal,
  onActivity: () => undefined,
});
assert.equal(
  backendIdentity.childSessionId,
  "backend-session",
  "ACP backends without a separate native id still retain their persistent session identity",
);

let terminationChecks = 0;
let releases = 0;
let verifiedPids: readonly number[] | undefined;
const closeVerifiedRuntime = { ...runtime, close: async () => undefined } as unknown as AcpRuntime;
await createAcpLauncher({
  leasedRuntimeFactory: () => ({
    runtime: closeVerifiedRuntime,
    sessionStore: { load: async () => null } as never,
    leaseId: "lease-close-proof",
    release: () => { releases += 1; },
    processTreePids: async () => [701, 702],
    terminate: async (trackedPids) => { terminationChecks += 1; verifiedPids = trackedPids; return false; },
  }),
})({ run, turnIntent: { kind: "fresh" }, signal: new AbortController().signal, onActivity: () => undefined });
assert.equal(terminationChecks, 1, "normal runtime close independently verifies process-tree termination");
assert.deepEqual(verifiedPids, [701, 702], "normal close verifies the PID set captured before wrapper exit");
assert.equal(releases, 0, "failed close verification retains the process lease");

// A handled completed turn ends with acpx.close(), which persists an ordinary closed record.
// Resume must pass that exact record to ensureSession so acpx can reopen it, while invalid records
// still fail before ensureSession can accidentally turn the follow-up into a fresh session.
const resumeRun = {
  ...run,
  id: "resumed-run",
  harness: AgentRunHarness.Codex,
  task: "answer a follow-up",
  // A Grok id lets the Cursor identity cases below share this run.
  model: cursorModel,
  effort: null,
  childSessionId: "resumed-child",
  acpxRecordId: "completed-acpx-record",
  resumeOfRunId: "completed-run",
};
const resumeRecord = {
  acpxRecordId: "completed-acpx-record",
  acpSessionId: "backend-child",
  agentSessionId: "resumed-child",
  cwd: resumeRun.cwd,
  closed: true,
  closedAt: "2026-07-20T00:01:00.000Z",
  acpx: {},
};
let resumeEnsureInput: Record<string, unknown> | undefined;
const resumeTurnTexts: string[] = [];
const resumeRuntime = {
  ensureSession: async (input: Record<string, unknown>) => {
    resumeEnsureInput = input;
    return {
      sessionKey: "completed-acpx-record",
      agentSessionId: "resumed-child",
      backendSessionId: "backend-child",
      acpxRecordId: "completed-acpx-record",
    };
  },
  getStatus: async () => ({
    models: { currentModelId: resumeRun.model, availableModelIds: [resumeRun.model] },
    details: { configOptions: [] },
  }),
  startTurn: ({ text }: { text: string }) => {
    resumeTurnTexts.push(text);
    return {
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result: Promise.resolve({ status: "completed" }),
    };
  },
  close: async () => undefined,
} as unknown as AcpRuntime;
writeFileSync(instructionsPath, "Owner instructions before continuation.");
await createAcpLauncher({
  leasedRuntimeFactory: () => ({
    runtime: resumeRuntime,
    sessionStore: { load: async () => resumeRecord } as never,
    leaseId: "resume-lease",
    release: () => undefined,
    processTreePids: async () => [],
    terminate: async () => true,
  }),
})({
  run: resumeRun,
  turnIntent: {
    kind: "resume",
    childSessionId: "resumed-child",
    acpxRecordId: "completed-acpx-record",
  },
  signal: new AbortController().signal,
  onActivity: () => undefined,
});
assert.equal(resumeEnsureInput?.sessionKey, "completed-acpx-record", "resume reuses the exact acpx record id");
assert.equal(resumeEnsureInput?.resumeSessionId, "backend-child", "resume loads the record's exact ACP session id");
assert.equal(resumeRecord.closed, true, "Resume accepts the ordinary record state persisted by acpx.close()");
assert.ok(resumeTurnTexts[0]?.startsWith("answer a follow-up\n\nOwner instructions before continuation.\n\n"),
  "a resumed task includes the current owner instructions");
assert.equal(resumeRun.task, "answer a follow-up", "resume keeps the original task unchanged");

const identityCases = [
  {
    harness: AgentRunHarness.ClaudeCode,
    recordId: "claude-record",
    acpSessionId: "claude-acp-session",
    agentSessionId: undefined,
    childSessionId: "claude-acp-session",
  },
  {
    harness: AgentRunHarness.Codex,
    recordId: "codex-record",
    acpSessionId: "codex-acp-session",
    agentSessionId: "codex-native-session",
    childSessionId: "codex-native-session",
  },
  {
    harness: AgentRunHarness.Cursor,
    recordId: "cursor-record",
    acpSessionId: "cursor-acp-session",
    agentSessionId: "cursor-native-session",
    childSessionId: "cursor-native-session",
  },
] as const;
for (const identityCase of identityCases) {
  const instructions = `${identityCase.harness} owner instructions edited before resume.`;
  writeFileSync(instructionsPath, instructions);
  const record = {
    ...resumeRecord,
    acpxRecordId: identityCase.recordId,
    acpSessionId: identityCase.acpSessionId,
    ...(identityCase.agentSessionId ? { agentSessionId: identityCase.agentSessionId } : { agentSessionId: undefined }),
  };
  let ensureInput: Record<string, unknown> | undefined;
  const exactRuntime = {
    ...resumeRuntime,
    ensureSession: async (input: Record<string, unknown>) => {
      ensureInput = input;
      return {
        sessionKey: identityCase.recordId,
        acpxRecordId: identityCase.recordId,
        backendSessionId: identityCase.acpSessionId,
        ...(identityCase.agentSessionId ? { agentSessionId: identityCase.agentSessionId } : {}),
      };
    },
  } as unknown as AcpRuntime;
  await createAcpLauncher({
    leasedRuntimeFactory: () => ({
      runtime: exactRuntime,
      sessionStore: { load: async () => record } as never,
      leaseId: `${identityCase.harness}-identity-lease`,
      release: () => undefined,
      processTreePids: async () => [],
      terminate: async () => true,
    }),
  })({
    run: {
      ...resumeRun,
      harness: identityCase.harness,
      childSessionId: identityCase.childSessionId,
      acpxRecordId: identityCase.recordId,
    },
    turnIntent: {
      kind: "resume",
      childSessionId: identityCase.childSessionId,
      acpxRecordId: identityCase.recordId,
    },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  });
  assert.equal(ensureInput?.sessionKey, identityCase.recordId, `${identityCase.harness} reuses its acpx record`);
  assert.equal(
    ensureInput?.resumeSessionId,
    identityCase.acpSessionId,
    `${identityCase.harness} resumes through the record's ACP session identity`,
  );
  assert.ok(resumeTurnTexts.at(-1)?.startsWith(`answer a follow-up\n\n${instructions}\n\n`),
    `${identityCase.harness} resume receives instructions edited between turns`);
  assert.equal(resumeRun.task, "answer a follow-up", "owner instructions do not mutate the resumed task");
}
rmSync(instructionsPath);

// A handled failed turn reaches the same acpx.close() cleanup. Retry must load that normally closed
// source record under its new run id without weakening either level of identity proof.
for (const identityCase of identityCases) {
  const instructions = `${identityCase.harness} owner instructions edited before retry.`;
  writeFileSync(instructionsPath, instructions);
  const record = {
    ...resumeRecord,
    acpxRecordId: identityCase.recordId,
    acpSessionId: identityCase.acpSessionId,
    ...(identityCase.agentSessionId ? { agentSessionId: identityCase.agentSessionId } : { agentSessionId: undefined }),
  };
  const failedRun = {
    ...resumeRun,
    id: `${identityCase.harness}-failed-turn`,
    harness: identityCase.harness,
    status: AgentRunStatus.Failed,
    childSessionId: identityCase.childSessionId,
    acpxRecordId: identityCase.recordId,
    error: "handled turn failed after loading the exact session",
  };
  const retryRun = {
    ...failedRun,
    id: `${identityCase.harness}-retry-failed-turn`,
    status: AgentRunStatus.Running,
    error: null,
    retryOfRunId: failedRun.id,
    resumeOfRunId: null,
  };
  let retryEnsureInput: Record<string, unknown> | undefined;
  let retryTurnCalls = 0;
  let retryTurnText: string | undefined;
  const retryRuntime = {
    ...resumeRuntime,
    ensureSession: async (input: Record<string, unknown>) => {
      retryEnsureInput = input;
      return {
        sessionKey: retryRun.id,
        acpxRecordId: retryRun.id,
        backendSessionId: identityCase.acpSessionId,
        ...(identityCase.agentSessionId ? { agentSessionId: identityCase.agentSessionId } : {}),
      };
    },
    startTurn: ({ text }: { text: string }) => {
      retryTurnCalls += 1;
      retryTurnText = text;
      return {
        promptStarted: Promise.resolve(),
        events: (async function* () {})(),
        result: Promise.resolve({ status: "completed" }),
      };
    },
  } as unknown as AcpRuntime;
  await createAcpLauncher({
    leasedRuntimeFactory: () => ({
      runtime: retryRuntime,
      sessionStore: { load: async (id: string) => id === identityCase.recordId ? record : undefined } as never,
      leaseId: `${identityCase.harness}-retry-identity-lease`,
      release: () => undefined,
      processTreePids: async () => [],
      terminate: async () => true,
    }),
  })({
    run: retryRun,
    turnIntent: {
      kind: "retry",
      childSessionId: identityCase.childSessionId,
      acpxRecordId: identityCase.recordId,
    },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  });
  assert.equal(retryEnsureInput?.sessionKey, retryRun.id, "retry creates its own acpx record");
  assert.equal(
    retryEnsureInput?.resumeSessionId,
    identityCase.acpSessionId,
    `${identityCase.harness} retry loads the ACP identity proven by the failed turn's record`,
  );
  assert.equal(record.closed, true, `${identityCase.harness} fixture matches acpx.close() persistence`);
  assert.equal(retryTurnCalls, 1, `${identityCase.harness} Retry runs after an ordinarily closed failed turn`);
  assert.ok(retryTurnText?.startsWith(`answer a follow-up\n\n${instructions}\n\n`),
    `${identityCase.harness} retry receives instructions edited between turns`);
  assert.equal(failedRun.task, "answer a follow-up", "retry keeps the failed run's original task unchanged");
  assert.equal(retryRun.task, "answer a follow-up", "owner instructions do not mutate the retry task");

  const freshRetryRuntime = {
    ...retryRuntime,
    ensureSession: async () => ({
      sessionKey: retryRun.id,
      acpxRecordId: retryRun.id,
      backendSessionId: "fresh-backend-session",
      ...(identityCase.agentSessionId ? { agentSessionId: "fresh-native-session" } : {}),
    }),
    startTurn: () => {
      retryTurnCalls += 1;
      return {
        promptStarted: Promise.resolve(),
        events: (async function* () {})(),
        result: Promise.resolve({ status: "completed" }),
      };
    },
  } as unknown as AcpRuntime;
  await assert.rejects(
    () => createAcpLauncher({
      leasedRuntimeFactory: () => ({
        runtime: freshRetryRuntime,
        sessionStore: { load: async (id: string) => id === identityCase.recordId ? record : undefined } as never,
        leaseId: `${identityCase.harness}-retry-fallback-lease`,
        release: () => undefined,
        processTreePids: async () => [],
        terminate: async () => true,
      }),
    })({
      run: retryRun,
      turnIntent: {
        kind: "retry",
        childSessionId: identityCase.childSessionId,
        acpxRecordId: identityCase.recordId,
      },
      signal: new AbortController().signal,
      onActivity: () => undefined,
    }),
    /ACP retry failed.*(?:identity mismatch|fresh session)/i,
    `${identityCase.harness} Retry refuses a fresh fallback after a failed turn`,
  );
  assert.equal(retryTurnCalls, 1, "a rejected Retry fallback never receives a turn");
}
rmSync(instructionsPath);

let legacyRetryTurnCalls = 0;
await createAcpLauncher({
  leasedRuntimeFactory: () => ({
    runtime: {
      ...resumeRuntime,
      ensureSession: async () => ({
        sessionKey: "legacy-child-only-retry",
        acpxRecordId: "legacy-child-only-retry",
        backendSessionId: "legacy-child-identity",
      }),
      startTurn: () => {
        legacyRetryTurnCalls += 1;
        return {
          promptStarted: Promise.resolve(),
          events: (async function* () {})(),
          result: Promise.resolve({ status: "completed" }),
        };
      },
    } as unknown as AcpRuntime,
    sessionStore: { load: async () => undefined } as never,
    leaseId: "legacy-child-only-retry-lease",
    release: () => undefined,
    processTreePids: async () => [],
    terminate: async () => true,
  }),
})({
  run: {
    ...resumeRun,
    id: "legacy-child-only-retry",
    status: AgentRunStatus.Running,
    childSessionId: "legacy-child-identity",
    acpxRecordId: null,
    retryOfRunId: "legacy-failure",
    resumeOfRunId: null,
  },
  turnIntent: { kind: "retry", childSessionId: "legacy-child-identity" },
  signal: new AbortController().signal,
  onActivity: () => undefined,
});
assert.equal(legacyRetryTurnCalls, 1, "legacy retry remains available from its sole durable child identity");

let fallbackTurnCalls = 0;
const freshFallbackRuntime = {
  ...resumeRuntime,
  ensureSession: async () => ({
    sessionKey: "completed-acpx-record",
    acpxRecordId: "completed-acpx-record",
    backendSessionId: "fresh-backend-session",
    agentSessionId: "fresh-child-session",
  }),
  startTurn: () => {
    fallbackTurnCalls += 1;
    return {
      promptStarted: Promise.resolve(),
      events: (async function* () {})(),
      result: Promise.resolve({ status: "completed" }),
    };
  },
} as unknown as AcpRuntime;
await assert.rejects(
  () => createAcpLauncher({
    leasedRuntimeFactory: () => ({
      runtime: freshFallbackRuntime,
      sessionStore: { load: async () => resumeRecord } as never,
      leaseId: "resume-fresh-fallback",
      release: () => undefined,
      processTreePids: async () => [],
      terminate: async () => true,
    }),
  })({
    run: resumeRun,
    turnIntent: {
      kind: "resume",
      childSessionId: "resumed-child",
      acpxRecordId: "completed-acpx-record",
    },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  }),
  /ACP resume failed for codex session .*?(?:identity mismatch|fresh session)/i,
  "a valid pre-check cannot authorize a fresh handle returned by ensureSession",
);
assert.equal(fallbackTurnCalls, 0, "a fresh fallback never receives the follow-up turn");

await assert.rejects(
  () => createAcpLauncher({
    leasedRuntimeFactory: () => ({
      runtime: {
        ...resumeRuntime,
        startTurn: () => { throw new Error("ordinary failure after validated resume identity"); },
      } as unknown as AcpRuntime,
      sessionStore: { load: async () => resumeRecord } as never,
      leaseId: "resume-turn-failure",
      release: () => undefined,
      processTreePids: async () => [],
      terminate: async () => true,
    }),
  })({
    run: resumeRun,
    turnIntent: {
      kind: "resume",
      childSessionId: "resumed-child",
      acpxRecordId: "completed-acpx-record",
    },
    signal: new AbortController().signal,
    onActivity: () => undefined,
  }),
  (error: unknown) => error instanceof Error
    && error.message.includes("ACP turn failed for codex run resumed-run")
    && error.message.includes("ordinary failure after validated resume identity")
    && !error.message.includes("ACP resume failed"),
  "a post-identity turn failure is not misclassified as a Resume load failure",
);

for (const [label, record, expected] of [
  ["missing", undefined, /session record not found.*refusing to create a fresh session/i],
  ["mismatched", { ...resumeRecord, agentSessionId: "some-other-child" }, /identity mismatch/i],
  ["missing-acp-identity", { ...resumeRecord, acpSessionId: "" }, /no ACP session identity/i],
  ["reset-marked", { ...resumeRecord, acpx: { reset_on_next_ensure: true } }, /reset-marked/i],
] as const) {
  let ensureCalls = 0;
  const invalidRuntime = {
    ...resumeRuntime,
    ensureSession: async () => { ensureCalls += 1; return {}; },
  } as unknown as AcpRuntime;
  await assert.rejects(
    () => createAcpLauncher({
      leasedRuntimeFactory: () => ({
        runtime: invalidRuntime,
        sessionStore: { load: async () => record } as never,
        leaseId: `resume-${label}`,
        release: () => undefined,
        processTreePids: async () => [],
        terminate: async () => true,
      }),
    })({
      run: resumeRun,
      turnIntent: {
        kind: "resume",
        childSessionId: "resumed-child",
        acpxRecordId: "completed-acpx-record",
      },
      signal: new AbortController().signal,
      onActivity: () => undefined,
    }),
    expected,
  );
  assert.equal(ensureCalls, 0, `${label} resume cannot fall through to fresh-session creation`);
}

process.stdout.write("ok — ACP launcher maps native/backend identity, outcome, and bounded output\n");

for (const outcome of ["submitted", "cancelled-while-connecting"] as const) {
  const controller = new AbortController();
  const updates: AgentRunActivityUpdate[] = [];
  let started!: () => void;
  const connecting = new Promise<void>((resolve) => { started = resolve; });
  let submit!: () => void;
  let rejectSubmission!: (error: Error) => void;
  const promptStarted = new Promise<void>((resolve, reject) => { submit = resolve; rejectSubmission = reject; });
  void promptStarted.catch(() => {});
  const connectingRuntime = {
    ...runtime,
    startTurn: ({ signal }: { signal: AbortSignal }) => {
      assert.equal(signal.aborted, false, "turn starts connecting before cancellation");
      const result = promptStarted.then(() => ({ status: "completed" }), () => ({ status: "cancelled" }));
      started();
      return { promptStarted, result, events: (async function* () { await result; yield* []; })() };
    },
  } as unknown as AcpRuntime;
  const launched = createAcpLauncher({ runtimeFactory: () => connectingRuntime })({
    run, turnIntent: { kind: "fresh" }, signal: controller.signal,
    onActivity: (update) => updates.push(update),
  });
  await connecting;
  assert.equal(updates.some((update) => update.promptSubmitted), false, "connecting does not confirm submission");
  if (outcome === "submitted") {
    submit();
  } else {
    controller.abort();
    rejectSubmission(new Error("ACP turn cancelled before prompt submission."));
  }
  assert.equal((await launched).status, outcome === "submitted" ? AgentRunStatus.Completed : AgentRunStatus.Cancelled);
  assert.equal(updates.filter((update) => update.promptSubmitted === true).length, outcome === "submitted" ? 1 : 0,
    "only resolved promptStarted confirms submission; cancellation during connection does not");
}
process.stdout.write("ok - prompt submission follows resolution; cancellation while connecting remains unsubmitted\n");
