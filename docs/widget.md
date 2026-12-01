---
title: "Widget"
summary: "The always-on macOS panel: what it shows, its one-off ask, and its pure-client boundary"
read_when:
  - Changing what the widget shows or how it connects
  - Changing the widget's ask to the Operator
  - Debugging widget install or an empty or setup-required panel
---

# Widget

A floating macOS panel that shows session triage. Sessions needing attention stay first.
Triage happens in place: see each session's state and status summary, rename a thread, snooze it,
or mark it done without opening its harness. Clicking a row opens the thread in its own app when a
verified deep link exists (Codex, Claude desktop); other rows are inert.

Every row shows a title from the moment its work is visible, its repo, and its latest status
summary in full — including a working row, which is where the owner reads what is happening right
now. A row whose workspace has a code diff shows its `+N −N` at its bottom-right. Hovering a root
swaps that right column for snooze and done; the column is never narrower than those buttons, so
they never cover the summary.
A delegated child's status summary stays folded until the owner opens it, and a child row is a
smaller line under its parent with no actions of its own.

Rows arrive in display order from `arrangeSessionState`
([`packages/core/src/session-state.ts`](../packages/core/src/session-state.ts)), the one order
the panel, `oo-widget --once`, and `oo session-state list` share. Sections run Needs you, Working,
Idle, then Snoozed; every section folds from its header, and Snoozed starts folded. Done rows
leave the panel. Needs-you, idle, and snoozed rows sort
by latest message, newest first, so a row moves when work comes back to the owner; working rows
sort by creation, newest first, so they never shuffle. A delegated child follows its parent, in
the parent's section, at any depth.

Snooze is owner state: until 2 hours from now, this evening at 18:00, tomorrow at 9:00, or the
next message. The widget resolves the preset to an instant in the owner's calendar; the daemon
evaluates the hold at read time, and any newer message wakes the row early, as it reopens a done
one. A held snooze stays in Snoozed regardless of age, and attention means the needs-you section,
so a snoozed row is never counted, ticked, or listed as needing the owner. A timed wake writes
nothing: the widget's 5-second poll shows it. Done, snooze, and wake hide the row while the
request runs, then the refetch places it.

The widget is a pure Gateway client. It renders `/session-state` and `/ask` replies and never
spawns a process or reads the `agent_runs` ledger directly.

SSE frames remain invalidations rather than state. An agent-run invalidation refetches the complete
session projection with an in-flight/dirty rule, and each replacement SSE connection refetches
again. Disconnect clears the rendered snapshot. Restart and reconnect reconstruct the thread list
from the Gateway.

An OO-delegated child's transcript can also become a session-state row. If both child and parent
are visible, `parentThreadId` lets the widget render the child beneath the parent. State projects
that root as working while any run below it, at any depth, is pending or running; the existing agent-run invalidation
refetches the session projection when this changes. Harness-native sub-agents have no delegated-run
guarantee; the complete boundary is in
[Sub-agents and delegated runs](delegated-runs.md#tracking-boundary).

Owner-origin Owner Operator conversations are ordinary root rows in `/session-state`; the widget
renders them in the same sections as coding-agent roots. A widget ask is the exception (below).

## Ask

The bar's bubble opens a one-off ask to the Operator in place of the session list. `POST /ask`
with `{ prompt }` runs one turn in a fresh Operator session inside the daemon
(`runWidgetAsk` in [`agent.ts`](../src/agent/agent.ts)) and answers `{ text, sessionId }` with the
turn's final assistant message only. Tool calls and interim narration stay in the transcript.
A failed turn answers 502 with `{ error }`, and its question returns to an empty composer to
retry. Closing the request aborts the turn, so the panel's stop button ends it on the daemon too
and puts the question back in an empty composer. The unsent draft survives hiding the panel. A
stop at any point, even while the session is still opening, rejects the turn and sends no further
model request. Closing the Gateway aborts every open ask with "Owner Operator is shutting down"
and answers 503 to an ask whose body arrives after the close began. The widget waits up
to a day for an answer, the same cap as a delegated run. The daemon sets no limit of its own.

The ask ends with its turn, so a run the Operator delegates during an ask never reports back to
the ask. The ask's own session is not a row, so if the delegated run's session becomes one, it
shows as a root with no parent.

The panel holds only the latest ask, and the next replaces it, because each session starts
fresh and remembers no earlier ask. While the turn runs, the panel shows the working green dot
and the elapsed time. The answer renders inline Markdown (bold, code, links) with its line breaks
and is selectable. The transcript is saved under `~/.owner-operator/sessions` with surface
`widget` and stays out of `/session-state`. The owner already read the answer in the panel, so a
row would only ask for a second look.

Install, lifecycle, and client auth live with the daemon ([daemon.md](daemon.md)); until
onboarding completes it displays setup-required ([onboarding.md](onboarding.md)).
