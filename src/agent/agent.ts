// Owner Operator — shared agent core. One place builds the opinionated session (our
// prompt, skills, settings-driven model); frontends (CLI + pi interactive) run it.
// pi is the engine.

import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { CredentialStore } from "@earendil-works/pi-ai";
import {
  AgentToolId,
  ensureOwnerOperatorWorkspace,
  isOnboarded,
  ownerOperatorPaths,
  type ScheduleExecutionResult,
  type ScheduledPromptRunRequest,
} from "@owner-operator/core";
import { resolveRepo } from "../../packages/core/src/session-cwd.mjs";
import { createAgentRunDeliveryExtension } from "../agent-runs/agent-run-delivery-extension";
import { repoRoot } from "../shared/repo-root";
import { createPrivacyToolGuardExtension } from "./privacy-tools";
import {
  configurePermissionSystemEnvironment,
  createPermissionSettingsExtension,
  permissionSystemExtensionPath,
} from "./permission-settings";
import { ownerOperatorResourceLoaderOptions } from "./skills";
import { configuredOwnerOperatorTools, ownerOperatorCustomTools } from "./tools";
import { createOwnerOperatorToolDisplayExtension } from "./tool-display";
import { callerSessionId } from "../shared/caller-session";
import { helpTree } from "../cli/help";
import { schemaReference } from "../state/schema-docs";
import type { ChatTurnOutcome, RecordedChatTurn } from "../gateway/server";

export { repoRoot };
export {
  configuredOwnerOperatorTools,
  ownerOperatorCustomTools,
  ownerOperatorTools,
} from "./tools";

export interface OwnerOperatorSession {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  modelLabel: string;
  toolNames: readonly string[];
}

export interface OwnerOperatorSessionOptions {
  ephemeral?: boolean;
  sessionManager?: SessionManager;
  cwd?: string;
  callerSessionId?: string;
  toolsAllow?: readonly AgentToolId[];
  credentials?: CredentialStore;
  piServices?: OwnerOperatorPiServices;
}

export interface OwnerOperatorPiServices {
  paths: ReturnType<typeof ownerOperatorPaths>;
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
}

export async function bindOwnerOperatorSessionExtensions(
  session: OwnerOperatorSession["session"],
): Promise<void> {
  await session.bindExtensions({});
  await session.waitForIdle();
}

export function evalSettingsOverrides(
  env: NodeJS.ProcessEnv,
): Parameters<SettingsManager["applyOverrides"]>[0] {
  const transport = env.OO_EVAL_TRANSPORT?.trim();
  const defaultProvider = env.OO_EVAL_DEFAULT_PROVIDER?.trim();
  const defaultModel = env.OO_EVAL_DEFAULT_MODEL?.trim();
  const defaultThinkingLevel = env.OO_EVAL_DEFAULT_THINKING?.trim() as
    | Parameters<SettingsManager["applyOverrides"]>[0]["defaultThinkingLevel"]
    | undefined;
  if (!transport && !defaultProvider && !defaultModel && !defaultThinkingLevel) return {};
  if (env.OO_EVAL_READ_ONLY !== "1") {
    throw new Error("OO_EVAL settings overrides are restricted to the read-only eval harness");
  }
  if (transport && transport !== "sse") {
    throw new Error(`Unsupported eval transport: ${transport}; expected sse`);
  }
  if (Boolean(defaultProvider) !== Boolean(defaultModel)) {
    throw new Error("OO_EVAL_DEFAULT_PROVIDER and OO_EVAL_DEFAULT_MODEL must be set together");
  }
  return {
    ...(transport ? { transport: "sse" as const } : {}),
    ...(defaultProvider && defaultModel ? { defaultProvider, defaultModel } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  };
}

const GENERATED_SECTIONS: ReadonlyArray<readonly [marker: string, render: () => string]> = [
  ["<!-- generated: oo help tree -->", helpTree],
  ["<!-- generated: state schema -->", schemaReference],
];

// The opinionated agent config, shared by every frontend so they can't drift: one prompt,
// one set of custom tools, one allowlist. The prompt embeds every `oo` help page and the state
// schema verbatim, generated from the same sources the CLI and `oo db describe` serve.
export function ownerOperatorPrompt(): string {
  let prompt = readFileSync(join(repoRoot, "src", "prompts", "owner-operator.md"), "utf8");
  for (const [marker, render] of GENERATED_SECTIONS) {
    const [before, ...after] = prompt.split(marker);
    if (after.length !== 1) throw new Error(`owner-operator.md must contain ${marker} exactly once`);
    prompt = `${before}${render().trimEnd()}${after[0]}`;
  }
  return prompt;
}

export async function ownerOperatorPiServices(
  ooHome?: string,
  credentials?: CredentialStore,
): Promise<OwnerOperatorPiServices> {
  const paths = ensureOwnerOperatorWorkspace(ooHome);
  return {
    paths,
    modelRuntime: await ModelRuntime.create({
      ...(credentials ? { credentials } : { authPath: paths.piAuth }),
      modelsPath: paths.piModels,
    }),
    settingsManager: SettingsManager.create(paths.workspace, paths.piAgentDir, { projectTrusted: false }),
  };
}

// Every owner chat is saved (and labeled with its surface) like any other oo thread;
// `ephemeral` is the opt-out for tests that shouldn't leave files in OO_HOME.
export async function createOwnerOperatorSession(
  surface: OoSurface = "chat",
  opts: OwnerOperatorSessionOptions = {},
): Promise<OwnerOperatorSession> {
  // Eval-only: OO_EVAL_BASELINE_PROMPT swaps the Operator for a naive session-search agent
  // — same binary, same model, same trace — so the eval's controlled arm differs from OO
  // by exactly its prompt. Product runs never set it.
  const baselinePrompt = process.env.OO_EVAL_BASELINE_PROMPT;
  const evalReadOnly = process.env.OO_EVAL_READ_ONLY === "1";
  const prompt = baselinePrompt ? readFileSync(baselinePrompt, "utf8") : ownerOperatorPrompt();
  const { modelRuntime, paths, settingsManager } = opts.piServices
    ?? await ownerOperatorPiServices(undefined, opts.credentials);
  configurePermissionSystemEnvironment(paths);
  const configuredTools = configuredOwnerOperatorTools(paths.home);
  // The read-only eval arm reads state through `oo` from bash; its grader forbids mutating verbs.
  const customTools = baselinePrompt || evalReadOnly ? [] : ownerOperatorCustomTools;
  const tools = baselinePrompt
    ? ["read", "bash"]
    : opts.toolsAllow
      ? opts.toolsAllow.filter((tool) => configuredTools.includes(tool))
      : evalReadOnly
        ? [AgentToolId.Bash, AgentToolId.Read]
        : [...configuredTools];
  const enabledToolNames = new Set<string>(tools);
  const enabledCustomTools = customTools.filter((tool) => enabledToolNames.has(tool.name));
  const cwd = opts.cwd ?? ownerOperatorTaskCwd();
  let deliveryStartupError: { value: unknown } | undefined;
  const deliveryExtension = surface === "chat"
    ? createAgentRunDeliveryExtension({
        onUnavailable: (error) => { deliveryStartupError = { value: error }; },
      })
    : undefined;

  settingsManager.applyOverrides(evalSettingsOverrides(process.env));
  const ownerOperatorToolDisplayExtension = await createOwnerOperatorToolDisplayExtension(
    paths.piAgentDir,
    enabledCustomTools,
  );

  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: paths.piAgentDir,
    settingsManager,
    ...ownerOperatorResourceLoaderOptions(),
    systemPromptOverride: () => prompt,
    appendSystemPromptOverride: () => [],
    additionalExtensionPaths: [permissionSystemExtensionPath()],
    extensionFactories: [
      {
        name: "owner-operator-tool-display",
        factory: ownerOperatorToolDisplayExtension,
      },
      {
        name: "owner-operator-privacy-guard",
        factory: createPrivacyToolGuardExtension({
          callerSessionId: opts.callerSessionId,
          restrictedTools: opts.toolsAllow !== undefined || evalReadOnly || Boolean(baselinePrompt),
        }),
      },
      {
        name: "owner-operator-permission-settings",
        factory: createPermissionSettingsExtension({ ooHome: paths.home }),
      },
      ...(deliveryExtension ? [{
        name: "owner-operator-agent-run-delivery",
        factory: deliveryExtension,
      }] : []),
    ],
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir: paths.piAgentDir,
    resourceLoader: loader,
    settingsManager,
    sessionManager: opts.sessionManager ?? (opts.ephemeral ? SessionManager.inMemory(cwd) : createOoSession(ooProvenance(surface))),
    modelRuntime,
    tools,
  });

  // A raw createAgentSession does not emit the extension lifecycle. Bind non-test sessions
  // so extension lifecycle hooks are active, then pair with shutdown before dispose.
  if (!opts.ephemeral) {
    await bindOwnerOperatorSessionExtensions(session);
    if (deliveryStartupError) {
      await shutdownSessionExtensions(session);
      session.dispose();
      const cause = deliveryStartupError.value;
      throw new Error(
        `Delegated-run completion delivery is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  const configuredModel = [settingsManager.getDefaultProvider(), settingsManager.getDefaultModel()]
    .filter(Boolean)
    .join("/");
  const modelLabel = session.model
    ? `${session.model.provider}/${session.model.id}`
    : configuredModel || "model unavailable";
  return { session, modelLabel, toolNames: tools };
}

/** Pi modes emit extension teardown on quit; raw-session surfaces must do it before dispose. */
export async function shutdownSessionExtensions(session: OwnerOperatorSession["session"]): Promise<void> {
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } catch {
    // best-effort: never let extension teardown block exit
  }
}

// ---- Where oo's own threads live, and how they're labeled ----------------------
// EVERY oo session persists under oo's OWN home, NEVER pi's default ~/.pi/agent/sessions.
// The monitor scans this product-owned store independently from authorized external Pi history.
// This module owns the save-location policy: callers build managers through the helpers below,
// which bake the dir in instead of naming it themselves (pi silently falls back to its own dir
// when a manager isn't given one). Same OO_HOME base as the durable state database. Product threads
// use one stable identity cwd; isolated eval threads use their sandbox cwd consistently for
// create/list/resume. Tool execution is separate: it defaults to the caller's cwd.
//
// Every invocation stamps an `oo-provenance` custom entry (never sent to the LLM): WHICH
// surface, owner vs agent origin, the caller's cwd + repo, and — the audit trail — the
// calling coding session's id when the caller identifies itself (`--from-session` or
// OO_FROM_SESSION in the env). A resumed thread accrues one
// stamp per invocation, so "who touched this thread, from where" is greppable later.
const ooHome = (): string => process.env.OO_HOME ?? join(homedir(), ".owner-operator");
export const ooSessionsDir = (): string => join(ooHome(), "sessions");

export type OoSurface = "chat" | "interactive" | "schedule" | "widget";
export interface OoProvenance {
  surface: OoSurface;
  origin: "owner" | "agent" | "scheduler";
  callerCwd: string; // where the process was invoked from (the launcher doesn't cd)
  callerRepo: string; // basename of the caller's git repo, or of the cwd outside one
  fromSession?: string; // audit: the coding session that called us, when it says so
  ppid: number; // best-effort process audit (an agent shelling out shows as its shell)
  schedule?: {
    jobId: string;
    runId: string;
    jobName: string;
    trigger: string;
  };
}

function callerLocation(cwd: string, root = cwd): Pick<OoProvenance, "callerCwd" | "callerRepo"> {
  return { callerCwd: cwd, callerRepo: resolveRepo(root) ?? cwd };
}

export function ooProvenance(surface: OoSurface, fromSession?: string): OoProvenance {
  const cwd = process.cwd();
  const git = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const callerSession = callerSessionId(fromSession);
  return {
    surface,
    origin: callerSession ? "agent" : "owner",
    ...callerLocation(cwd, (git.status === 0 && git.stdout.trim()) || cwd),
    fromSession: callerSession,
    ppid: process.ppid,
  };
}

export function stampProvenance(sm: SessionManager, p: OoProvenance): void {
  sm.appendCustomEntry("oo-provenance", p);
  if (!sm.getSessionName()) sm.appendSessionInfo(`${p.surface}${p.fromSession ? ` ← ${p.fromSession}` : ""} @ ${p.callerRepo}`);
}

/** A fresh oo thread, stamped with its surface + caller provenance. */
export function createOoSession(provenance: OoProvenance): SessionManager {
  const sm = SessionManager.create(sessionIdentityCwd(), ooSessionsDir());
  stampProvenance(sm, provenance);
  return sm;
}

/** Task tools operate where `oo` was invoked; evals override this with their isolated sandbox. */
export function ownerOperatorTaskCwd(): string {
  return process.env.OO_EVAL_CWD || process.cwd();
}

/** Keep OO thread lookup stable across caller directories; evals remain sandbox-scoped. */
export function sessionIdentityCwd(): string {
  return process.env.OO_EVAL_CWD || repoRoot;
}

/** Pi derives empty /new and /fork headers from the execution runtime. Replace that manager before
 * first persistence so OO keeps stable lookup identity separate from execution cwd. */
export function normalizeEmptyOoReplacementSession(
  sm: SessionManager,
  provenance: OoProvenance,
): SessionManager {
  const header = sm.getHeader();
  const normalized = SessionManager.create(sessionIdentityCwd(), ooSessionsDir(), {
    id: sm.getSessionId(),
    ...(header?.parentSession ? { parentSession: header.parentSession } : {}),
  });
  stampProvenance(normalized, provenance);
  return normalized;
}
/** Resume the most recent oo thread (or a fresh one if none); each resume re-stamps. */
export function continueOoSession(provenance: OoProvenance): SessionManager {
  const sm = SessionManager.continueRecent(sessionIdentityCwd(), ooSessionsDir());
  stampProvenance(sm, provenance);
  return sm;
}
/** List oo threads — for resolving a `--session <id>` reference. */
export const listOoSessions = () => SessionManager.list(sessionIdentityCwd(), ooSessionsDir());
/** Open a specific oo thread file (re-stamped by the caller), keeping oo's dir for /new or /fork. */
export function openOoSession(path: string, provenance: OoProvenance): SessionManager {
  const sm = SessionManager.open(path, ooSessionsDir());
  stampProvenance(sm, provenance);
  return sm;
}

export function lastAssistantText(session: OwnerOperatorSession["session"]): string {
  const msgs: any[] = (session as any).state?.messages ?? [];
  return messageText([...msgs].reverse().find((x) => x.role === "assistant"));
}

function messageText(m: any): string {
  const c = m?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("");
  return m?.text ?? "";
}

export function lastAssistantError(session: OwnerOperatorSession["session"]): string | null {
  const msgs: any[] = (session as any).state?.messages ?? [];
  const message = [...msgs].reverse().find((item) => item.role === "assistant");
  if (message?.stopReason !== "error") return null;
  return typeof message.errorMessage === "string" && message.errorMessage.trim()
    ? message.errorMessage.trim()
    : "model turn stopped with an error";
}

// A widget chat turn is bracketed in its transcript by these entries. The start is on disk before
// the send is acknowledged and carries the question, so a turn the daemon no longer holds (it
// restarted, or the turn failed before Pi wrote a message) still reads back; one with no end entry
// was cut off and reads as interrupted.
const CHAT_TURN_START = "oo-chat-turn";
const CHAT_TURN_END = "oo-chat-turn-end";

export interface WidgetChatTurnRequest {
  chatId: string;
  turnId: string;
  sendId?: string;
  prompt: string;
  /** Aborted with the turn's end state: "stopped" by the owner, "interrupted" by shutdown. */
  signal: AbortSignal;
  /** Reply text as it streams; `message` counts the turn's assistant messages from 0. */
  onText(message: number, delta: string): void;
}

/** Builds the Operator session for a chat's session manager; tests swap in a faux model. */
export type WidgetSessionOpener = (sessionManager: SessionManager, cwd: string) => Promise<OwnerOperatorSession["session"]>;

/** The chat's task directory: its selected worktree, or `fallbackCwd`; throws when the selection is unavailable. */
export type WidgetCwdResolver = (chatId: string, fallbackCwd: string) => Promise<string>;

const openWidgetSession: WidgetSessionOpener = async (sessionManager, cwd) => {
  if (!isOnboarded()) throw new Error("Owner Operator setup required; run `oo` interactively.");
  return (await createOwnerOperatorSession("widget", { cwd, sessionManager })).session;
};

export interface SavedWidgetChat {
  path: string;
  /** The conversation the next turn continues: the session's active branch. */
  history: RecordedChatTurn[];
  /** Every bracketed turn on any branch, for lookups by turn or send id. */
  turns: RecordedChatTurn[];
}

/** A saved widget chat, "foreign" when the session id belongs to a thread begun elsewhere, or
 * undefined when no session has the id. */
export function readWidgetChat(chatId: string): SavedWidgetChat | "foreign" | undefined {
  const path = findOoSession(chatId);
  if (!path) return undefined;
  const sessionManager = SessionManager.open(path, ooSessionsDir());
  if (creationSurface(sessionManager) !== "widget") return "foreign";
  const turns = chatTurns(sessionManager.getEntries()).filter((turn) => turn.turnId !== null);
  const ended = new Set(turns.filter((turn) => turn.state !== "interrupted").map((turn) => turn.turnId));
  return {
    path,
    // A turn whose end lies on another branch was edited away from here; what this branch holds
    // is its own exchange.
    history: chatTurns(sessionManager.getBranch()).map((turn) =>
      turn.state === "interrupted" && ended.has(turn.turnId)
        ? { turnId: null, question: turn.question, answer: turn.answer, state: "completed" as const,
          ...(turn.replyAt ? { replyAt: turn.replyAt } : {}) }
        : turn),
    turns,
  };
}

/** The exact session id anywhere in the product store. Pi's findById also matches the header cwd,
 * which is the checkout's path and changes with every pinned runtime install. */
function findOoSession(id: string): string | undefined {
  const dir = ooSessionsDir();
  let files: string[];
  try { files = readdirSync(dir).filter((file) => file.endsWith(".jsonl")); } catch { return undefined; }
  const named = files.filter((file) => file.endsWith(`_${id}.jsonl`));
  for (const file of [...named, ...files.filter((file) => !named.includes(file))]) {
    const path = join(dir, file);
    if (sessionHeaderId(path) === id) return path;
  }
  return undefined;
}

function sessionHeaderId(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const line = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").split("\n", 1)[0];
    const header = JSON.parse(line ?? "") as { type?: string; id?: string };
    return header.type === "session" ? header.id : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The scanner's creation-surface rule (scan-active-transcripts.mjs): the first provenance stamp,
 * when no message precedes it and a fork did not copy it from its parent. */
function creationSurface(sessionManager: SessionManager): string | null {
  const header = sessionManager.getHeader();
  const forkedAt = header?.parentSession ? Date.parse(header.timestamp) : -Infinity;
  for (const entry of sessionManager.getEntries()) {
    if (entry.type === "message") return null;
    if (entry.type === "custom" && entry.customType === "oo-provenance") {
      const surface = (entry.data as { surface?: unknown } | undefined)?.surface;
      return Date.parse(entry.timestamp) >= forkedAt && typeof surface === "string" ? surface : null;
    }
  }
  return null;
}

/** Questions asked before turns were bracketed read as completed turns with no id. */
function chatTurns(entries: SessionEntry[]): RecordedChatTurn[] {
  type Data = { turnId?: string; sendId?: string; question?: string; state?: ChatTurnOutcome["state"]; error?: string };
  const data = (entry: SessionEntry, type: string): Data | undefined =>
    entry.type === "custom" && entry.customType === type ? (entry.data ?? {}) as Data : undefined;
  const turns: RecordedChatTurn[] = [];
  let open: RecordedChatTurn | undefined;
  let asked = false;
  for (const entry of entries) {
    const start = data(entry, CHAT_TURN_START);
    const end = data(entry, CHAT_TURN_END);
    if (start?.turnId) {
      open = {
        turnId: start.turnId,
        ...(start.sendId ? { sendId: start.sendId } : {}),
        question: start.question ?? "",
        answer: "",
        state: "interrupted",
      };
      asked = false;
      turns.push(open);
    } else if (end?.state) {
      const turn = [...turns].reverse().find((candidate) => candidate.turnId === end.turnId);
      if (turn) {
        turn.state = end.state;
        if (end.error) turn.error = end.error;
        if (isFailedEnd(end.state)) turn.replyAt = new Date(entry.timestamp).toISOString();
      }
      if (open === turn) open = undefined;
    } else if (entry.type === "message" && entry.message.role === "user") {
      if (open && !asked) {
        asked = true;
        open.question = messageText(entry.message) || open.question;
      } else {
        open = undefined;
        turns.push({ turnId: null, question: messageText(entry.message), answer: "", state: "completed" });
      }
    } else if (entry.type === "message" && entry.message.role === "assistant" && turns.length) {
      const turn = turns.at(-1)!;
      turn.answer = messageText(entry.message);
      turn.replyAt = widgetReplyAt(entry);
      if (!turn.replyAt) delete turn.replyAt;
    }
  }
  return turns;
}

/** Owner Operator failed to answer. That waits on the owner from the moment the turn ended, as a
 * reply does from its own; a turn the owner stopped does not. */
function isFailedEnd(state: ChatTurnOutcome["state"]): boolean {
  return state === "error" || state === "interrupted";
}

// The session monitor uses the transcript entry timestamp for the same final, nonempty reply.
function widgetReplyAt(entry: SessionEntry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "assistant"
    || entry.message.stopReason === "toolUse" || !messageText(entry.message).trim()) return undefined;
  const time = Date.parse(entry.timestamp);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** Writes a turn's start to the chat's transcript, creating the chat when `path` is undefined, and
 * returns the session manager the turn runs on. Pi writes a new session file only with its first
 * message, so a new chat is written here first and reopened. */
export function beginWidgetChatTurn(
  chatId: string,
  path: string | undefined,
  turn: { turnId: string; sendId?: string; question: string },
): SessionManager {
  const { workspace } = ensureOwnerOperatorWorkspace();
  const provenance: OoProvenance = {
    surface: "widget",
    origin: "owner",
    ...callerLocation(workspace),
    ppid: process.ppid,
  };
  const start = { turnId: turn.turnId, ...(turn.sendId ? { sendId: turn.sendId } : {}), question: turn.question };
  if (path) {
    const sessionManager = openOoSession(path, provenance);
    sessionManager.appendCustomEntry(CHAT_TURN_START, start);
    return sessionManager;
  }
  const created = SessionManager.create(sessionIdentityCwd(), ooSessionsDir(), { id: chatId });
  stampProvenance(created, provenance);
  created.appendCustomEntry(CHAT_TURN_START, start);
  const file = created.getSessionFile()!;
  // Pi creates the session directory only when it first writes a session file itself.
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [created.getHeader(), ...created.getEntries()].map((entry) => `${JSON.stringify(entry)}\n`).join(""), { flag: "wx" });
  return SessionManager.open(file, ooSessionsDir());
}

/** Runs a begun turn in the chat's task directory and records how it ended. */
export async function runWidgetChatTurn(
  sessionManager: SessionManager,
  request: WidgetChatTurnRequest,
  options: { openSession?: WidgetSessionOpener; resolveCwd?: WidgetCwdResolver } = {},
): Promise<ChatTurnOutcome> {
  const { workspace } = ensureOwnerOperatorWorkspace();
  const openSession = options.openSession ?? openWidgetSession;
  const outcome = await promptWidgetTurn(request, async () => {
    const cwd = options.resolveCwd ? await options.resolveCwd(request.chatId, workspace) : workspace;
    return await openSession(sessionManager, cwd);
  });
  // A turn that failed or stopped before Pi wrote the question leaves no conversation, and the
  // session monitor only lists threads with one; record the question once so the chat has a row.
  const branch = sessionManager.getBranch();
  const start = branch.findIndex((entry) => entry.type === "custom" && entry.customType === CHAT_TURN_START
    && (entry.data as { turnId?: string } | undefined)?.turnId === request.turnId);
  if (!branch.slice(start + 1).some((entry) => entry.type === "message" && entry.message.role === "user")) {
    sessionManager.appendMessage({ role: "user", content: request.prompt, timestamp: Date.now() });
  }
  const lastAssistant = branch.slice(start + 1).reverse().find((entry) => entry.type === "message" && entry.message.role === "assistant");
  const end = sessionManager.getEntry(sessionManager.appendCustomEntry(CHAT_TURN_END, {
    turnId: request.turnId,
    state: outcome.state,
    ...(outcome.error ? { error: outcome.error } : {}),
  }))!;
  const replyAt = isFailedEnd(outcome.state)
    ? new Date(end.timestamp).toISOString()
    : lastAssistant && widgetReplyAt(lastAssistant);
  return replyAt ? { ...outcome, replyAt } : outcome;
}

async function promptWidgetTurn(
  request: WidgetChatTurnRequest,
  open: () => Promise<OwnerOperatorSession["session"]>,
): Promise<ChatTurnOutcome> {
  const { signal } = request;
  const ended = (): ChatTurnOutcome["state"] => signal.reason === "interrupted" ? "interrupted" : "stopped";
  if (signal.aborted) return { state: ended(), text: "" };
  let session: OwnerOperatorSession["session"];
  try {
    session = await open();
  } catch (error) {
    if (signal.aborted) return { state: ended(), text: "" };
    return { state: "error", text: "", error: error instanceof Error ? error.message : String(error) };
  }
  const abort = (): void => { void session.abort(); };
  let message = -1;
  let text = "";
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "assistant") message += 1;
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      request.onText(message, event.assistantMessageEvent.delta);
    }
    if (event.type === "message_end" && event.message.role === "assistant") text = messageText(event.message);
  });
  try {
    if (signal.aborted) return { state: ended(), text: "" };
    signal.addEventListener("abort", abort, { once: true });
    // Pi latches an abort only once the run is active, and a stop during its input hooks or auth
    // check lands before that; "started" is the first moment the abort holds.
    await session.prompt(request.prompt, {
      preflightResult: (disposition) => { if (disposition === "started" && signal.aborted) void session.abort(); },
    });
    if (signal.aborted) return { state: ended(), text };
    const error = message < 0 ? null : lastAssistantError(session);
    return error ? { state: "error", text, error } : { state: "completed", text };
  } catch (error) {
    if (signal.aborted) return { state: ended(), text };
    return { state: "error", text, error: error instanceof Error ? error.message : String(error) };
  } finally {
    signal.removeEventListener("abort", abort);
    unsubscribe();
    await shutdownSessionExtensions(session);
    session.dispose();
  }
}

/** Fresh persisted session per scheduled run; never attaches to an active Pi conversation. */
export async function runScheduledPrompt(request: ScheduledPromptRunRequest): Promise<ScheduleExecutionResult> {
  const paths = ensureOwnerOperatorWorkspace();
  if (!isOnboarded(paths.home)) {
    return { exitCode: 1, stdout: "", stderr: "Owner Operator setup required; run `oo` interactively." };
  }
  const sessionManager = SessionManager.create(request.cwd, ooSessionsDir());
  const provenance: OoProvenance = {
    surface: "schedule",
    origin: "scheduler",
    ...callerLocation(request.cwd),
    ppid: process.ppid,
    schedule: {
      jobId: request.schedule.id,
      runId: request.runId,
      jobName: request.schedule.name,
      trigger: request.schedule.trigger.kind,
    },
  };
  stampProvenance(sessionManager, provenance);
  const { session } = await createOwnerOperatorSession("schedule", {
    cwd: request.cwd,
    sessionManager,
    toolsAllow: request.payload.toolsAllow,
  });
  const abort = (): void => { void session.abort(); };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    const prompt = request.triggerContext === undefined
      ? request.payload.prompt
      : `${request.payload.prompt}\n\nTrigger context:\n${JSON.stringify(request.triggerContext, null, 2)}`;
    await session.prompt(prompt);
    const error = lastAssistantError(session);
    return {
      exitCode: error ? 1 : 0,
      stdout: lastAssistantText(session),
      stderr: error ?? "",
      transcriptId: sessionManager.getSessionId(),
    };
  } finally {
    request.signal.removeEventListener("abort", abort);
    await shutdownSessionExtensions(session);
    session.dispose();
  }
}
