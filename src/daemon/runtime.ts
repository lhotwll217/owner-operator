import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
  type DaemonHealth,
  type DaemonInfo,
  type DaemonReady,
  ensureOwnerOperatorWorkspace,
  isOnboarded,
  loadAllowedRunOrigins,
} from "@owner-operator/core";
import { startGateway, type GatewayHarness, type RunningGateway } from "../gateway/server";
import { SessionMonitor, SessionMonitorLogEvent, type SessionMonitorOptions } from "../session-monitor/monitor";
import { sampleEnrichment, sampleTurns, transcriptExists } from "../session-monitor/scan";
import { Scheduler, type SchedulerOptions } from "../scheduler/scheduler";
import { AgentRunExecutor, type AgentRunExecutorOptions } from "../agent-runs/executor";
import { createAcpLauncher } from "../agent-runs/acp-launcher";
import { deriveParentAgentStateWithEnvironment } from "../agent-runs/continuation";
import { readHarnessDetails } from "../agent-runs/harness-details";
import { proposeDelegatedBaseline } from "../agent-runs/launch-config";
import { createChatTurns } from "../agent/chat-turns";
import type { WidgetSessionOpener } from "../agent/agent";
import { runSessionSearch } from "../session-search/run";
import { describeTable, listTables, runQuery } from "../state/query";
import { State } from "../state/state";
import { CALLER_SESSION_ENV } from "../shared/caller-session";
import { daemonInfoPath, ownerOperatorHome, stateDatabasePath } from "../shared/paths";
import { repoRoot } from "../shared/repo-root";
import { WorktreeService } from "../worktrees/worktrees";
import { runtimeFingerprint } from "./fingerprint";

export interface DaemonOptions {
  port?: number;
  dbPath?: string;
  monitor?: SessionMonitorOptions;
  scheduler?: SchedulerOptions;
  agentRuns?: AgentRunExecutorOptions;
  /** Injectable for tests and evals; each omitted operation observes real harnesses in this process. */
  harness?: Partial<GatewayHarness>;
  /** Injectable for tests; the default reads the owner's authorized transcript stores. */
  transcriptExists?: (sessionId: string) => Promise<boolean>;
  openWidgetSession?: WidgetSessionOpener;
  watch?: boolean;
  fingerprintIntervalMs?: number;
  enableEnrichment?: boolean;
  onStale?: () => void;
}

export interface RunningDaemon {
  port: number;
  fingerprint: string;
  state: State;
  monitor: SessionMonitor;
  scheduler: Scheduler;
  agentRuns: AgentRunExecutor;
  worktrees: WorktreeService;
  close(): Promise<void>;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  ensureOwnerOperatorWorkspace();
  const dbPath = options.dbPath ?? stateDatabasePath();
  const startedAt = new Date().toISOString();
  const fingerprint = runtimeFingerprint();
  const authToken = randomBytes(32).toString("base64url");
  let stale = false;
  let closed = false;
  const modules: DaemonReady["modules"] = {
    state: false, sessionMonitor: false, scheduler: false, gateway: false,
  };

  const state = new State(dbPath);
  modules.state = true;
  const worktrees = new WorktreeService(state, { ooHome: ownerOperatorHome() });
  const monitorLogger: NonNullable<SessionMonitorOptions["logger"]> = options.monitor?.logger ?? ((record) => {
    process.stderr.write(`${JSON.stringify({ component: "session-monitor", ...record })}\n`);
  });
  const monitor = new SessionMonitor(state, {
    ...options.monitor,
    canEnrich: options.monitor?.canEnrich ?? (() => isOnboarded()),
    logger: monitorLogger,
    ...(options.enableEnrichment === false
      ? { enrich: undefined }
      : { enrich: options.monitor?.enrich ?? (async (candidate) => {
          // Two calls with one job each. Need You decides the row's state and is only asked of
          // a stopped session; the title and status summary may fail without holding it back.
          const working = candidate.state === "working";
          const [needsYou, account] = await Promise.allSettled([
            working ? undefined : (async () => {
              const { classifyStoppedSession, SUMMARY_LIMIT } = await import("../agent/needs-you");
              const statusSummaries = state.recentStatusSummaries(candidate.id, SUMMARY_LIMIT);
              return classifyStoppedSession({ turns: await sampleTurns(candidate.id), statusSummaries });
            })(),
            (async () => {
              const { sample, bookmark } = await sampleEnrichment(candidate, (runId) => state.agentRunById(runId));
              const { enrichThread, STATUS_SUMMARY_HISTORY_LIMIT } = await import("../agent/enrichment");
              const written = await enrichThread(sample, {
                currentTitle: candidate.generatedTopic,
                statusSummaries: state.statusSummaryHistory(candidate.id, STATUS_SUMMARY_HISTORY_LIMIT),
              });
              return { ...written, ...(bookmark ? { bookmark } : {}) };
            })(),
          ]);
          if (needsYou.status === "rejected") throw needsYou.reason;
          if (account.status === "rejected") {
            if (working) throw account.reason;
            monitorLogger({
              event: SessionMonitorLogEvent.EnrichmentFailed,
              error: `${candidate.id}: title and status summary: ${account.reason instanceof Error ? account.reason.message : String(account.reason)}`,
            });
          }
          return {
            ...(needsYou.value === undefined ? {} : {
              attention: needsYou.value.needsYou ? "needs-you" as const : "idle" as const,
              awaiting: needsYou.value.awaiting,
            }),
            ...(account.status === "fulfilled" ? account.value : {}),
          };
        }) }),
  });
  modules.sessionMonitor = true;
  const scheduler = new Scheduler(state, {
    ...options.scheduler,
    logger: options.scheduler?.logger ?? ((record) => {
      process.stderr.write(`${JSON.stringify({ component: "scheduler", ...record })}\n`);
    }),
    promptRunner: options.scheduler?.promptRunner ?? (async (request) =>
      (await import("../agent/agent")).runScheduledPrompt(request)),
  });
  modules.scheduler = true;
  const agentRunLauncher = options.agentRuns?.launcher ?? createAcpLauncher();
  // Reap crash-surviving harness trees before this daemon can claim or spawn a run.
  await agentRunLauncher.reapOrphans?.();
  const agentRuns = new AgentRunExecutor(state, {
    ...options.agentRuns,
    launcher: agentRunLauncher,
    logger: options.agentRuns?.logger ?? ((record) => {
      process.stderr.write(`${JSON.stringify({ component: "agent-runs", ...record })}\n`);
    }),
  });

  const health = (): DaemonHealth => ({
    ok: true, port: gateway.port, pid: process.pid, startedAt, fingerprint, stale, repoRoot,
  });
  const ready = (): DaemonReady => ({
    ready: Object.values(modules).every(Boolean) && !stale,
    setupRequired: !isOnboarded(),
    modules: { ...modules },
  });

  const chats = createChatTurns({
    openSession: options.openWidgetSession,
    resolveCwd: async (threadId, fallbackCwd) => (await worktrees.resolveCwd({ threadId, fallbackCwd })).cwd,
  });
  let gateway: RunningGateway = { port: 0, close: async () => undefined };
  gateway = await startGateway({
    authToken,
    state,
    monitor,
    scheduler,
    agentRuns: {
      list: (parentThreadId) => state.listAgentRuns(parentThreadId ? { parentThreadId } : {}),
      view: (parentThreadId) => deriveParentAgentStateWithEnvironment(
        state.listAgentRuns(parentThreadId ? { parentThreadId } : {}),
      ),
      get: (id) => state.agentRunById(id),
      launch: async (input) => {
        const parent = input.parentThreadId;
        const origin = input.origin ?? (parent && chats.hasActiveTurn(parent) ? "oo-widget-chat" : undefined);
        if (typeof origin === "string") {
          const allowed = loadAllowedRunOrigins(ownerOperatorHome(), (value) => {
            process.stderr.write(`${JSON.stringify({
              component: "daemon",
              event: "setting-rejected",
              setting: "allowedRunOrigins",
              value,
              reason: "must be an array of non-empty strings; using the default",
            })}\n`);
          });
          if (!allowed.includes(origin.trim())) {
            throw new Error(
              `origin ${origin.trim()} is not allowed. Allowed origins: ${allowed.join(", ") || "none"}. `
              + "The owner sets them as allowedRunOrigins in $OO_HOME/settings.json.",
            );
          }
        }
        if (parent && origin == null && !state.knowsSession(parent)
          && !await (options.transcriptExists ?? transcriptExists)(parent)) {
          throw new Error(
            `parent session ${parent} matches no session on this Mac. An outside caller (such as grok-bot) `
            + "passes --origin <name>. A local agent passes --from-session <id> with its real session id.",
          );
        }
        return agentRuns.launch({ ...input, origin });
      },
      cancel: (id) => agentRuns.cancel(id),
      retry: (id) => agentRuns.retry(id),
      resume: (id, task) => agentRuns.resume(id, task),
      events: (id, afterSeq) => state.iterateAgentRunEvents(id, afterSeq),
      lastSeq: (id) => state.agentRunLastSeq(id),
      subscribeLog: (listener) => state.subscribeAgentRunLog(listener),
    },
    // Probe sessions spawn here, under the same leased launcher seam whose orphans startup reaps.
    harness: {
      details: options.harness?.details ?? ((request) => readHarnessDetails(request)),
      propose: options.harness?.propose ?? ((harness) => proposeDelegatedBaseline(harness)),
    },
    search: { run: (request) => runSessionSearch(request) },
    chats,
    worktrees: {
      use: (request) => worktrees.use(request),
      resolveCwd: (request) => worktrees.resolveCwd(request),
    },
    port: options.port,
    health,
    ready,
    query: {
      listTables: () => listTables(dbPath),
      describeTable: (table) => describeTable(table, dbPath),
      query: (sql) => runQuery(sql, dbPath),
    },
  });
  modules.gateway = true;

  const info: DaemonInfo = { port: gateway.port, pid: process.pid, startedAt, fingerprint, authToken };
  const discoveryPath = daemonInfoPath();
  mkdirSync(dirname(discoveryPath), { recursive: true });
  writeFileSync(discoveryPath, JSON.stringify(info, null, 2), { mode: 0o600 });
  chmodSync(discoveryPath, 0o600);

  scheduler.start();
  agentRuns.start();
  monitor.start();
  if (options.watch !== false) monitor.watch();

  const fingerprintTimer = setInterval(() => {
    if (!stale && runtimeFingerprint() !== fingerprint) {
      stale = true;
      options.onStale?.();
    }
  }, options.fingerprintIntervalMs ?? 2_000);
  fingerprintTimer.unref?.();

  return {
    port: gateway.port,
    fingerprint,
    state,
    monitor,
    scheduler,
    agentRuns,
    worktrees,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(fingerprintTimer);
      monitor.stop();
      await scheduler.stop();
      await agentRuns.stop();
      await chats.close();
      await gateway.close();
      state.close();
      try {
        const current = JSON.parse(readFileSync(discoveryPath, "utf8")) as DaemonInfo | null;
        if (current?.pid === info.pid && current.startedAt === info.startedAt) {
          rmSync(discoveryPath, { force: true });
        }
      } catch { /* missing or unrecognized discovery is not ours to remove */ }
    },
  };
}

export async function daemonMain(): Promise<void> {
  // The daemon serves every session, so it must not carry the identity of the shell that started
  // it: delegated children inherit its environment, and a child would read that stale id as its
  // own parent.
  for (const name of [...CALLER_SESSION_ENV, "OO_CALLER_SESSION_ID", "OO_CURRENT_SESSION_ID"]) delete process.env[name];
  let daemon: RunningDaemon;
  try {
    daemon = await startDaemon({ onStale: () => process.kill(process.pid, "SIGTERM") });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      process.stderr.write("oo: another daemon already owns the loopback port\n");
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  process.stderr.write(`[ood] ready at http://127.0.0.1:${daemon.port} · pid ${process.pid}\n`);
  await new Promise<void>((resolve) => {
    const stop = (): void => { void daemon.close().then(resolve); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
