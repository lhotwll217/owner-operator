import { readFileSync } from "node:fs";
import {
  HARNESS_OBSERVATION_CLEANUP_MS,
  HARNESS_OBSERVATION_STAGES,
  HARNESS_OBSERVATION_STAGE_TIMEOUT_MS,
  type AgentRun,
  type AgentRunCreateInput,
  type AgentRunHarness,
  type DelegatedBaseline,
  type DelegatedBaselineApproval,
  type DelegatedBaselineProposalResponse,
  type AgentRunLogRecord,
  type DaemonHealth,
  type DaemonInfo,
  type DaemonReady,
  type DatabaseQueryRequest,
  type DatabaseQueryResponse,
  type GatewayApi,
  type GatewayEvent,
  type HarnessDetailsRequest,
  type HarnessDetailsResponse,
  type MarkThreadsDoneResult,
  type ResolveWorktreeCwdRequest,
  type ResolveWorktreeCwdResult,
  type ScheduleCreateInput,
  type ScheduleDefinition,
  type ScheduleRun,
  type SessionSearchRequest,
  type SessionSearchResult,
  type SessionStateRow,
  type UseWorktreeRequest,
  type UseWorktreeResult,
} from "@owner-operator/core";
import { daemonInfoPath } from "../shared/paths";
import type { ParentAgentStateView } from "@owner-operator/core/agent-state";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const FAST_REQUEST_MS = 2_000;
const MUTATION_REQUEST_MS = 10_000;
const LONG_OPERATION_MS = 60_000;
// Harnesses are observed concurrently in the daemon, each through every bounded stage and cleanup,
// so the request may take all of them plus one ordinary request allowance. A shorter bound would
// abort a slow but valid selection the daemon is still confirming.
export const HARNESS_DETAILS_REQUEST_TIMEOUT_MS =
  HARNESS_OBSERVATION_STAGES * HARNESS_OBSERVATION_STAGE_TIMEOUT_MS + HARNESS_OBSERVATION_CLEANUP_MS + FAST_REQUEST_MS;
let memo: Promise<GatewayApi> | null = null;

export type GatewayProbe =
  | { kind: "reachable"; info: DaemonInfo; health: DaemonHealth; ready: DaemonReady }
  | { kind: "unreachable"; info: DaemonInfo; cause: unknown };

function readDaemonInfo(): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(daemonInfoPath(), "utf8")) as DaemonInfo | null;
    return info && Number.isInteger(info.pid) && info.pid > 0 && info.pid <= 0x7fffffff ? info : null;
  } catch { return null; }
}

function daemonIdentityOrCredentialChanged(current: DaemonInfo, next: DaemonInfo): boolean {
  return current.port !== next.port
    || current.pid !== next.pid
    || current.startedAt !== next.startedAt
    || current.fingerprint !== next.fingerprint
    || current.authToken !== next.authToken;
}

function adoptDiscoveredTarget(target: GatewayTarget, requested: DaemonInfo, discovered: DaemonInfo): void {
  if (!daemonIdentityOrCredentialChanged(target.info, requested)
    || !daemonIdentityOrCredentialChanged(target.info, discovered)) {
    target.info = discovered;
  }
}

/** A non-accepted Gateway response. `body` is the route's JSON error payload, kept verbatim. */
export class GatewayRequestError extends Error {
  constructor(readonly path: string, readonly status: number, readonly body: unknown) {
    const error = (body as { error?: unknown } | null)?.error;
    super(`gateway ${path}: ${status}${typeof error === "string" && error.trim() ? ` ${error.trim()}` : ""}`);
    this.name = "GatewayRequestError";
  }
}

interface GatewayJsonOptions {
  init?: RequestInit;
  timeoutMs?: number;
  acceptStatuses?: readonly number[];
  onUnavailable?: () => void;
}

interface GatewayTarget {
  info: DaemonInfo;
}

function mayReplayAfterTransportFailure(init: RequestInit | undefined): boolean {
  return ["GET", "HEAD"].includes((init?.method ?? "GET").toUpperCase());
}

async function gatewayJson<T>(
  target: GatewayTarget,
  path: string,
  options: GatewayJsonOptions = {},
): Promise<T> {
  const request = async (requestInfo: DaemonInfo): Promise<Response> => {
    const headers = new Headers(options.init?.headers);
    headers.set("authorization", `Bearer ${requestInfo.authToken}`);
    try {
      return await fetch(`http://127.0.0.1:${requestInfo.port}${path}`, {
        ...options.init,
        headers,
        signal: options.init?.signal ?? AbortSignal.timeout(options.timeoutMs ?? FAST_REQUEST_MS),
      });
    } catch (error) {
      options.onUnavailable?.();
      throw error;
    }
  };
  const accepted = (response: Response): boolean => response.ok || options.acceptStatuses?.includes(response.status) === true;

  let requested = target.info;
  let response: Response;
  try {
    response = await request(requested);
  } catch (error) {
    if (!mayReplayAfterTransportFailure(options.init)) throw error;
    const next = readDaemonInfo();
    if (!next?.authToken || !daemonIdentityOrCredentialChanged(requested, next)) throw error;
    adoptDiscoveredTarget(target, requested, next);
    requested = next;
    response = await request(next);
  }
  if (!accepted(response) && response.status === 401) {
    options.onUnavailable?.();
    const next = readDaemonInfo();
    if (next?.authToken && daemonIdentityOrCredentialChanged(requested, next)) {
      adoptDiscoveredTarget(target, requested, next);
      response = await request(next);
      if (!accepted(response) && response.status === 401) options.onUnavailable?.();
    }
  }
  if (!accepted(response)) {
    let body: unknown = null;
    try { body = await response.json(); } catch { /* an empty/non-JSON response still reports its route and status */ }
    throw new GatewayRequestError(path, response.status, body);
  }
  return await response.json() as T;
}

/** Keep failed discovery separate from absence; only the lifecycle owner can establish death. */
export async function probeGateway(): Promise<GatewayProbe | null> {
  const info = readDaemonInfo();
  if (!info) return null;
  const target = { info };
  try {
    if (!info.authToken) throw new Error("daemon discovery has no authentication token");
    const health = await gatewayJson<DaemonHealth>(target, "/health");
    const ready = await gatewayJson<DaemonReady>(target, "/ready", { acceptStatuses: [503] });
    if (health.pid !== target.info.pid || health.fingerprint !== target.info.fingerprint) {
      throw new Error("gateway identity does not match daemon discovery");
    }
    return { kind: "reachable", info: target.info, health, ready };
  } catch (cause) {
    return { kind: "unreachable", info: target.info, cause };
  }
}

/** Connect only to a ready daemon whose discovery file and health response agree. */
export async function connectGateway(onUnavailable: () => void = () => undefined): Promise<GatewayApi | null> {
  const probe = await probeGateway();
  if (probe?.kind !== "reachable" || !probe.ready.ready) return null;
  const target = { info: probe.info };

  const json = <T>(path: string, init?: RequestInit, timeoutMs = FAST_REQUEST_MS): Promise<T> =>
    gatewayJson<T>(target, path, { init, timeoutMs, onUnavailable });
  const post = <T>(path: string, body: unknown, timeoutMs = MUTATION_REQUEST_MS): Promise<T> =>
    gatewayJson<T>(target, path, {
      timeoutMs,
      onUnavailable,
      init: {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    });
  const subscriptions = new Set<() => void>();

  return {
    health: () => json<DaemonHealth>("/health"),
    ready: () => json<DaemonReady>("/ready"),
    sessionState: (surface) =>
      json<SessionStateRow[]>(surface ? `/session-state?surface=${encodeURIComponent(surface)}` : "/session-state"),
    markDone: (ids) => post<MarkThreadsDoneResult>("/done", { ids }),
    renameThread: async (id, title) => { await post("/rename", { id, title }); },
    poll: (options = {}) => post("/poll", options, LONG_OPERATION_MS),
    listSchedules: () => json<ScheduleDefinition[]>("/schedules"),
    createSchedule: (input: ScheduleCreateInput) => post<ScheduleDefinition>("/schedules", input),
    updateSchedule: (id: string, input: ScheduleCreateInput) => json<ScheduleDefinition>(
      `/schedules/${encodeURIComponent(id)}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(input) },
    ),
    deleteSchedule: (id: string) => json<{ ok: true }>(`/schedules/${encodeURIComponent(id)}`, { method: "DELETE" }),
    runSchedule: (id: string) => post<ScheduleRun>(`/schedules/${encodeURIComponent(id)}/run`, {}),
    agentState: (parentThreadId?: string) => json<ParentAgentStateView>(
      `/agent-state${parentThreadId ? `?parentThreadId=${encodeURIComponent(parentThreadId)}` : ""}`,
    ),
    listAgentRuns: (parentThreadId?: string) => json<AgentRun[]>(
      `/agent-runs${parentThreadId ? `?parentThreadId=${encodeURIComponent(parentThreadId)}` : ""}`,
    ),
    agentRun: (id: string) => json<AgentRun>(`/agent-runs/${encodeURIComponent(id)}`),
    delegateAgent: (input: AgentRunCreateInput) => post<AgentRun>("/agent-runs", input),
    cancelAgentRun: (id: string) => post<AgentRun>(`/agent-runs/${encodeURIComponent(id)}/cancel`, {}),
    retryAgentRun: (id: string) => post<AgentRun>(`/agent-runs/${encodeURIComponent(id)}/retry`, {}),
    resumeAgentRun: (id: string, task: string) => post<AgentRun>(
      `/agent-runs/${encodeURIComponent(id)}/resume`,
      { task },
    ),
    async *agentRunLog(id, options = {}) {
      const query = new URLSearchParams({
        ...(options.after ? { after: String(options.after) } : {}),
        ...(options.follow === false ? { follow: "0" } : {}),
      });
      const path = `/agent-runs/${encodeURIComponent(id)}/events${query.size ? `?${query}` : ""}`;
      const response = await fetch(`http://127.0.0.1:${target.info.port}${path}`, {
        headers: { authorization: `Bearer ${target.info.authToken}` },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!response.ok) {
        let body: unknown = null;
        try { body = await response.json(); } catch { /* status alone still identifies the failure */ }
        throw new GatewayRequestError(path, response.status, body);
      }
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let seq: number | null = null;
          let data: string | null = null;
          for (const line of frame.split("\n")) {
            if (line.startsWith("id: ")) seq = Number(line.slice(4));
            else if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (data !== null) yield { seq, record: JSON.parse(data) as AgentRunLogRecord };
          boundary = buffer.indexOf("\n\n");
        }
      }
    },
    queryDatabase: (request: DatabaseQueryRequest) => post<DatabaseQueryResponse>(
      "/query-database",
      request,
      LONG_OPERATION_MS,
    ),
    harnessDetails: (request: HarnessDetailsRequest) => post<HarnessDetailsResponse>(
      "/harness-details",
      request,
      HARNESS_DETAILS_REQUEST_TIMEOUT_MS,
    ),
    // Discovery opens one disposable harness session under the same bounded stages as details.
    proposeBaseline: (harness: AgentRunHarness) => post<DelegatedBaselineProposalResponse>(
      "/harness-baseline/propose",
      { harness },
      HARNESS_DETAILS_REQUEST_TIMEOUT_MS,
    ),
    approveBaseline: (harness: AgentRunHarness, approval: DelegatedBaselineApproval) => post<DelegatedBaseline>(
      "/harness-baseline/approve",
      { harness, ...approval },
      MUTATION_REQUEST_MS,
    ),
    sessionSearch: (request: SessionSearchRequest) => post<SessionSearchResult>(
      "/session-search",
      request,
      LONG_OPERATION_MS,
    ),
    useWorktree: (request: UseWorktreeRequest) => post<UseWorktreeResult>(
      "/worktrees/use",
      request,
      LONG_OPERATION_MS,
    ),
    resolveWorktreeCwd: (request: ResolveWorktreeCwdRequest) => json<ResolveWorktreeCwdResult>(
      `/worktrees/resolve-cwd?threadId=${encodeURIComponent(request.threadId)}` +
        `&fallbackCwd=${encodeURIComponent(request.fallbackCwd)}`,
      undefined,
      LONG_OPERATION_MS,
    ),
    subscribe(
      listener: (event: GatewayEvent) => void,
      onConnected?: () => void,
      onDisconnected?: () => void,
    ) {
      let stopped = false;
      let connected = false;
      const controller = new AbortController();
      void (async () => {
        while (!stopped) {
          try {
            const requestedBeforeDiscovery = target.info;
            const eventInfo = readDaemonInfo();
            if (!eventInfo?.authToken) throw new Error("gateway discovery is unavailable");
            const response = await fetch(`http://127.0.0.1:${eventInfo.port}/events`, {
              headers: { authorization: `Bearer ${eventInfo.authToken}` },
              signal: controller.signal,
            });
            if (!response.ok) {
              if (response.status === 401) onUnavailable();
              throw new Error(`gateway /events: ${response.status}`);
            }
            const reader = response.body?.getReader();
            if (!reader) throw new Error("gateway event stream has no body");
            adoptDiscoveredTarget(target, requestedBeforeDiscovery, eventInfo);
            connected = true;
            try { onConnected?.(); } catch { /* connection observers are fail-isolated */ }
            const decoder = new TextDecoder();
            let buffer = "";
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              buffer += decoder.decode(chunk.value, { stream: true });
              let boundary = buffer.indexOf("\n\n");
              while (boundary !== -1) {
                const frame = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                for (const line of frame.split("\n")) {
                  if (!line.startsWith("data: ")) continue;
                  try { listener(JSON.parse(line.slice(6)) as GatewayEvent); } catch { /* malformed frame */ }
                }
                boundary = buffer.indexOf("\n\n");
              }
            }
          } catch {
            // The daemon may be replacing itself; reconnect until this client closes.
          }
          if (connected && !stopped) {
            connected = false;
            try { onDisconnected?.(); } catch { /* connection observers are fail-isolated */ }
          }
          if (!stopped) await sleep(1_000);
        }
      })();
      const stop = (): void => { stopped = true; controller.abort(); subscriptions.delete(stop); };
      subscriptions.add(stop);
      return stop;
    },
    close() {
      for (const stop of subscriptions) stop();
    },
  };
}

/** Production surfaces require the daemon; there is deliberately no embedded-store mode. */
export function resolveBackend(): Promise<GatewayApi> {
  if (memo) return memo;
  let candidate: Promise<GatewayApi>;
  candidate = connectGateway(() => {
    if (memo === candidate) memo = null;
  }).then((gateway) => {
    if (!gateway) throw new Error("Owner Operator daemon is not ready");
    return gateway;
  }).catch((error) => {
    if (memo === candidate) memo = null;
    throw error;
  });
  memo = candidate;
  return candidate;
}
