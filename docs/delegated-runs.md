---
title: "Sub-agents and delegated runs"
summary: "Owner Operator-issued sub-agents: tracking boundaries, lifecycle, harness seam (ACP), retry, and resume"
read_when:
  - Understanding sub-agents, child agents, or delegated work
  - Determining whether child work is tracked in the run ledger, session state, or widget
  - Launching, inspecting, or debugging a delegated agent run
  - Changing the run lifecycle, the ACP launcher, or how runs are presented
---

# Sub-agents and delegated runs

**Sub-agent** is the broad relationship: an agent launched to help another agent. Owner Operator
uses the narrower term **delegated run** for a child execution its daemon issues and owns through
the AgentRun launch path. `oo runs delegate`, run from the Operator's own bash
([ADR 0001](../adr/0001-agent-uses-its-own-cli.md)), is the Operator-facing route; authenticated
Gateway clients can use the same path directly. The child is a session of its selected harness; the
delegated run is OO's durable lifecycle record for that execution. The explicit supported roster
lives in [`AgentRunHarness`](../packages/core/src/agent-runs.ts).

This distinction matters because a harness can launch its own native sub-agents without OO.
Those helpers are sub-agents, but they are not OO-delegated runs and never enter OO's run ledger.
A **schedule run** is a separate domain object; the delegated-run name does not imply that
schedules or triggers launch sub-agents.

Owner Operator launches child coding agents as durable, daemon-owned
**delegated runs** ([#69](https://github.com/lhotwll217/owner-operator/issues/69)). A run is
tracked with explicit retry/resume relationships, durable status, controls, and presentation — never inferred from
transcript activity. The domain terms live in [CONTEXT.md](../CONTEXT.md).

The daemon owns execution; the executor extends the scheduler's durable-run substrate rather
than adopting an orchestration framework. The child process is reached over the
[Agent Client Protocol](https://github.com/agentclientprotocol/agent-client-protocol) via
pinned [`acpx`](inspiration.md) — one protocol client for every harness.

```text
Operator bash (oo runs delegate / cancel / retry / resume)
        │  Gateway HTTP
   AgentRunExecutor ──── State (agent_runs ledger) ──── SSE agent-run.changed
        │
   ACP launcher (acpx) ──── child harness session
```

## Tracking boundary

Run ownership, transcript observation, and widget visibility are separate:

| Work | `agent_runs` ledger | `/session-state` | Widget |
|---|---|---|---|
| Child launched through OO's AgentRun path (`oo runs delegate` or Gateway) | Always; this is the canonical OO-issued marker | While the run is live, as its thread when shown, joined by `child_session_id`, and as a ledger row otherwise | Normal session row nested beneath its visible parent |
| Harness-native sub-agent | Never | Harness-dependent: it may be folded into its parent, excluded as automated work, or admitted as an ordinary session | Mirrors session state; it has no OO lineage |
| Any agent launches a separate supported coding CLI | Only if the launch went through `oo runs delegate` | Its transcript may be discovered and admitted normally | An ordinary row, without OO lineage |
| Owner-origin Owner Operator conversation | Not a child run; its id may be recorded as a run's parent | Admitted from the product-owned transcript store as an ordinary root | Ordinary root with observed delegated children nested beneath it |

The ledger relationship is authoritative: a session is OO-delegated when its id matches an
`agent_runs.child_session_id`. Do not infer ownership from process ancestry, transcript location,
or activity. [`scan-active-transcripts.mjs`](../src/session-monitor/scan-active-transcripts.mjs)
owns the harness-specific admission, folding, and automated-session policy; [sessions.md](sessions.md)
owns transcript identity and discovery.

## Lifecycle

`pending → running → { completed | failed | cancelled | interrupted | lost }`.

- **Terminal states are monotonic.** Retry and resume each create a new row; reopening a terminal
  row would erase one paid turn's history. Retry links the new row to the unsuccessful run whose
  task it reruns; resume links the new row to the terminal run after which it sends a new task.
  The exact ledger-column contract lives in
  [schema docs](../src/state/schema-docs.ts). The
  [domain contract](../packages/core/src/agent-runs.ts) derives runtime turn intent from those
  relationships and fails closed when either is inconsistent.
- **Retry and resume are distinct controls.** Retry reruns the same task after `failed`,
  `interrupted`, or `lost`; resume requires a new task after any terminal outcome. The
  [`oo runs` verbs](../src/cli/operations/runs.ts) own their inputs, while
  [Continuation](../src/agent-runs/continuation.ts) owns eligibility for both the executor and the
  view, including saved-record recovery and the workspace check.
- **Resume continues saved work after any terminal outcome.** Supply a new task, including an
  instruction to continue when the goal is unchanged. Both saved conversation identities and the
  original workspace must still be available. Prompt acknowledgement is per-turn evidence, not
  a continuation prerequisite: a run cancelled or failed after saving a session can resume even
  when `prompt_submitted` is false. ACP reload must validate the exact saved record and child identity.
  A startup failure with no saved session cannot resume.
  Use the latest run in the conversation; an already retried or resumed run cannot branch it.
  A reload failure stays explicit. Starting a fresh delegate is a separate decision.
- **Startup retry checks for a saved ACP record.** A failed run without a recorded child identity
  may still have an ACP record saved before the run row was updated. Retry recovers that identity
  and reloads the conversation. If no record exists, the explicit retry starts a fresh conversation
  with the original task. A present but invalid record fails with its cause instead of silently
  starting fresh. Resume never substitutes a fresh conversation.
- **The protocol turn result finalizes a run**, never process exit alone. A completed ACP turn
  is `completed`; a cancelled turn is `cancelled`; a turn error or child death is `failed`.
  Cursor completes the protocol turn even when a step fails, sending the error as one final
  output chunk. A Cursor turn whose final chunk is `\n\nError: <Kind>Error: …` is `failed` with
  that line as its error. An answer that quotes the same line streams as model tokens and completes.
- **`interrupted`** is retryable: a graceful daemon shutdown mid-run, or a restart reconciling a
  row left `running` by a crash, lands here. The child identity is preserved for retry.
- **`lost`** is assigned only by the reconciliation sweep: a `running` row with no live
  in-process turn and no activity inside the grace window. Liveness is the executor's active-turn
  set plus durable rows — persisted metadata alone never keeps a run alive, and a live turn is
  never reclaimed. A failed ledger write during a turn (such as a full disk) is logged and dropped,
  never thrown into the launcher, so bookkeeping cannot end the child's work. A turn that ends
  while its final row cannot be written still stays `running` until the sweep finds it.

### Harness continuation

Resume attempts to load the saved conversation after any eligible terminal run.
Conversation retention has the harness-specific proof levels below. Resume uses the same
ACP loading path as a follow-up after completion. OO checks both conversation identities after
loading and fails with the harness and session in the error if loading fails. It never sends the
new task to a replacement conversation.

| Harness | Proof level | Cancellation and continuation |
| --- | --- | --- |
| Claude Code | Live recall with `opus[1m]` | The pinned adapter [interrupts the turn](https://github.com/agentclientprotocol/claude-agent-acp/blob/d571358e267ed21ed0ec9ec2622fda8935535d57/src/acp-agent.ts#L6398-L6413) and [loads or resumes the saved session](https://github.com/agentclientprotocol/claude-agent-acp/blob/d571358e267ed21ed0ec9ec2622fda8935535d57/src/acp-agent.ts#L2201-L2225). Exact model confirmation still applies after loading. |
| Codex | Live recall with `gpt-6-astra`, high effort | The pinned adapter [interrupts the session's active turn](https://github.com/agentclientprotocol/codex-acp/blob/b1b8490cd165c18626dc3fe83836cdacdef94cd3/src/CodexAcpServer.ts#L3376-L3385) and [restores the session](https://github.com/agentclientprotocol/codex-acp/blob/b1b8490cd165c18626dc3fe83836cdacdef94cd3/src/CodexAcpServer.ts#L791-L834). |
| Cursor | Protocol docs only; live recall blocked by authentication | Its native [ACP interface](https://prod.cursor.com/docs/cli/acp) supports `session/cancel` and `session/load`. Authentication must remain available. |
| OpenCode | Source plus fixture; v2.4.0 live `initialize` only; live recall blocked by subscription access | The v1 service [aborts the active turn](https://github.com/anomalyco/opencode/blob/16747470f976aca3d362ad730bcd3fe82ecc2c9a/packages/opencode/src/acp/service.ts#L351-L354) and [loads saved messages](https://github.com/anomalyco/opencode/blob/16747470f976aca3d362ad730bcd3fe82ecc2c9a/packages/opencode/src/acp/service.ts#L211-L236). OO also requires the saved session's continuation capabilities, as described [below](#opencode). |
| Antigravity | Live `initialize` only; continuation unproven | `agy acp` (CLI 1.5.13) advertises `loadSession` and `sessionCapabilities.resume`. |

The opt-in [live cancellation test](../src/agent-runs/resume-cancelled.live.test.ts) drives
`oo runs delegate`, `cancel`, and `resume` through a separate daemon and temporary `OO_HOME`.
It uses the selected harness's existing authentication. The child cwd is the temporary root,
which contains `OO_HOME` and the token-bearing `state.db`; it is not an empty directory. It cancels
a sleep tool call, then requires recall of a random token omitted from the resume prompt.
The resumed turn must make zero tool calls, so the memory check cannot read the token from disk.
The test also checks both identities and the original cancelled row, and closes only its own
daemon. Run it with the explicit harness and model variables in [testing.md](testing.md).

## Live state and clients

The ledger is a live, durable projection—not just a final result:

1. Launch persists and returns a `pending` row.
2. Queue claim records `running` and `started_at`.
3. ACP session creation records `child_session_id` and `acpx_record_id`.
4. ACPX `promptStarted` records `prompt_submitted`; session identity alone never establishes it.
5. Non-thought ACP text, status, and tool-call events replace `activity` with a bounded preview
   and advance `last_activity_at`.
6. Turn completion records the terminal status, `finished_at`, bounded `result_tail`, and `error`.

**Event log.** Separately from the `activity` preview, every ACPX `AcpRuntimeEvent` the child
emits (`text_delta`, including thought, `status`, `tool_call`) is stored verbatim and in order in
`agent_run_events`, and every finalization path (completion, cancel, timeout, daemon stop, restart
interruption, the lost sweep) appends one terminal record shaped like ACPX's
`AcpRuntimeTurnResult`: `{"type":"result","runId","status","error"?}` with the run's own terminal
status, committed in the same SQLite savepoint as the terminal row. Retention defaults to ACPX's own session event-log default of 5 × 64 MiB per run
([`event-log.ts`](https://github.com/openclaw/acpx/blob/fd173f04aa1b56f9e3f5ca5190c034ddcae28792/src/session/event-log.ts#L5-L6));
the owner can set another per-run byte budget as `agentRunEventLogMaxBytes` in
`$OO_HOME/settings.json` (a positive integer, read at daemon start; any other value is logged as
`setting-rejected` and the default applies). Past the budget the oldest events go first and the
terminal record is never evicted. Sequence numbers come from a per-run counter
(`agent_run_event_sequences`), so eviction never reuses one a follower has already seen.

`GET /agent-runs/:id/events` is an SSE route that replays the log from the start (or after
`Last-Event-ID` / `?after=`, one `id:` per stored sequence number) and tails it until the terminal
record; `?follow=0` returns the log so far. Rows are read lazily and written until the socket
pushes back, then the route waits for drain, so a slow reader never makes the daemon buffer the
log. A result is synthesized only for a run finalized before event logs existed. It is additive: `GET /events` still carries only
invalidation kinds. `oo runs delegate` and `oo runs logs --follow` stream this route
([cli.md](cli.md)); a detached or killed CLI never affects the daemon-owned run.

Every successful mutation publishes an `agent-run.changed` invalidation. Gateway SSE deliberately
carries only the event kind; clients refetch `/agent-runs` or `/agent-runs/:id` for durable truth.
A client that renders activity should coalesce refetches because a verbose child can produce many
ACP deltas.

Client behavior follows the same invalidation/refetch contract:

- **Interactive TUI:** each open parent thread lists its complete fleet by `parentThreadId` before
  opening one Gateway subscription, then lists again after attachment to close the snapshot gap.
  Initial and replacement SSE connections invalidate the fleet. `ParentRunSession` coalesces
  invalidations with an in-flight/dirty refetch rule and delivers terminal completions into the
  parent conversation. State projects the parent as working while a delegated run below it is pending or running.
- **Headless chat:** opening or resuming a parent thread starts the same `ParentRunSession` and Pi
  completion adapter. Initial completion delivery is unbatched and
  awaited before the explicit prompt, and shutdown drains current delivery before closing the
  subscription, so a short-lived process cannot strand a retained terminal row.
- **Widget:** its live delegated-run client behavior is owned by [Widget](widget.md).
- **RPC:** Owner Operator does not expose a Pi RPC frontend today. A future conversation UI can
  use RPC for turns and tool events, but background runs should remain a Gateway resource so they
  outlive the tool call, parent conversation, and UI process.

The reusable status categories, bounded detail, ordering, controls, and completion envelope live
in the dependency-free `@owner-operator/core/agent-state` export. The Gateway `/agent-state`
resource retains the run projection. Pi completion delivery uses the shared completion envelope.

## Execution

- **Background by default for agents.** Under `OO_AGENT=1` or an ACP run lease, `oo runs delegate` records the
  durable `pending` row and returns immediately; the parent session is never frozen. The result is
  carried by the ledger, not the parent bash call. Completion reaches the Operator through its
  subscription, without polling. An ACP parent receives the pending child id and can finish that
  turn with work still pending. When its nested child conversations finish, the daemon resumes the
  same saved parent conversation with bounded, untrusted child evidence. The follow-up includes
  outcome counts and scoped `oo runs` retrieval instructions when details exceed its total budget.
  The ledger records which child run IDs the follow-up carries; prompt submission confirms delivery
  for restart-safe deduplication. An interrupted follow-up that never submitted its prompt gets one
  automatic retry. Failed starts retain evidence for explicit retry or corrected resume; owner
  cancellations retain it for explicit resume and never restart automatically. The follow-up waits
  for an active parent turn to end. The [nested planner](../src/agent-runs/nested-planner.ts) decides
  which follow-ups are owed and builds their evidence; the executor creates them. Owner and outside
  callers stream the child until it finishes unless they pass `--no-wait`. A coding session the
  owner drives is not woken by the daemon, so it runs `delegate`, or `logs --follow <id>` after
  `--no-wait`, as a background shell command that exits when the run ends. Whether that exit wakes
  an idle session is up to its harness: verified for Claude Code only, unverified for Codex,
  Cursor, OpenCode, and Antigravity.
- **Retry and resume re-enter the ordinary lifecycle.** The
  [executor](../src/agent-runs/executor.ts) creates the successor row that Continuation's verdict
  describes, and the [ACP launcher](../src/agent-runs/acp-launcher.ts) proves exact available
  record/session identity before sending the turn. The view reads the same verdict, so a client is
  never offered a control the executor would refuse. Both controls fail closed rather than
  substituting a fresh context.
- **Workspace follows the root's durable selection.** Immediately before an omitted-cwd launch
  with a parent session, `oo runs delegate` resolves that parent's selection through the Gateway
  (`GET /worktrees/resolve-cwd`), using the shell cwd as the fallback. A worktree selected earlier
  in the same model turn therefore wins before the post-turn runtime rebind; an unavailable or
  mismatched selection fails closed. An explicit absolute `--cwd` remains exact, and a relative
  one resolves from the shell cwd. The initial child row records the resolved absolute path, and
  retry/resume copy that immutable cwd from the original run lineage.
- **Concurrency** is capped at 50 running daemon-wide; launches beyond the cap stay
  `pending` and start as slots free, claimed one row at a time under the cap in a single
  transaction so a race can never overshoot.
- **Owner Operator owns the deadline.** The executor aborts on its own per-run timeout so a
  launcher-side timeout after partial output can never read as success.
- **Depth is capped at 5.** An Operator launch is depth 1. A child may delegate through
  `OO_AGENT=1 oo runs delegate --from-session <its child session id>` at the next depth; the executor
  rejects depth 6, whatever the run's role. Untracked harness-native and background agents remain
  outside the delegated-run ledger.
- **Role is opt-in and fixed at launch** (`oo runs delegate --role <name>`, stored as `role` and
  copied by retry and resume). A role is configuration: it exists only while
  `$OO_HOME/workspace/roles/<name>/prompt.md` holds text, so adding a role is adding that file.
  The code knows no role names. `oo runs delegate --help` lists the configured roles, `--role`
  accepts only those, and with none configured the flag is not offered
  ([`runs.ts`](../src/cli/operations/runs.ts)). A role decides only the child's task message:

  | Role | Task message |
  |---|---|
  | none (plain run) | the task, verbatim, and nothing else |
  | `<name>` | the task, then that role's prompt with its run facts filled; the code adds no other text |

  A role adds no other constraint: the executor neither refuses a role's delegation nor limits
  its tools, and rejects depth 6 for every run.
- **A role run never goes out without its prompt.** Launch refuses a role whose `prompt.md` is
  missing or blank, writes no row, and names the configured roles. Each task message, including
  retry and resume, rereads the prompt, so edits apply to the next turn and the stored task stays
  unchanged. A prompt deleted after launch, an unreadable one, or one naming a fact the run lacks
  fails that turn before anything is sent ([`roles.ts`](../src/agent-runs/roles.ts)).
- **Run facts** a prompt can name: `{{session_id}}` (the child's own session id, for
  `--from-session`), `{{depth}}` (this run's delegation depth), and `{{max_depth}}` (5). Any other
  `{{name}}` fails the turn.
- **Starter roles.** The runtime ships no default prompt. Setup and `/onboarding` offer to copy
  the starter `implementor` and `worker` prompts from
  [`starter-roles/`](../src/agent-runs/starter-roles) into the workspace. The offer copies only
  roles with no prompt yet and never replaces one. The starter implementor may delegate with
  `--from-session {{session_id}}` below the maximum depth; the starter worker works directly.
- **Writing a prompt.** Every harness receives the same text, so a prompt names each file the
  child must read by absolute path. Name a skill's real path, not a symlink to it: a harness that
  resolves `..` without following the link loses the skill's relative links to its siblings.
- **Model** is pinnable per run (`oo runs delegate --model`), threaded to the child through ACP
  session options, and a caller pin always wins. When omitted, the launch resolves the
  owner-approved per-harness baseline from [launch configuration](../src/agent-runs/launch-config.ts)
  before creating the durable row. Under `OO_AGENT=1` a missing baseline refuses the launch
  (`AgentRunMissingBaseline.Ask`), so the Operator asks instead of inheriting an ambient harness
  default or inventing a product default. Any other caller resolves caller pin, then approved
  baseline, then the harness's own choice: a missing baseline launches unpinned, and the launcher
  records the model and thought level the harness confirms in `harnessIdentity`. The CLI never
  prints, accepts, or changes the baseline.
- **Cursor runs only Grok** (owner ruling 2026-11-21). The
  [ACP launcher](../src/agent-runs/acp-launcher.ts) chooses from the Grok ids the session
  advertises. An unpinned run takes the first one, not the Cursor account's default. An omitted
  `--model` never refuses, even under `OO_AGENT=1`, and ignores an approved non-Grok baseline; an
  approved Grok baseline's model still applies, but not its effort: Cursor's Grok ids carry their
  own reasoning effort and its session advertises no effort selector. A pin is an
  exact advertised id or its bracket-free name: `--model grok-4.7` selects
  `grok-4.7[context=256k,reasoning_effort=high,fast=true]`. Any other model fails the run before
  the task is sent. The names `cursor-agent --list-models` prints, such as `grok-4.7-medium`, are
  not ACP ids.
- **Reasoning effort** is pinnable per run (`--effort`), including explicit `null`
  (`--effort none`). Its canonical vocabulary lives in [`AgentRunEffort`](../packages/core/src/agent-runs.ts);
  resolution follows the same caller pin then approved-baseline order as model and lands in the
  durable row before launch. Legacy rows retain `NULL`; clients omit unknown effort instead of
  displaying a placeholder.
- **Effort application** is owned by the [ACP launcher](../src/agent-runs/acp-launcher.ts), which
  resolves only session-advertised config options and confirms the exact model plus any non-null
  effort before sending the task. The durable `effort_applied` field distinguishes recorded
  intent from confirmed application; its contract lives in [schema docs](../src/state/schema-docs.ts).
  Confirmed model and supported effort are recorded separately from the prelaunch request fields.
  Public `AgentRun` values expose one discriminated
  `harnessIdentity`: unobserved, model-only, effort-only, or model-and-effort. Empty status and
  wholly unsupported status decode as unobserved, so contradictory public representations cannot
  be constructed. The three SQL columns are only that value's storage encoding.
- **Process ownership is explicit on POSIX.** Before `acpx` can spawn, the launcher persists a
  lease and puts its unguessable id on a stable Owner Operator wrapper's command line. Normal
  completion closes the ACP process tree, then confirms every PID from the original tree is gone
  before releasing its lease; daemon startup reaps only orphaned trees whose
  live wrapper path and lease id both match. It fails closed on unavailable process listings and
  never claims an unowned harness or `acpx` process.

## Harness details

Before an implicit delegation, the Operator loads the bundled
[`select-harness-for-delegation`](../src/agent/skills/select-harness-for-delegation/SKILL.md)
skill. The skill owns preference interpretation, baseline and owner-defined task-role classification,
current-details consultation, exact identity selection, approved-baseline consent, and concise
identity reporting. A complete owner-supplied harness/model/effort choice—including explicit null
effort—bypasses selection and reaches `oo runs delegate` unchanged. The permanent product prompt owns
only that invocation and precedence rule.

`oo harness details` returns one namespaced snapshot: raw owner preferences, launch-authoritative
ACP capabilities, and provider account/allowance observations remain separate. The daemon observes
through `POST /harness-details`, so probe sessions are daemon children and daemon startup reaps a
probe orphaned by a crash. Each
observation's initialization, status read, and inspection are bounded separately, and the client
waits for all three plus cleanup (`HARNESS_OBSERVATION_*` in
[`agent-runs.ts`](../packages/core/src/agent-runs.ts)), so a slow but valid selection is never cut
off by the transport. A snapshot
carries a `baselineCandidate` only when `includeBaselineCandidates` is requested
(`--baseline-candidates`). Every supported
harness capability row comes from a disposable session through the same leased ACPX launch seam as
delegation and includes the complete advertised `SessionConfigOption[]` plus exact ACPX, adapter,
backend, resolution-source, and observation-time provenance. Provider-specific model projections
are not launch truth. [`src/agent-runs/harness-details.ts`](../src/agent-runs/harness-details.ts)
joins the isolated sources; the private
[ACP observer](../src/agent-runs/harness-details-acp-observer.ts) owns initialization, status
validation, timeout, termination, and throwaway-store cleanup. The CLI verb is a thin adapter.

Capability and account observation is read-only and ephemeral. Owner preferences live only at
`$OO_HOME/workspace/user-harness-preferences.md`; workspace setup seeds that file when absent and
never overwrites it.

- **No capability truth is stored.** No cache, polling, provider registry, or failure ledger. Every call
  re-observes, and a snapshot is only true as of its `observedAt`.
- **`null` means unknown; `[]` means observed-and-none.** A fact the harness exposes no surface for
  stays `null` rather than being inferred from documentation or pricing pages. Claude Code's ACP
  session supplies capabilities, while its plan and allowance remain unknown.
- **One source cannot erase another.** Each ACP harness and provider account surface is observed
  independently. A capability failure lands in that harness row and cannot erase owner
  preferences, another harness, or an account observation.
- **Percentages are subscription allowance**, never token counts and never list-price figures.
- **No selection happens here.** The snapshot reports facts and ranks nothing; choosing a
  harness or model is the caller's decision.

Codex account plan and allowance facts come from its first-party `codex app-server` JSON-RPC
surface. Its model list is not used as capability evidence; the disposable Codex ACP session owns
that namespace. The leased wrapper clears inherited `CODEX_PATH` for supported Codex ACP launches,
so the adapter always executes its package-lock dependency and the reported backend version cannot
describe a different binary than the session used.

Cursor account and authentication facts come from `cursor-agent about` and `cursor-agent status`.
Cursor speaks ACP natively — the capability observer and launcher run the same resolved local CLI
as `cursor-agent acp`, with no adapter package in between, and report that path-resolved binary's
version. The broader `cursor-agent models` account catalog is deliberately not read. Cursor
allowance windows have no CLI surface and stay honestly unknown. The CLI is signed into
whatever Cursor account is active on the machine; a delegated run bills that account and sends
the task's code to it. A launch can also fail with the server's own `ActionRequiredError` (for
example an unacknowledged data-retention prompt); the run's failure record carries that message
verbatim as an owner action.

Baseline-candidate discovery remains opt-in. It projects the unpinned disposable ACP observation's
current model and thought-level option as a *candidate*. A candidate is never saved: persisting a
delegated default requires explicit owner approval and is owned by the
[launch configuration](../src/agent-runs/launch-config.ts).

`oo harness propose` and `oo harness approve` are the narrow consent seam, both run by the daemon.
`propose <harness>` (`POST /harness-baseline/propose`) performs initial discovery or a refresh and
only compares the ephemeral candidate with the current approval. `approve <harness> --model <m>
--effort <e|none>` (`POST /harness-baseline/approve`) requires both values and stores exactly that
model and nullable effort in one atomically replaced file per harness under `delegated-baselines/`,
separate from the owner-edited user harness preferences and the run ledger. Declining a proposal
performs no write. Like every `oo` verb, approve runs without a permission prompt
([agent.md](agent.md#permissions)); the selection skill requires the owner's explicit approval first.

The probe session runs from `OO_HOME`, never the caller's working directory, so project-local
harness config cannot contaminate a global candidate. The active probe owns termination: timeout
requests close, then verifies the leased wrapper tree is absent before releasing its process lease
and disposable session directory. Failed verification retains both the lease and probe session
directory as termination evidence for startup orphan reaping; neither is presented as a usable
baseline candidate.

### OpenCode

OpenCode v1 and v2 share one `opencode` identity: v2 ships under the same `opencode` command
and native `acp` subcommand. OO runs that command through ACPX's registry override, resolving
`opencode` from PATH followed by `~/.opencode/bin` and `~/.local/bin`. Resolving the installed
executable instead of ACPX's default `npx -y opencode-ai acp` lets inspection report the actual
path and version without downloading a backend. The
[session scanner](../src/session-monitor/scan-active-transcripts.mjs) reads both generations'
sessions from `opencode.db` ([Sessions](sessions.md#opencode)).

Inspection and launch require a v1 or v2 version signature: bare `1.x.y`, or `opencode v1.x.y` or
`opencode v2.x.y`. Provenance includes the executable path, its real path, and verbatim version
output. This trusts the installed executable's output; an arbitrary wrapper can lie about its
identity or change after inspection, so it is not binary attestation. Unknown signatures, including
any other major version, fail explicitly. OO also clears inherited `OPENCODE_BIN_PATH` during
launch so the resolved executable remains the only OpenCode backend path. Provider accounts and
allowance stay unknown.

The observer exposes initialize capabilities retained by ACPX. The
[v1 ACP service](https://github.com/anomalyco/opencode/blob/16747470f976aca3d362ad730bcd3fe82ecc2c9a/packages/opencode/src/acp/service.ts#L112-L135)
advertises continuation; a live `initialize` from `opencode v2.4.0` advertised `loadSession` and
`sessionCapabilities.resume`. Source support and advertised models do not establish local installation,
authentication, model entitlement, or successful inference. Exact model IDs and nullable effort
use the shared selection contract above; no OpenCode-specific model catalog or effort translation
is applied.

For OpenCode controls, OO additionally reads the same child's retained ACPX initialize capabilities
before offering or creating retry/resume. Either `loadSession: true` or an advertised
`sessionCapabilities.resume` object permits continuation, matching ACPX's preference for resume.
Missing, mismatched or unreadable records, or absence of both methods, fail closed without a new
run row. This reuses ACPX 0.21.0's [file store](https://github.com/openclaw/acpx/blob/c0b9dfdfad12ed4fc000b8ef2efc4b5644f1c3dc/src/runtime/public/file-session-store.ts#L9-L47)
and [record encoding](https://github.com/openclaw/acpx/blob/c0b9dfdfad12ed4fc000b8ef2efc4b5644f1c3dc/src/session/persistence/serialize.ts#L1-L47);
there is no second capability store or ledger migration. The synchronous environment check keeps
eligibility and row creation together. At execution ACPX checks the current backend again, and OO
rejects a changed child identity. A capability change since the retained observation can still
fail the new attempt; the roster's boolean is only a harness-family allowance.

### Antigravity

ACPX's `antigravity` registry entry runs `agy_acp_server.par`, which the macOS CLI does not
install. OO resolves the installed `agy` from PATH followed by `~/.local/bin` and runs its `acp`
subcommand. Provenance records `agy --version`. The CLI is signed into whatever Google account is
active on the machine; a delegated run bills that account and sends the task's code to it.
Provider accounts and allowance stay unknown.

### Manual baseline-consent proof

Use a disposable home so discovery and approval cannot touch the owner's normal configuration.
This is a paid, real-harness check; it is not part of `npm test`.

```sh
PROOF_USER_HOME="$(mktemp -d)"
PROOF_OO_HOME="$PROOF_USER_HOME/.owner-operator"
HOME="$PROOF_USER_HOME" OO_HOME="$PROOF_OO_HOME" ./oo
```

Complete setup for the real harness credentials in that isolated home. Then use one saved headless
conversation for the consent loop (replace `claude-code` with the exact supported harness identity
being validated):

```sh
HOME="$PROOF_USER_HOME" OO_HOME="$PROOF_OO_HOME" ./oo -p "Propose the current unpinned claude-code delegated baseline. Do not approve or launch anything."
HOME="$PROOF_USER_HOME" OO_HOME="$PROOF_OO_HOME" ./oo --continue -p "I approve exactly the proposed model and effort. Persist it, then delegate a child that replies OO_BASELINE_PROOF_OK using the approved baseline explicitly."
HOME="$PROOF_USER_HOME" OO_HOME="$PROOF_OO_HOME" ./oo --continue -p "Refresh the claude-code baseline candidate, show the candidate and current approval, but do not approve the refresh. I decline any replacement."
```

Inspect the transcript named on stderr and
`$PROOF_OO_HOME/delegated-baselines/<harness>.json` for the harness being proven. The first turn
must show an unpinned
candidate with no baseline file or delegated launch. The second must show explicit owner approval,
the persisted exact nullable identity, and a later run row reporting the same harness/model/effort.
The third must show a fresh proposal while the file remains byte-for-byte unchanged. Remove only
the printed disposable directory after retaining any sanitized proof needed for acceptance.

## Permissions

Each child honors its **own harness's** permission system, exactly as any other session of that
harness on the owner's machine. Owner Operator builds no cross-harness permission layer and never
escalates: the ACP launcher is deny-by-default for non-read asks and fails a turn on the first
unapprovable change ask (recorded as a run failure) rather than continuing degraded, so the
owner's harness config stays the real gate. The exact `acpx` permission settings live in
[`src/agent-runs/acp-launcher.ts`](../src/agent-runs/acp-launcher.ts). (Privacy blacklist enforcement
for foreign-harness children is a separate OS-sandbox concern, not a permission-seam concern.)

## Lineage and presentation

A run row carries `parent_thread_id`. While a run is live and its child has no shown thread row,
the run projects as its own working row built from the ledger, with `awaitingTranscript` set, the
run's `parentThreadId`, and no row actions
([#277](https://github.com/lhotwll217/owner-operator/issues/277)). That covers a transcript not
indexed yet and an indexed thread the view filters out, such as a resumed child outside the active
window or a thread with no title yet. Some harness transcripts are found late or never, so the
ledger, not the scanner, decides that the child exists. The row's id is the child session once ACP
records it, so a shown thread takes over the same row. The owner's Done mark on the child hides it
even while a run is live, as it does an origin run, when the mark was made since that run launched.
A mark made before a resume or retry belongs to the finished work, so the new launch shows the child. When the monitor observes the child's transcript through
its ordinary scan path, the observed thread joins to its `agent_runs` row by identity
(`child_session_id`), so the session-state projection exposes `parentThreadId`. This is an
identity join, never inference from transcript-file growth. When the monitored OO parent is also
visible, the widget nests the child beneath that exact root. While a run anywhere below a thread
is pending or running, State projects that thread as `working`, keeps it inside the active window,
and excludes it from needs-you schedule inputs. One predicate in
[`database.ts`](../src/state/database.ts), `HAS_LIVE_WORK_BELOW_SQL`, walks each live run's lineage
upward, so every ancestor of live work at any depth gets the same answer
([#228](https://github.com/lhotwll217/owner-operator/issues/228)).
Summary enrichment continues during child work without changing the parent's working status.
Once every run below it is terminal, the transcript-derived root state applies again. The ledger record
remains the canonical child provenance.

The child side is symmetric. Once every run that issued a child session is terminal, State
projects that child as `done`, so it leaves the active view and the needs-you schedule inputs
instead of waiting for the owner to mark each finished child Done
([#226](https://github.com/lhotwll217/owner-operator/issues/226)). The run ledger is the only
place that knows the work ended; a transcript scan sees a yielded turn, and the enrichment
classifier guessed `idle` or `needs-you`. Nothing is written to `thread_details`: a retry or
resume is a new run on the same `child_session_id`, which holds the row open again.

Two conditions bound that rule, both in
[`CHILD_RUN_FINISHED_SQL`](../src/state/database.ts). Live work below the thread outranks it,
through the same predicate, so Done never hides delegated work still in flight at any depth. And it is released the way an owner Done mark is, by a message
newer than the mark, so continuing a finished child by hand in its own harness brings the row
back. The mark is the end of the child's last run: `finished_at` for a status the run reached
through its own lifecycle, and the run's last recorded activity for `interrupted` and `lost`,
whose `finished_at` is the clock of the sweep that noticed rather than evidence about the child.

A caller outside this Mac always names itself with `oo runs delegate --origin <name>`, stored as
`agent_runs.origin` and copied by retry and resume. The daemon accepts a new run's origin only
from the owner's allowed set, so one caller keeps one name: by default `grok-bot` (the Grok Bot)
and `oo-widget-chat`. The owner replaces the set with an `allowedRunOrigins` array of names in
`$OO_HOME/settings.json`, read on every delegation, so an edit applies without a daemon restart.
A value that is not an array of non-empty strings is logged as `setting-rejected` and the
default applies. A refused origin creates no run, and its error names the allowed origins.
Origins already stored stay as written and still show, and retry and resume keep them. A delegation
whose immediate parent is an active widget chat defaults to `oo-widget-chat` and keeps that chat as
its run parent. The same allowlist applies, and an explicit `--origin` takes precedence. Without an
origin, the daemon rejects a parent id that matches no session on this Mac: no indexed thread,
no run's child session, and no authorized transcript in the active window. The error names both
fixes, `--origin <name>` for an outside caller and `--from-session <id>` for a local agent. A
delegation with no parent id at all stays an Operator-level root. A run with an origin is
always a root row whose `origin` the widget shows as that caller's mark after the title (a generic
mark when none is bundled). While the run is pending or running its session projects as working
and stays visible, even when its transcript is quiet or outside the active window. Without a shown
thread it shows as the ledger row described above, as a root. A child whose known
parent is not a visible row is also a root.
An outside caller can request a [run-finished wake](scheduler.md#waking-an-outside-caller)
when it delegates.

In the terminal, a delegation renders as the Operator's ordinary bash call, whose output is the
pending run line (`oo runs delegate` without `--json`); the completion message persists the other
inline lifecycle moment. Owner-directed inspection and lifecycle control remain available through
`oo runs` and the Gateway.

Terminal completion behavior is defined at four linked seams: the browser-safe
[completion envelope](../packages/core/src/agent-state.ts), parent-scoped
[terminal reconciliation](../src/agent-runs/parent-run-session.ts), the
[Pi custom-message adapter](../src/agent-runs/agent-run-completion.ts), and its model-free
[saved-session integration contract](../test/agent-run-completion.integration.test.ts).
Queued delivery and bounded retry/recovery behavior are owned by the
[terminal reconciliation](../src/agent-runs/parent-run-session.ts) and
[Pi custom-message adapter](../src/agent-runs/agent-run-completion.ts). Bounded child evidence
is normalized to remove terminal control and bidirectional override characters before any adapter
receives it.

## State

The `agent_runs` table is the durable ledger; its columns are documented once in
[`src/state/schema-docs.ts`](../src/state/schema-docs.ts) and inspectable through `oo db query`.
`acpx` session records and process leases live under `~/.owner-operator/agent-runs/` (relocated
out of the system tmpdir so restart reconciliation, safe orphan reaping, retry, and resume retain their
identities across daemon restarts).
