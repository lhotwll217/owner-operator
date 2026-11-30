import { accessSync, constants, existsSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAcpRuntime,
  createRuntimeStore,
  createAgentRegistry,
  type AcpRuntime,
  type AcpSessionStore,
} from "acpx/runtime";
import {
  AGENT_RUN_CAPABILITIES,
  AGENT_RUN_MAX_DEPTH,
  AgentRunHarness,
  AgentRunStatus,
  isAgentRunEffort,
  ownerOperatorPaths,
  type AgentRunEffort,
  type AgentRunRole,
  type AgentRunLaunchRequest,
  type AgentRunStreamEvent,
  type AgentRunLaunchResult,
  type AgentRunTurnIntent,
  type ChildIdentity,
} from "@owner-operator/core";
import { ownerOperatorHome } from "../shared/paths";
import type { AgentRunLauncher } from "./executor";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { applyAndConfirmAcpSelection, resolveThoughtLevelSelector } from "./acp-session-selection";
import {
  closeAgentRunProcessLease,
  createAgentRunProcessLease,
  agentRunProcessTreePids,
  reapStaleAgentRunProcesses,
  terminateAgentRunProcessLease,
  updateAgentRunProcessLease,
} from "./process-lease";

/** Cap on the in-memory result buffer the launcher retains while a turn streams. The executor
 * persists only a smaller tail (RESULT_TAIL_BYTES, 32KB), so this bounds daemon memory against a
 * verbose child while still covering everything that gets persisted. */
const MAX_BUFFERED_RESULT_BYTES = 64 * 1024;

function readOwnerInstructions(path: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  return text.trim() || undefined;
}

/** The implementor's file was named for the orchestrator role it replaced. Move it once, so an install
 * that never renamed it keeps its instructions instead of silently launching without them. */
function adoptLegacyImplementorInstructions(path: string): void {
  const legacy = join(dirname(path), "delegated-child-instructions.md");
  if (!existsSync(path) && existsSync(legacy)) renameSync(legacy, path);
}

const ROLE_INSTRUCTIONS = {
  implementor: "delegatedImplementorInstructions",
  worker: "delegatedWorkerInstructions",
} as const satisfies Record<AgentRunRole, keyof ReturnType<typeof ownerOperatorPaths>>;

function roleInstructions(role: AgentRunRole): string | undefined {
  const path = ownerOperatorPaths(ownerOperatorHome())[ROLE_INSTRUCTIONS[role]];
  if (role === "implementor") adoptLegacyImplementorInstructions(path);
  return readOwnerInstructions(path);
}

const WORK_DIRECTLY = "Complete the work directly; do not launch further agents.";

/** A plain run's message is the owner task verbatim. A role adds the owner's instructions file for
 * that role, then execution-only child policy. */
export function delegatedChildTaskEnvelope(
  task: string,
  role: AgentRunRole | null,
  depth: number,
  childSessionId?: string,
  instructions?: string,
): string {
  if (role === null) return task;
  const boundary = role === "worker"
    ? WORK_DIRECTLY
    : depth < AGENT_RUN_MAX_DEPTH && childSessionId
      ? `You may delegate through Owner Operator up to depth ${AGENT_RUN_MAX_DEPTH}. `
        + `Use OO_AGENT=1 oo runs delegate --from-session ${childSessionId} so the child is linked to this conversation and returns a pending run id. `
        + "If the child is still running, report its id and remaining work. Owner Operator will continue this saved conversation automatically when its children finish. "
        + "Do not launch untracked harness-native or background agents."
      : depth >= AGENT_RUN_MAX_DEPTH
        ? `This run is at delegation depth ${AGENT_RUN_MAX_DEPTH}, the maximum. ${WORK_DIRECTLY}`
        : `No child session identity was confirmed. ${WORK_DIRECTLY}`;
  return `${task}\n\n${instructions ? `${instructions}\n\n` : ""}${boundary}`;
}

/** Where acpx persists its per-child session records. Relocated out of the system tmpdir
 * (acpx's default) into OO_HOME per the issue #69 hardening note, so restart reconciliation
 * and resume can find child identities across daemon restarts. */
export function agentRunStateDir(): string {
  return join(ownerOperatorHome(), "agent-runs");
}

export interface AcpLauncherOptions {
  /** Injectable for tests; production builds the real acpx runtime. */
  runtimeFactory?: () => AcpRuntime;
  /** Injectable leased runtime for deterministic lifecycle tests. */
  leasedRuntimeFactory?: typeof createLeasedAcpRuntime;
}

/** The exact wrapper entrypoint every OO-spawned ACP child runs under. Startup cleanup matches on
 * this path, so discovery and delegated runs must resolve it the same way. */
export function agentRunWrapperPath(): string {
  return fileURLToPath(new URL("./acp-process-wrapper.mjs", import.meta.url));
}

export interface LeasedAcpRuntime {
  runtime: AcpRuntime;
  sessionStore: AcpSessionStore;
  leaseId: string;
  /** Drop the durable ownership record once the child process tree is closed. */
  release: () => void;
  /** Terminate an owned wrapper even when initialization never yielded a session handle. */
  terminate: (trackedPids?: readonly number[]) => Promise<boolean>;
  /** Capture descendants before a graceful close can reparent them. */
  processTreePids: () => Promise<number[] | null>;
}

/** Build an acpx runtime whose child process tree is owned by a durable lease before acpx can
 * spawn. Delegated runs and read-only harness observation share this seam so a hard daemon crash
 * always leaves exactly one reapable wrapper identity per spawned child. */
export function createLeasedAcpRuntime(params: {
  harness: AgentRunHarness;
  leaseKey: string;
  /** Defaults to the durable delegated-run store. Read-only probes pass a throwaway directory so
   * observing a harness leaves no session record behind. */
  stateDir?: string;
  /** Injectable for tests; production resolves the harness's real adapter command. */
  resolveAgentCommand?: (acpAgent: string) => string;
}): LeasedAcpRuntime {
  const capability = AGENT_RUN_CAPABILITIES[params.harness];
  if (!capability) throw new Error(`unknown delegation harness: ${params.harness}`);

  const wrapperPath = agentRunWrapperPath();
  // The lease is durable before ensureSession can spawn. The command-line identity plus exact
  // wrapper path lets startup cleanup fail closed after a hard daemon crash.
  const lease = createAgentRunProcessLease({ runId: params.leaseKey, wrapperPath });
  try {
    const agentCommand = (params.resolveAgentCommand ?? defaultAgentCommand)(capability.acpAgent);
    const sessionStore = createRuntimeStore({ stateDir: params.stateDir ?? agentRunStateDir() });
    // acpx starts Claude ACP sessions without the user setting source, so a Claude child would
    // miss the owner's ~/.claude settings, plugins, and skills. Owner ruling 2026-11-08: Claude
    // children load them, as launching Claude Code directly does. acpx reads only this variable,
    // from process.env; an explicit value set by the owner wins.
    process.env.ACPX_CLAUDE_INCLUDE_USER_SETTINGS ??= "1";
    const runtime = createAcpRuntime({
      cwd: ownerOperatorHome(),
      sessionStore,
      agentRegistry: createAgentRegistry({
        overrides: {
          [capability.acpAgent]: leasedAgentCommand({
            wrapperPath,
            leaseId: lease.leaseId,
            agentCommand,
            acpAgent: capability.acpAgent,
          }),
        },
      }),
      // Owner ruling 2026-07-22 (supersedes the issue #69 fail-closed record): delegated
      // children inherit the child harness's own permission config — the same gate as
      // launching that harness directly. OO adds no extra permission layer.
      permissionMode: "approve-all",
    });

    return {
      runtime,
      sessionStore,
      leaseId: lease.leaseId,
      release: () => closeAgentRunProcessLease(lease.leaseId),
      terminate: (trackedPids) => terminateAgentRunProcessLease({
        leaseId: lease.leaseId,
        wrapperPath,
        trackedPids,
      }),
      processTreePids: () => agentRunProcessTreePids({ leaseId: lease.leaseId, wrapperPath }),
    };
  } catch (error) {
    // Resolving the adapter or building the runtime can fail before anything is spawned, and a
    // lease with no process to own would be reaped by nobody. Roll it back so a failed setup
    // leaves no durable trace.
    closeAgentRunProcessLease(lease.leaseId);
    throw error;
  }
}

function defaultAgentCommand(acpAgent: string): string {
  if (acpAgent === "claude") return claudeAcpAgentCommand();
  if (acpAgent === "codex") return codexAcpAgentCommand();
  if (acpAgent === "cursor") return cursorAcpAgentCommand();
  if (acpAgent === "opencode") return openCodeAcpAgentCommand();
  if (acpAgent === "antigravity") return antigravityAcpAgentCommand();
  const command = createAgentRegistry().resolve(acpAgent);
  return Array.isArray(command) ? command.map((part) => JSON.stringify(part)).join(" ") : command;
}

/** Bridges the executor's launcher seam to acpx: one child ACP session per run, the child's
 * event stream mirrored into the ledger as explicit activity, and the protocol turn result
 * mapped to a terminal run status. Permissions stay in-harness: `permissionMode: "approve-all"`
 * defers every ask to the child harness's own configuration — the same gate as launching that
 * harness directly. OO adds no extra permission layer. */
export function createAcpLauncher(options: AcpLauncherOptions = {}): AgentRunLauncher {
  if (options.runtimeFactory) {
    const runtime = options.runtimeFactory();
    return (request) => runAcpTurn(runtime, request);
  }

  const launcher: AgentRunLauncher = async (
    request: AgentRunLaunchRequest,
  ): Promise<AgentRunLaunchResult> => {
    const leased = (options.leasedRuntimeFactory ?? createLeasedAcpRuntime)({
      harness: request.run.harness,
      leaseKey: request.run.id,
    });

    let handle: Awaited<ReturnType<AcpRuntime["ensureSession"]>> | undefined;
    try {
      try {
        const existingRecord = request.turnIntent.kind === "fresh"
          ? undefined
          : await validateTurnRecord(leased.sessionStore, request, request.turnIntent);
        handle = await ensureAcpSession(leased.runtime, request, existingRecord);
        if (request.turnIntent.kind !== "fresh") {
          validateLoadedHandle(handle, existingRecord, request);
        }
        const record = await leased.sessionStore.load(
          handle.acpxRecordId ?? existingRecord?.acpxRecordId ?? request.run.id,
        );
        if (record?.pid) {
          updateAgentRunProcessLease(leased.leaseId, {
            rootPid: record.pid,
            rootCommand: record.agentCommand,
          });
        }
      } catch (error) {
        if (request.turnIntent.kind === "fresh") throw error;
        const message = error instanceof Error ? error.message : String(error);
        const identity = request.turnIntent.acpxRecordId ?? request.turnIntent.childSessionId;
        throw new Error(`ACP ${request.turnIntent.kind} failed for ${request.run.harness} session ${identity}: ${message}`, { cause: error });
      }
      try {
        return await runAcpTurn(leased.runtime, request, handle);
      } catch (error) {
        if (request.turnIntent.kind === "fresh") throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`ACP turn failed for ${request.run.harness} run ${request.run.id}: ${message}`, { cause: error });
      }
    } finally {
      if (handle) {
        try {
          const trackedPids = await leased.processTreePids();
          await leased.runtime.close({ handle, reason: "delegated run finished" });
          if (trackedPids !== null) {
            await leased.terminate(trackedPids);
          }
        } catch {
          // Keep the lease: startup cleanup can reap a wrapper that resisted normal close.
        }
      } else {
        // acpx closes a partially initialized client in ensureSession's own finally block.
        await leased.terminate();
      }
    }
  };
  launcher.reapOrphans = async () => {
    await reapStaleAgentRunProcesses({ wrapperPath: agentRunWrapperPath() });
  };
  return launcher;
}

type ExistingTurnIntent = Extract<AgentRunTurnIntent, { kind: "retry" | "resume" }>;
type AcpRecord = NonNullable<Awaited<ReturnType<AcpSessionStore["load"]>>>;

async function validateTurnRecord(
  sessionStore: AcpSessionStore,
  request: AgentRunLaunchRequest,
  intent: ExistingTurnIntent,
): Promise<AcpRecord | undefined> {
  const recordId = intent.acpxRecordId;
  if (!recordId) return undefined;
  const action = intent.kind;
  const record = await sessionStore.load(recordId);
  if (!record) {
    throw new Error(`ACP ${action} session record not found: ${recordId}; refusing to create a fresh session`);
  }
  if (record.acpxRecordId !== recordId) {
    throw new Error(`ACP ${action} record identity mismatch: expected ${recordId}, found ${record.acpxRecordId}`);
  }
  if (!record.acpSessionId) {
    throw new Error(`ACP ${action} record ${recordId} has no ACP session identity`);
  }
  const childSessionId = record.agentSessionId ?? record.acpSessionId;
  if (childSessionId !== intent.childSessionId) {
    throw new Error(
      `ACP ${action} child identity mismatch for ${recordId}: expected ${intent.childSessionId}, found ${childSessionId}`,
    );
  }
  if (resolve(record.cwd) !== resolve(request.run.cwd)) {
    throw new Error(`ACP ${action} working-directory mismatch for ${recordId}`);
  }
  if (record.acpx?.reset_on_next_ensure === true) {
    throw new Error(`ACP ${action} session ${recordId} is reset-marked and cannot be loaded`);
  }
  return record;
}

function validateLoadedHandle(
  handle: Awaited<ReturnType<AcpRuntime["ensureSession"]>>,
  record: AcpRecord | undefined,
  request: AgentRunLaunchRequest,
): void {
  if (request.turnIntent.kind === "fresh") {
    throw new Error("ACP loaded-session handle validation requires Retry or Resume intent");
  }
  const action = request.turnIntent.kind;
  const expectedRecordId = action === "resume"
    ? request.turnIntent.acpxRecordId
    : request.run.id;
  if (handle.sessionKey !== expectedRecordId || handle.acpxRecordId !== expectedRecordId) {
    throw new Error(
      `ACP ${action} record identity mismatch after session ensure: expected ${expectedRecordId}, `
      + `found session key ${handle.sessionKey} and record ${handle.acpxRecordId ?? "none"}`,
    );
  }
  if (!record) {
    const childSessionId = handle.agentSessionId ?? handle.backendSessionId;
    if (childSessionId !== request.turnIntent.childSessionId) {
      throw new Error(
        `ACP retry child identity mismatch after session ensure: expected ${request.turnIntent.childSessionId}, `
        + `found ${childSessionId ?? "none"}; refusing a fresh session`,
      );
    }
    return;
  }
  if (handle.backendSessionId !== record.acpSessionId) {
    throw new Error(
      `ACP ${action} ACP session identity mismatch after session ensure for ${record.acpxRecordId}: `
      + `expected ${record.acpSessionId}, found ${handle.backendSessionId ?? "none"}; refusing a fresh session`,
    );
  }
  if (handle.agentSessionId !== record.agentSessionId) {
    throw new Error(
      `ACP ${action} native session identity mismatch after session ensure for ${record.acpxRecordId}: `
      + `expected ${record.agentSessionId ?? "none"}, found ${handle.agentSessionId ?? "none"}; refusing a fresh session`,
    );
  }
}

async function runAcpTurn(
  runtime: AcpRuntime,
  request: AgentRunLaunchRequest,
  existingHandle?: Awaited<ReturnType<AcpRuntime["ensureSession"]>>,
): Promise<AgentRunLaunchResult> {
  const handle = existingHandle ?? await ensureAcpSession(runtime, request);
  request.onActivity(identityOf(handle));
  // An unpinned run (the harness's own choice) confirms the model the session reports now.
  const model = request.run.harness === AgentRunHarness.Cursor
    ? await selectCursorGrokModel(runtime, handle, request.run.model)
    : request.run.model ?? await harnessSelectedModel(runtime, handle, request);
  const confirmed = await applyAndConfirmAcpSelection(runtime, handle, {
    model,
    effort: request.run.effort,
  });
  const observedEffort = confirmed.effort ?? (request.run.model === null ? harnessSelectedEffort(confirmed.configOptions) : undefined);
  request.onActivity({
    effortApplied: confirmed.effort !== undefined,
    harnessIdentity: {
      observed: true,
      model: confirmed.model,
      ...(observedEffort !== undefined ? { effort: observedEffort } : {}),
    },
  });

  // OO owns the deadline (executor timeout drives the abort signal); acpx must not treat a
  // timeout-after-partial-output as a completed turn, so we pass no launcher-side timeout.
  const turn = runtime.startTurn({
    handle,
    text: delegatedChildTaskEnvelope(request.run.task, request.run.role, request.run.depth,
      handle.agentSessionId ?? handle.backendSessionId,
      request.run.role ? roleInstructions(request.run.role) : undefined),
    mode: "prompt",
    requestId: request.run.id,
    signal: request.signal,
  });

  await turn.promptStarted.then(
    () => request.onActivity({ promptSubmitted: true }),
    () => undefined,
  );

  // Bound daemon memory: a verbose child could emit unbounded output, but only a tail is ever
  // persisted (the executor truncates to RESULT_TAIL_BYTES). Keep a rolling byte-bounded window
  // of the newest chunks — sized to cover that persisted tail — evicting the oldest.
  const chunks: string[] = [];
  let bufferedBytes = 0;
  for await (const event of turn.events) {
    if (request.signal.aborted) break;
    request.onEvent?.(event as AgentRunStreamEvent);
    if (event.type === "text_delta" && event.stream !== "thought") {
      chunks.push(event.text);
      bufferedBytes += Buffer.byteLength(event.text);
      while (chunks.length > 1 && bufferedBytes > MAX_BUFFERED_RESULT_BYTES) {
        const removed = chunks.shift();
        if (removed !== undefined) bufferedBytes -= Buffer.byteLength(removed);
      }
      if (bufferedBytes > MAX_BUFFERED_RESULT_BYTES) {
        chunks[0] = utf8Tail(chunks[0], MAX_BUFFERED_RESULT_BYTES);
        bufferedBytes = Buffer.byteLength(chunks[0]);
      }
      request.onActivity({ activity: previewOf(event.text) });
    } else if (event.type === "status" && event.text) {
      request.onActivity({ activity: previewOf(event.text) });
    } else if (event.type === "tool_call" && (event.title || event.text)) {
      request.onActivity({ activity: previewOf(event.title ?? event.text) });
    }
  }

  const result = await turn.result;
  const resultText = chunks.join("");
  const identity = identityOf(handle);
  if (result.status === "completed") {
    const terminalError = COMPLETED_TURN_ERRORS[request.run.harness]?.(chunks.at(-1) ?? "") ?? null;
    if (terminalError) {
      return { status: AgentRunStatus.Failed, resultText, error: terminalError, ...identity };
    }
    return { status: AgentRunStatus.Completed, resultText, error: null, ...identity };
  }
  if (result.status === "cancelled") {
    return { status: AgentRunStatus.Cancelled, resultText, error: result.stopReason ?? "cancelled", ...identity };
  }
  return {
    status: AgentRunStatus.Failed,
    resultText,
    error: result.error.message,
    ...identity,
  };
}

async function harnessSelectedModel(
  runtime: AcpRuntime,
  handle: Awaited<ReturnType<AcpRuntime["ensureSession"]>>,
  request: AgentRunLaunchRequest,
): Promise<string> {
  const model = runtime.getStatus ? (await runtime.getStatus({ handle })).models?.currentModelId : undefined;
  if (!model) throw new Error(`ACP session for ${request.run.harness} reported no current model to record`);
  return model;
}

export function isCursorGrokModel(model: string): boolean {
  return model.startsWith("grok-");
}

/** Owner ruling 2026-11-21: Cursor runs only Grok, never the account's default model. An unpinned
 * run takes the first advertised Grok id (Cursor lists newest first). A short name such as
 * `grok-4.7` selects the advertised id it prefixes, `grok-4.7[context=256k,...]`. acpx matches that
 * alias only for a `cursor-agent` command, which the lease wrapper hides, so the match lives here. */
async function selectCursorGrokModel(
  runtime: AcpRuntime,
  handle: Awaited<ReturnType<AcpRuntime["ensureSession"]>>,
  requested: string | null,
): Promise<string> {
  const models = runtime.getStatus ? (await runtime.getStatus({ handle })).models : undefined;
  const grok = (models?.availableModelIds ?? []).filter(isCursorGrokModel);
  const model = requested === null
    ? grok[0]
    : grok.find((id) => id === requested || id.startsWith(`${requested}[`));
  if (!model) {
    throw new Error(
      `Cursor runs only Grok models; ${requested === null ? "the session advertised none" : `${JSON.stringify(requested)} matches none`}. `
      + `Advertised Grok models: ${grok.join(", ") || "none"}`,
    );
  }
  if (model !== models?.currentModelId) await runtime.setModel?.({ handle, model });
  return model;
}

/** The thought level the harness chose for itself, when it advertises one in the effort vocabulary. */
function harnessSelectedEffort(options: SessionConfigOption[]): AgentRunEffort | undefined {
  const resolution = resolveThoughtLevelSelector(options);
  const value = resolution.kind === "found" ? resolution.selector.currentValue : undefined;
  return isAgentRunEffort(value) ? value : undefined;
}

/** Harness-owned interpretations of a "completed" turn's final output chunk. The generic runner
 * only consults this table; each entry belongs to the harness whose adapter misreports the failure.
 * Cursor's adapter completes the turn normally after a failed step and sends the error as one
 * final chunk, `\n\nError: ${String(error)}`. Model text streams in token chunks, so an answer
 * that quotes the same line never arrives as that single chunk. */
const COMPLETED_TURN_ERRORS: Partial<Record<AgentRunHarness, (finalChunk: string) => string | null>> = {
  [AgentRunHarness.Cursor]: (finalChunk) => {
    const match = /^\n\n(Error: \w*Error: [^\r\n]*)\s*$/.exec(finalChunk);
    return match?.[1] ?? null;
  },
};

function ensureAcpSession(
  runtime: AcpRuntime,
  request: AgentRunLaunchRequest,
  existingRecord?: AcpRecord,
): ReturnType<AcpRuntime["ensureSession"]> {
  const capability = AGENT_RUN_CAPABILITIES[request.run.harness];
  if (!capability) throw new Error(`unknown delegation harness: ${request.run.harness}`);
  if (request.turnIntent.kind === "resume" && !existingRecord) {
    throw new Error("ACP resume requires a validated session record");
  }
  if (request.turnIntent.kind === "retry" && request.turnIntent.acpxRecordId && !existingRecord) {
    throw new Error("ACP retry requires its available validated session record");
  }
  const sessionKey = request.turnIntent.kind === "resume"
    ? request.turnIntent.acpxRecordId
    : request.run.id;
  const resumeSessionId = existingRecord?.acpSessionId
    ?? (request.turnIntent.kind === "retry" ? request.turnIntent.childSessionId : undefined);
  return runtime.ensureSession({
    sessionKey,
    agent: capability.acpAgent,
    mode: "persistent",
    cwd: request.run.cwd,
    ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
    // Cursor's model is chosen after the session advertises its ids (selectCursorGrokModel).
    ...(request.run.model && request.run.harness !== AgentRunHarness.Cursor
      ? { sessionOptions: { model: request.run.model } }
      : {}),
  });
}

/** Resolve Owner Operator's exact installed Claude adapter instead of ACPX's npx range. Npx
 * caches a semver request as an install environment, which left the daemon running adapter 0.37
 * after newer adapters shipped. The package lock now owns adapter compatibility. */
export function claudeAcpAgentCommand(): string {
  const packageRoot = dirname(fileURLToPath(import.meta.resolve("@agentclientprotocol/claude-agent-acp/package.json")));
  const entrypoint = join(packageRoot, "dist", "index.js");
  return [JSON.stringify(process.execPath), JSON.stringify(entrypoint)].join(" ");
}

/** Resolve Owner Operator's tested direct Codex dependency so the package lock, not an npx range,
 * owns adapter compatibility. */
export function codexAcpAgentCommand(): string {
  const entrypoint = fileURLToPath(import.meta.resolve("@agentclientprotocol/codex-acp"));
  const mode = codexInitialAgentMode(readCodexConfig());
  return [
    ...(mode ? [`INITIAL_AGENT_MODE=${mode}`] : []),
    JSON.stringify(process.execPath),
    JSON.stringify(entrypoint),
  ].join(" ");
}

/** codex-acp ignores config.toml's `sandbox_mode` and opens every session in its own `agent`
 * mode (workspace-write, no network), so a child could not reach the local Gateway that `oo`
 * calls. Map the owner's configured sandbox onto the adapter's mode ids (codex-acp README,
 * "INITIAL_AGENT_MODE") so the child gets the same gate as launching Codex directly. */
export function codexInitialAgentMode(configToml: string | undefined): string | undefined {
  // Only the top-level key applies; anything after the first [table] header belongs to a table.
  const topLevel = configToml?.split(/^\s*\[/m)[0] ?? "";
  const sandbox = /^\s*sandbox_mode\s*=\s*["']([^"']+)["']/m.exec(topLevel)?.[1];
  return ({
    "read-only": "read-only",
    "workspace-write": "agent",
    "danger-full-access": "agent-full-access",
  } as Record<string, string>)[sandbox ?? ""];
}

function readCodexConfig(): string | undefined {
  try {
    return readFileSync(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8");
  } catch {
    return undefined;
  }
}

/** Cursor's CLI ships a first-party ACP server (`cursor-agent acp`), so no adapter package sits
 * between Owner Operator and the harness; acpx has no built-in `cursor` registry entry, so the
 * command is supplied through the same override seam Codex uses. */
export function cursorAcpAgentCommand(): string {
  return `${JSON.stringify(cursorAgentBinaryPath())} acp`;
}

/** Use ACPX's existing registry override with the exact installed executable, never an npx
 * download. */
export function openCodeAcpAgentCommand(executablePath: string = resolveOpenCodeRuntime().executablePath): string {
  return `'${executablePath.replaceAll("'", "'\\''")}' acp`;
}

/** Identify a supported (v1 or v2) CLI by version signature, not merely by filename. A
 * user-supplied wrapper can still lie about its version. */
export function resolveOpenCodeRuntime() {
  const executablePath = openCodeBinaryPath();
  const realPath = realpathSync(executablePath);
  const env = { ...process.env };
  delete env.OPENCODE_BIN_PATH;
  const version = execFileSync(executablePath, ["--version"], {
    env, encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  // OpenCode reports either bare semver (early v1) or `opencode v<semver>` (later v1 and v2).
  // Sources and the deliberate local-executable trust boundary: docs/delegated-runs.md, OpenCode.
  const supported = "[12]\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
  const name = new RegExp(`^(?:opencode v)?${supported}$`).test(version) ? "opencode" : null;
  if (!name) {
    throw new Error(`opencode backend identity could not be confirmed: ${executablePath} resolves to ${realPath} and reports ${JSON.stringify(version)}; expected opencode v1 or v2`);
  }
  return { name, version, executablePath, realPath };
}

export function openCodeBinaryPath(): string {
  const candidates = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(homedir(), ".opencode", "bin"),
    join(homedir(), ".local", "bin"),
  ].map((dir) => resolve(dir, "opencode"));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching only for this exact executable name.
    }
  }
  throw new Error("opencode CLI not found on PATH, ~/.opencode/bin or ~/.local/bin; install opencode with native ACP support");
}

/** Resolve a locally installed CLI launcher to an absolute path: the daemon's PATH need not
 * include the CLI installer's target directory (`~/.local/bin`). */
function localCliPath(name: string, harnessLabel: string): string {
  // resolve(), not join(): a relative PATH entry must not yield a relative command that a later
  // spawn could re-resolve against a different working directory.
  const candidates = [
    ...(process.env.PATH ?? "").split(delimiter).filter(Boolean),
    join(homedir(), ".local", "bin"),
  ].map((dir) => resolve(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not present or not executable in this directory; keep looking.
    }
  }
  throw new Error(`${name} CLI not found on PATH or in ~/.local/bin; install it to delegate to ${harnessLabel}`);
}

export function cursorAgentBinaryPath(): string {
  return localCliPath("cursor-agent", "Cursor");
}

/** ACPX's `antigravity` registry entry names `agy_acp_server.par`, which the macOS CLI does not
 * install; the installed `agy` serves ACP through its `acp` subcommand. */
export function antigravityBinaryPath(): string {
  return localCliPath("agy", "Antigravity");
}

export function antigravityAcpAgentCommand(): string {
  return `${JSON.stringify(antigravityBinaryPath())} acp`;
}

function leasedAgentCommand(params: {
  wrapperPath: string;
  leaseId: string;
  agentCommand: string;
  acpAgent: string;
}): string {
  return [
    JSON.stringify(process.execPath),
    JSON.stringify(params.wrapperPath),
    "--oo-agent-run-lease",
    params.leaseId,
    // acpx detects Claude-specific ACP metadata from argv. Preserve that marker while the actual
    // adapter command stays encoded for the wrapper.
    "--oo-agent-kind",
    params.acpAgent === "claude" ? "claude-agent-acp" : params.acpAgent,
    "--oo-agent-command",
    Buffer.from(params.agentCommand, "utf8").toString("base64url"),
  ].join(" ");
}

/** The child identity carried on a run row: prefer the harness-native session id, then the ACP
 * backend session id used for resume when an adapter (currently Claude) exposes no separate
 * native id. The acpx record id remains the reconciliation key. */
function identityOf(handle: {
  agentSessionId?: string;
  backendSessionId?: string;
  acpxRecordId?: string;
}): ChildIdentity {
  const childSessionId = handle.agentSessionId ?? handle.backendSessionId;
  return {
    ...(childSessionId ? { childSessionId } : {}),
    ...(handle.acpxRecordId ? { acpxRecordId: handle.acpxRecordId } : {}),
  };
}

function previewOf(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 200 ? `${collapsed.slice(0, 199)}…` : collapsed;
}

function utf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString();
}
