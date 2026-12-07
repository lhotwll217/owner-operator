import { statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  loadActiveWindow,
  loadMonitoredTranscriptStores,
  isOnboarded,
  openCodeDatabasePath,
  parseWindowMs,
  type ScanRow,
  type SessionStateRow,
  type ThreadEnrichment,
  type EnrichmentCandidate,
} from "@owner-operator/core";
import type { State } from "../state/state";
import { ClaudeDesktopSessions } from "./claude-desktop-sessions";
import { runTranscriptScan } from "./scan";

export interface SessionMonitorOptions {
  since?: string;
  limit?: number;
  intervalMs?: number;
  debounceMs?: number;
  scan?: (since: string, limit: number, files?: readonly string[]) => Promise<ScanRow[]>;
  /** Enrichment calls in flight at once. */
  enrichConcurrency?: number;
  enrich?: (candidate: EnrichmentCandidate) => Promise<ThreadEnrichment>;
  canEnrich?: () => boolean;
  logger?: (record: SessionMonitorLogRecord) => void;
  /** Claude desktop session records, the source of Claude rows' deep links. */
  claudeDesktop?: Pick<ClaudeDesktopSessions, "links">;
}

export enum SessionMonitorLogEvent {
  PollFailed = "poll-failed",
  EnrichmentFailed = "enrichment-failed",
  EnrichmentDiscarded = "enrichment-discarded",
}

export interface SessionMonitorLogRecord {
  event: SessionMonitorLogEvent;
  error: string;
}

const NO_CUTOFF = "1970-01-01";
const TRANSCRIPT_FILE = /\.(?:jsonl|ndjson|json)$/;

async function scanTranscripts(since: string, limit: number, files: readonly string[] = []): Promise<ScanRow[]> {
  if (!isOnboarded()) return [];
  const parsed = await runTranscriptScan([
    "--since", since, "--limit", String(limit), "--sample", "0", "--all",
  ], files);
  return parsed.threads.map((thread): ScanRow => ({
    id: String(thread.id),
    source: String(thread.source ?? ""),
    repo: String(thread.repo ?? ""),
    ...(typeof thread.project === "string" ? { project: thread.project } : {}),
    ...(typeof thread.file === "string" ? { transcriptPath: thread.file } : {}),
    app: String(thread.ui ?? ""),
    topic: String(thread.topic ?? ""),
    lastRole: String(thread.lastRole ?? ""),
    createdAt: String(thread.createdAt ?? ""),
    lastMessageAt: String(thread.lastMessageAt ?? ""),
    secondsSinceLastMessage: Number(thread.secondsSinceLastMessage ?? 0),
    secondsSinceActivity: Number(thread.secondsSinceActivity ?? thread.secondsSinceLastMessage ?? 0),
    working: Boolean(thread.working),
    turnEnd: thread.turnEnd ?? null,
    link: typeof thread.link === "string" ? thread.link : null,
    ...(typeof thread.diffAdded === "number" ? { diffAdded: thread.diffAdded } : {}),
    ...(typeof thread.diffDeleted === "number" ? { diffDeleted: thread.diffDeleted } : {}),
    automated: Boolean(thread.automated),
    surface: thread.surface ?? null,
    ...(thread.lastReplyAt ? { lastReplyAt: thread.lastReplyAt, lastReplyText: thread.lastReplyText } : {}),
    ...(thread.lastTurnState !== undefined ? { lastTurnState: thread.lastTurnState } : {}),
  }));
}

/** Session ingestion and asynchronous reconciliation through State. */
export class SessionMonitor {
  private timer: NodeJS.Timeout | null = null;
  private debounce: NodeJS.Timeout | null = null;
  private watchers = new Map<string, FSWatcher>();
  private transcriptWatchers = new Map<string, FSWatcher>();
  /** Transcripts within the active window that are not yet a visible session's: each one the store
   * watch reported, or found in a store when its watch went live. */
  private discovered = new Set<string>();
  private watching = false;
  private watchRoots: readonly string[] | undefined;
  private polling = false;
  private fullScanPending = false;
  private pendingFiles = new Set<string>();
  private enriching = false;
  private enrichAgain = false;
  private readonly logger: (record: SessionMonitorLogRecord) => void;
  private readonly claudeDesktop: Pick<ClaudeDesktopSessions, "links"> | null;
  current: SessionStateRow[] = [];

  constructor(private readonly state: State, private readonly options: SessionMonitorOptions = {}) {
    this.logger = options.logger ?? (() => undefined);
    // The desktop index reads the owner's real records, so by default it rides with the real
    // transcript scan; an injected scan is a fixture and gets no links unless they are injected too.
    this.claudeDesktop = options.claudeDesktop ?? (options.scan ? null : new ClaudeDesktopSessions());
  }

  /** A full scan of every monitored store, or with `files` only the transcripts that changed. */
  async poll(files: readonly string[] = []): Promise<SessionStateRow[]> {
    if (this.polling) {
      if (!files.length) this.fullScanPending = true;
      for (const file of files) this.pendingFiles.add(file);
      return this.current;
    }
    this.polling = true;
    try {
      // A newly watched store may already hold sessions no watch reported.
      const scope = this.armWatchers() ? [] : files;
      const scan = this.options.scan ?? scanTranscripts;
      const rows = await scan(this.options.since ?? loadActiveWindow(), this.options.limit ?? 0, scope);
      if (!scope.length) {
        const missedByWindow = this.state.transcriptPathsToRevisitExcept(new Set(rows.flatMap((row) => row.transcriptPath ?? [])));
        if (missedByWindow.length) rows.push(...await scan(NO_CUTOFF, 0, missedByWindow));
      }
      const claudeIds = rows.filter((row) => row.source === "claude").map((row) => row.id);
      const desktop = this.claudeDesktop && claudeIds.length ? await this.claudeDesktop.links(claudeIds) : new Map<string, string>();
      this.state.recordPoll(desktop.size ? rows.map((row) => {
        const link = desktop.get(row.id);
        return link ? { ...row, link } : row;
      }) : rows);
      this.current = this.state.listCurrentSessionState();
      this.watchTranscripts();
      this.scheduleEnrichment();
      return this.current;
    } finally {
      this.polling = false;
      if (this.fullScanPending) {
        this.fullScanPending = false;
        this.pollInBackground();
      } else if (this.pendingFiles.size) this.scheduleReconcile();
    }
  }

  /** A full scan now, then a tick that rescans everything when no watch is armed or a store root
   * has appeared since, and otherwise only reassesses working sessions on their cadence. */
  start(): void {
    if (this.timer) return;
    this.pollInBackground();
    this.timer = setInterval(() => {
      if (this.armWatchers() || !this.watchers.size) this.pollInBackground();
      else this.scheduleEnrichment();
    }, this.options.intervalMs ?? 15_000);
    this.timer.unref?.();
  }

  watch(roots?: readonly string[]): void {
    this.watching = true;
    this.watchRoots = roots ? [...roots] : undefined;
    this.armWatchers();
  }

  /** Watches each store root not watched yet, so a root created after start is watched from the
   * next attempt on. True when one was newly armed. */
  private armWatchers(): boolean {
    if (!this.watching) return false;
    const before = this.watchers.size;
    const stores = this.watchRoots ? [] : isOnboarded() ? loadMonitoredTranscriptStores() : [];
    const watchedRoots = this.watchRoots ?? stores.map((store) => store.root);
    for (const root of new Set(watchedRoots)) {
      const armed = this.arm(root, { recursive: true }, (file) => {
        if (!TRANSCRIPT_FILE.test(file)) return;
        this.discovered.add(join(root, file));
        this.scheduleReconcile(join(root, file));
      });
      if (armed) this.runInBackground(SessionMonitorLogEvent.PollFailed, () => this.discoverExisting(root));
    }
    // OpenCode writes each turn to its database or WAL; the scan then re-reads its sessions. The
    // `-shm` index changes on every read, the scan's own included, so it never triggers one.
    const databases = stores.filter((store) => store.format === "opencode").map((store) => openCodeDatabasePath(store.root));
    for (const database of new Set(databases)) {
      const written = new Set([basename(database), `${basename(database)}-wal`]);
      this.arm(dirname(database), {}, (file) => {
        if (written.has(file)) this.scheduleReconcile(database);
      });
    }
    return this.watchers.size > before;
  }

  /** True when a watch on `path` was newly armed. */
  private arm(path: string, options: { recursive?: boolean }, onFile: (file: string) => void): boolean {
    if (this.watchers.has(path)) return false;
    try {
      const watcher = fsWatch(path, options, (_event, file) => {
        if (typeof file === "string") onFile(file);
      });
      watcher.on("error", () => undefined);
      watcher.unref?.();
      this.watchers.set(path, watcher);
      return true;
    } catch {
      // A missing root is retried on the next tick.
      return false;
    }
  }

  /** The store watch never reports a transcript created before it went live, and one still too
   * short to name a session is not found by a scan either, so each recent one gets its own watch. */
  private async discoverExisting(root: string): Promise<void> {
    const cutoff = this.activeCutoff();
    const files = await readdir(root, { recursive: true }).catch(() => []);
    const recent = await Promise.all(files.filter((file) => TRANSCRIPT_FILE.test(file)).map(async (file) => {
      const path = join(root, file);
      const modified = await stat(path).then((stats) => stats.mtimeMs, () => -Infinity);
      return modified >= cutoff ? path : null;
    }));
    if (!this.watching) return;
    for (const path of recent) if (path) this.discovered.add(path);
    this.watchTranscripts();
    if (this.pendingFiles.size) this.scheduleReconcile();
  }

  private activeCutoff(): number {
    return parseWindowMs(this.options.since ?? loadActiveWindow(), Date.now()) ?? 0;
  }

  /** The store watch (FSEvents on macOS) reports a write through a held-open descriptor only when
   * the file closes, and Codex App holds each rollout open for the life of the app session. A watch
   * on the file itself (kqueue) reports every write, so each visible session's transcript gets one,
   * and so does each new transcript the store reported before it held enough to name a session. */
  private watchTranscripts(): void {
    if (!this.watching) return;
    const visible = new Set(this.state.visibleTranscriptPaths());
    const cutoff = this.activeCutoff();
    for (const path of this.discovered) {
      if (visible.has(path) || modifiedAt(path) < cutoff) this.discovered.delete(path);
    }
    const paths = new Set([...visible, ...this.discovered]);
    for (const [path, watcher] of this.transcriptWatchers) {
      if (!paths.has(path)) this.unwatchTranscript(path, watcher);
    }
    for (const path of paths) {
      if (this.transcriptWatchers.has(path)) continue;
      try {
        const watcher = fsWatch(path, (event) => {
          // A replaced or removed file keeps no watch; the poll this schedules re-arms a live one.
          if (event === "rename") this.unwatchTranscript(path, watcher);
          this.scheduleReconcile(path);
        });
        watcher.on("error", () => {
          this.unwatchTranscript(path, watcher);
          this.scheduleReconcile(path);
        });
        watcher.unref?.();
        this.transcriptWatchers.set(path, watcher);
        // A write between this poll's read and the watch going live was reported to no one.
        this.pendingFiles.add(path);
      } catch {
        // Not a file on disk (an OpenCode `<db>#<id>` session, or one already removed).
      }
    }
  }

  private unwatchTranscript(path: string, watcher: FSWatcher): void {
    watcher.close();
    if (this.transcriptWatchers.get(path) === watcher) this.transcriptWatchers.delete(path);
  }

  /** The first change starts the flush and later ones join it, so a transcript written more often
   * than the debounce cannot hold back every other session's change. */
  scheduleReconcile(file?: string): void {
    if (file) this.pendingFiles.add(file);
    if (this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      const files = [...this.pendingFiles];
      this.pendingFiles.clear();
      this.pollInBackground(files);
    }, this.options.debounceMs ?? 600);
    this.debounce.unref?.();
  }

  private pollInBackground(files: readonly string[] = []): void {
    this.runInBackground(SessionMonitorLogEvent.PollFailed, () => this.poll(files));
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    this.timer = null;
    this.debounce = null;
    this.pendingFiles.clear();
    this.fullScanPending = false;
    this.watching = false;
    this.watchRoots = undefined;
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.discovered.clear();
    for (const watcher of this.transcriptWatchers.values()) watcher.close();
    this.transcriptWatchers.clear();
  }

  private scheduleEnrichment(): void {
    if (this.options.canEnrich?.() === false || !this.options.enrich) return;
    if (this.enriching) { this.enrichAgain = true; return; }
    this.enriching = true;
    queueMicrotask(() => this.runEnrichmentInBackground());
  }

  private runEnrichmentInBackground(): void {
    this.runInBackground(SessionMonitorLogEvent.EnrichmentFailed, () => this.drainEnrichment());
  }

  private runInBackground(event: SessionMonitorLogEvent, work: () => Promise<unknown>): void {
    void work().catch((error) => {
      this.logger({
        event,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async drainEnrichment(): Promise<void> {
    try {
      // One snapshot, one attempt per thread per pass: a candidate whose result is
      // rejected or whose call fails waits for the next poll instead of retrying in a
      // tight loop, and one failing thread cannot block the rest. A poll that lands
      // mid-pass gets its own pass afterwards instead of waiting for the next tick.
      do {
        this.enrichAgain = false;
        const queue = this.state.listEnrichmentCandidates().filter((candidate) => candidate.lastMessageAt);
        const workers = Math.min(this.options.enrichConcurrency ?? 10, queue.length);
        await Promise.all(Array.from({ length: workers }, async () => {
          for (let candidate = queue.shift(); candidate; candidate = queue.shift()) await this.enrichOne(candidate);
        }));
      } while (this.enrichAgain);
    } finally {
      this.enriching = false;
    }
  }

  private async enrichOne(candidate: EnrichmentCandidate): Promise<void> {
    if (!this.options.enrich) return;
    try {
      const details = await this.options.enrich(candidate);
      if (!this.state.appendEnrichment(candidate.id, details, candidate.lastMessageAt!, candidate.children)) {
        this.logger({
          event: SessionMonitorLogEvent.EnrichmentDiscarded,
          error: `stale sample discarded for ${candidate.id}`,
        });
      }
    } catch (error) {
      this.logger({
        event: SessionMonitorLogEvent.EnrichmentFailed,
        error: `${candidate.id}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}

function modifiedAt(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return -Infinity; }
}

export { scanTranscripts };
