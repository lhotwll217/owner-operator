// Owner Operator — shared agent core. One place builds the opinionated session (our
// prompt, skills, settings-driven model); frontends (CLI + pi interactive) run it.
// pi is the engine.

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  ModelRuntime,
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

export function ooProvenance(surface: OoSurface, fromSession?: string): OoProvenance {
  const cwd = process.cwd();
  const git = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  const callerSession = callerSessionId(fromSession);
  return {
    surface,
    origin: callerSession ? "agent" : "owner",
    callerCwd: cwd,
    callerRepo: basename((git.status === 0 && git.stdout.trim()) || cwd),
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
  const m = [...msgs].reverse().find((x) => x.role === "assistant");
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

/** The widget's one-off ask: a fresh persisted session and one turn, answered with its final text
 * only. The widget shows the answer in place, so the session stays out of session state. */
export async function runWidgetAsk(prompt: string, signal: AbortSignal): Promise<{ text: string; sessionId: string }> {
  const paths = ensureOwnerOperatorWorkspace();
  if (!isOnboarded(paths.home)) throw new Error("Owner Operator setup required; run `oo` interactively.");
  const sessionManager = SessionManager.create(sessionIdentityCwd(), ooSessionsDir());
  stampProvenance(sessionManager, {
    surface: "widget",
    origin: "owner",
    callerCwd: paths.workspace,
    callerRepo: basename(paths.workspace),
    ppid: process.ppid,
  });
  const { text, error } = await promptOnce(
    async () => (await createOwnerOperatorSession("widget", { cwd: paths.workspace, sessionManager })).session,
    prompt,
    signal,
  );
  if (error) throw new Error(error);
  return { text, sessionId: sessionManager.getSessionId() };
}

/** One headless turn in the session `open` creates, then its teardown. A stop at any point
 * rejects the turn, and no model request follows it. */
export async function promptOnce(
  open: () => Promise<OwnerOperatorSession["session"]>,
  prompt: string,
  signal: AbortSignal,
): Promise<{ text: string; error: string | null }> {
  signal.throwIfAborted();
  const session = await open();
  const abort = (): void => { void session.abort(); };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    // Pi latches an abort only once the run is active, and a stop during its input hooks or auth
    // check lands before that; "started" is the first moment the abort holds. preflightResult is
    // Pi's internal RPC hook, so prompt-once.integration.test.ts pins this against the real runtime.
    await session.prompt(prompt, {
      preflightResult: (disposition) => { if (disposition === "started" && signal.aborted) void session.abort(); },
    });
    // Pi ends a stopped turn normally with stopReason "aborted", so its partial text is no answer.
    signal.throwIfAborted();
    return { text: lastAssistantText(session), error: lastAssistantError(session) };
  } finally {
    signal.removeEventListener("abort", abort);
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
    callerCwd: request.cwd,
    callerRepo: basename(request.cwd),
    ppid: process.ppid,
    schedule: {
      jobId: request.schedule.id,
      runId: request.runId,
      jobName: request.schedule.name,
      trigger: request.schedule.trigger.kind,
    },
  };
  stampProvenance(sessionManager, provenance);
  const prompt = request.triggerContext === undefined
    ? request.payload.prompt
    : `${request.payload.prompt}\n\nTrigger context:\n${JSON.stringify(request.triggerContext, null, 2)}`;
  const { text, error } = await promptOnce(
    async () => (await createOwnerOperatorSession("schedule", {
      cwd: request.cwd,
      sessionManager,
      toolsAllow: request.payload.toolsAllow,
    })).session,
    prompt,
    request.signal,
  );
  return {
    exitCode: error ? 1 : 0,
    stdout: text,
    stderr: error ?? "",
    transcriptId: sessionManager.getSessionId(),
  };
}
