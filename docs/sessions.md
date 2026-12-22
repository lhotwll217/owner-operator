---
title: "Sessions"
summary: "Session identity model: harness, transcript format, store, host; catalogs and onboarding review"
read_when:
  - Adding or changing a supported harness, transcript format, or session host
  - Tracing why a session is attributed to a given app or CLI
  - Determining why a transcript does or does not become a session-state or widget row
---

# Sessions

Four identities stay separate:

| Identity | Example | Owns |
|---|---|---|
| Agent harness | Claude Code | Agent runtime the owner used |
| Transcript format | `claude` | Record shape the scanner parses |
| Transcript store | `~/.claude/projects` | Directory containing that format |
| Session host | Claude App, Claude CLI, Superset App | Owner-facing app or CLI used to open the session |

Session observation and execution ownership are orthogonal. The scanner decides whether a
transcript becomes an ordinary `/session-state` row. Separately, the `agent_runs` ledger records
whether Owner Operator issued and owns a child execution. An observed session need not be
OO-delegated, and an OO-delegated run need not have an admitted transcript row. The canonical
tracked-versus-untracked matrix, including native sub-agents, lives in
[Sub-agents and delegated runs](delegated-runs.md#tracking-boundary).

[`AGENT_HARNESS_DESCRIPTORS`](../packages/core/src/session-sources.mjs) is the canonical
supported-harness catalog. Each harness names one implemented transcript format and its store
candidates. [`SESSION_HOST_DESCRIPTORS`](../packages/core/src/session-hosts.mjs) separately
names apps, CLIs, and internal SDK transports. Rooted hosts win over transcript metadata, so a
Codex or Claude session inside a Superset worktree belongs to Superset. Superset roots are read
from its legacy and current settings databases because the worktree home is configurable.

Owner Operator's own Pi-format transcripts are a product-owned store, composed separately from
the owner-authorized external harness stores. Owner-origin chat, interactive, and widget sessions
enter the ordinary monitor and session-state pipeline as `Owner Operator` roots. Schedule,
scheduler-origin, and agent-origin sessions remain automated. Their task repository and directory
come from the latest valid `oo-provenance` entry because the Pi header cwd is stable lookup
identity, not task context. This product store never authorizes or reports access to standalone Pi
history, and its scan cannot displace external sessions.

`threads.surface` records the surface a product session began on, from its first valid
`oo-provenance` entry. A resumed session is restamped with the resuming surface, so a widget chat
continued with `oo --session` stays `widget`. A transcript inside `$OO_HOME/sessions` belongs to the product store even when a configured external Pi root also covers it. The surface is `NULL` when it cannot be verified: a
message precedes the first valid stamp, or the stamp was copied into a Pi fork (a header with
`parentSession` and entries older than that header). Rows from other harnesses read `NULL`, and
each scan observation replaces the value. A delegated child has its own transcript and so its own
surface.

`GET /session-state` without a query is the main widget's view and leaves out `widget` rows, so
they reach none of its sections or its count. Attention is still assessed and stored for them.
`?surface=<s>` returns only rows that began on `<s>`; `?exclude-surface=<s>` leaves those out and
keeps `NULL` rows. Each row is filtered on its own surface, so a child whose parent is filtered out
becomes a root. `oo session-state list --surface <s>` is the CLI form.

The monitor respects the configured active window and updates all candidates in that window
without the old per-source count cap. A full scan also re-observes, by transcript path, every
visible row the window passed, so an old needs-you or snoozed row keeps a current deep link and
workspace diff. A transcript Codex has compressed to `.jsonl.zst` cannot be re-observed. Widget visibility retains the existing window rules,
including outstanding owner attention and active delegated children. Reconciliation selects
only visible working, idle, or needs-you rows. It does not queue quiet history outside the widget window.
Codex guardian source metadata identifies approval machinery rather than independent owner work.
CLI sessions enter monitoring from their first real message, including one-off sessions.
Explicit automated transports and product-origin exclusions still apply.

The authenticated `POST /poll` accepts an optional `reconcile` array of up to 100
`{id, lastMessageAt}` pairs. It resets enrichment eligibility only for matching visible unresolved working, idle, or
needs-you rows, including parents with active delegated children, then runs the normal monitor.
The response's `queuedIds` identifies accepted rows. A timestamp mismatch or Done choice is skipped.
This route rechecks already summarized visible rows after a reconciliation change without another worker.

## OpenCode

OpenCode's configured store is its legacy `storage/` tree of one JSON file per record. Current
OpenCode keeps sessions in `opencode.db` in the same data directory
([database path](https://github.com/anomalyco/opencode/blob/d284e7ce17d0a98c80d0bebd5cc6dce2dbdd5f74/packages/cli/src/database-path.ts#L4-L13)),
so authorizing the store authorizes that database too, and either may exist alone. The
[reader](../packages/core/src/opencode-sessions.mjs) opens it read-only and reads v1 sessions
(`session`, `message`, `part`) and v2 sessions (`session_v2`, `session_message`); a migrated
session's v2 rows win over its v1 copy. Each database session is one scan candidate whose
transcript path is `<db>#<session id>`. The monitor watches the database and its WAL, not the
`-shm` index that reads also change.

## Search coverage

Run `oo search --coverage` on each machine to compare the local AgentsView archive with
the sessions eligible for discovery. The [search help](../src/session-search/help.mjs)
defines the counts, pointer formats and fallback limits. Eligibility measures permissions
and local provenance. It does not guarantee that the daemon has finished indexing.

[Archive authorization](../src/session-search/archive.mjs) uses local installation identity,
the configured store and the session directory. The daemon supplies the message window at
the matching revision. This applies to compressed Codex sessions and Antigravity conversations
without an Owner Operator transcript parser. OpenCode also checks the live database directory.
The product store retains its caller provenance check.

For an AgentsView provider without a monitor adapter, an explicit search-only grant in
`$OO_HOME/session_sources.json` can name its AgentsView agent and absolute store root.
For example, add `"agentsview": [{"agent": "gemini", "root": "/home/me/.gemini/tmp"}]`
to the existing object. This does not enable monitoring. A missing working directory still
blocks access. Use the existing harness settings for providers that have a monitor adapter.

## Onboarding review

Onboarding presents both catalogs once. Harness formats start selected; the owner marks formats to
ignore. Host detection supplies attribution only and does not grant transcript access. The marker
records the reviewed stable IDs and an access contract hash. Harness identity, transcript format,
standard-store scope, or host attribution changes reopen only this review; labels and detection hints do not. The scanner asserts
that every catalog format has an implementation and the integration suite exercises every parser.
The same review can run the bounded deep search or accept an explicit absolute transcript-store
path; neither adds a mandatory onboarding screen.
