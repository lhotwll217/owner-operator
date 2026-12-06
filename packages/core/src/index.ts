// Owner Operator — shared domain model.
//
// UI-INDEPENDENT by design: the gateway *produces* this data; every surface (widget,
// terminal, web, another agent, a script) *consumes* it. No colors, no layout, no terminal, no
// engine deps. This is the contract the daemon and all renderers agree on.

// Ambient caller and agent environment keys shared by CLI, daemon, test runner, and evals.
export {
  AMBIENT_AGENT_ENV,
  CALLER_SESSION_ENV,
  scrubAmbientAgentEnv,
  withoutAmbientAgentEnv,
} from "./caller-env.mjs";
export type { AmbientAgentEnvKey, CallerSessionEnvKey } from "./caller-env.mjs";

// The privacy blacklist: repos/paths the owner declared off-limits — enforced at the
// scan (discovery), the store seam (writes), and the open-time purge. See blacklist.mjs.
export { loadBlacklist, isBlacklisted, pathIdentities, pathSlugs } from "./blacklist.mjs";
export type { Blacklist } from "./blacklist.mjs";

// Where local agent sessions live — the (source, root) dirs the scan and monitor share, with
// owner overrides from session_sources.json. One source of truth so they can't drift.
export {
  AGENT_HARNESS_DESCRIPTORS,
  KNOWN_AGENT_HARNESSES,
  KNOWN_SESSION_SOURCES,
  KNOWN_TRANSCRIPT_FORMATS,
  SESSION_SOURCE_DESCRIPTORS,
  assertTranscriptFormatCoverage,
  loadMonitoredTranscriptStores,
  loadSessionSources,
  loadTranscriptAccess,
  loadTranscriptStores,
  ownerOperatorTranscriptStore,
} from "./session-sources.mjs";
export type {
  AgentHarnessDescriptor,
  AgentHarnessId,
  SessionSource,
  SessionRoot,
  SessionSourceDescriptor,
  TranscriptFormat,
  TranscriptStore,
} from "./session-sources.mjs";

export { openCodeDatabasePath } from "./opencode-sessions.mjs";

// Transcript transport context must not become a visible topic. Shared by the scanner and
// durable state projection so legacy rows follow the current classification too.
export { isSessionBoilerplate } from "./session-text.mjs";

// Interactive GUI hosts (Conductor/Superset drive the SDK, PostHog Code ACP) — the single
// source of truth that keeps a deliberately-launched session from being hidden as an SDK
// worker. Read by the scan's launch-mode classifier and app detection. See gui-hosts.mjs.
export { loadGuiHosts, guiHostForCwd, interactiveHost } from "./gui-hosts.mjs";
export type { GuiHost } from "./gui-hosts.mjs";

export {
  KNOWN_SESSION_HOSTS,
  REVIEWED_SESSION_HOSTS,
  SESSION_HOST_DESCRIPTORS,
  loadSessionHosts,
  sessionHostFor,
  sessionHostForCwd,
} from "./session-hosts.mjs";
export type { SessionHost, SessionHostDescriptor, SessionHostId, SessionIdentity } from "./session-hosts.mjs";

// Owner settings — scalar knobs (today the active-thread window) from settings.json, later set
// in onboarding. The window grammar (parseWindowMs) is shared so the scan's cutoff and the
// settings validator can't drift. See settings.mjs.
export {
  loadActiveWindow,
  parseWindowMs,
  isWindowSpec,
  DEFAULT_ACTIVE_WINDOW,
  DEFAULT_AGENT_RUN_EVENT_LOG_MAX_BYTES,
  isEventLogMaxBytes,
  loadAgentRunEventLogMaxBytes,
  DEFAULT_ALLOWED_RUN_ORIGINS,
  loadAllowedRunOrigins,
} from "./settings.mjs";

export {
  DEFAULT_PERMISSION_MODE,
  DEFAULT_SKILL_POLICY,
  DEFAULT_TOOL_POSTURE,
  USER_HARNESS_PREFERENCES_TEMPLATE,
  ensureOwnerOperatorWorkspace,
  loadHarnessSettings,
  ownerOperatorPaths,
  saveHarnessSettings,
  isPermissionMode,
} from "./harness.mjs";
export type {
  HarnessSettings,
  OwnerOperatorPaths,
  PermissionMode,
  SkillPolicy,
} from "./harness.mjs";

// The owner-approved per-harness model/effort a delegated run falls back to. Separate from the
// user harness preferences (owner-written task routing) and the run ledger (what actually ran).
export {
  approveDelegatedBaseline,
  loadDelegatedBaseline,
  loadDelegatedBaselines,
} from "./delegated-baselines";
export type {
  DelegatedBaseline,
  DelegatedBaselineApproval,
  DelegatedBaselines,
} from "./delegated-baselines";

export { reconcilePermissionSettings, savePermissionMode } from "./permissions.mjs";
export type {
  PiDenyRule,
  PiPermissionConfig,
  PiPermissionPatternMap,
  PiPermissionState,
} from "./permissions.mjs";

// First-run setup's dependency-light config API: validated writers, versioned marker, and bounded
// source detection. The interactive flow is one client; scripts can call the same seam.
export {
  ONBOARDING_VERSION,
  ONBOARDING_STEPS,
  detectPiConfiguration,
  detectSessionSourceCandidates,
  detectSessionHostCandidates,
  importPiConfiguration,
  isOnboarded,
  loadPiImportDecision,
  markOnboardingStep,
  markOnboarded,
  pendingOnboardingSteps,
  addBlacklistEntries,
  addSessionRoot,
  saveSessionRoots,
  saveTranscriptAccess,
  saveSessionHostRoots,
  sessionCatalogReviewContract,
  recordPiImportDecision,
  disableSessionSource,
  saveActiveWindow,
  detectSources,
  summarizeDetectedSources,
} from "./onboarding.mjs";
export type {
  DetectedRoot,
  DetectedSource,
  OnboardingStep,
  PiConfigurationDetection,
  SessionSourceCandidate,
  SessionSourceDetectionOptions,
} from "./onboarding.mjs";
export type { SessionHostCandidate } from "./onboarding.mjs";

// Thread status & the lo-fi state machine — model-free, polled, persisted. See status.ts.
export * from "./status";

// Session-state data model: digest metadata + live status (+ cached model details), with the
// display order all surfaces share. See session-state.ts.
export * from "./session-state";

// Typed schedules, payloads, tool ids, and durable run outcomes.
export * from "./scheduling";

// Delegated runs: lifecycle, per-harness capability records, and the launcher seam.
export * from "./agent-runs";
export * from "./worktrees";
export * from "./events";

// The daemon wire protocol: endpoints, schedules/triggers, and push events — the contract
// every surface speaks to the one state-owning process. See protocol.ts.
export * from "./protocol";
