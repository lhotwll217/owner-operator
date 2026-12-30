---
title: "Widget"
summary: "The always-on macOS panel: what it shows and its pure-client boundary"
read_when:
  - Changing what the widget shows or how it connects
  - Debugging widget install or an empty or setup-required panel
---

# Widget

A floating macOS panel that shows session triage. Sessions needing attention stay first.
Triage happens in place: see each session's state and status summary, rename a thread, snooze it,
or mark it done without opening its harness. Clicking a row opens the thread in its own app when a
verified deep link exists (Codex, Claude desktop). Clicking an Antigravity row brings the app
to the front or launches it if closed. Antigravity chooses which conversation to show.
Other rows without links do nothing when clicked.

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

The widget is a pure Gateway client. It renders `/session-state`, the chat history at `/chats`,
and the chat turns below, and never spawns a process or reads the `agent_runs` ledger directly.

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
renders them in the same sections as coding-agent roots. Conversations that began in the widget
are left out of that read ([thread surface](sessions.md)).

## Reopen the widget

To reopen the installed widget after **Quit oo-widget**, run this command in Terminal.

```sh
launchctl kickstart gui/$(id -u)/com.owner-operator.widget
```

## The Drawer chat

The bar's bubble opens a chat with the Operator in a 440 × 760 panel, shorter on a short screen so
the composer stays in view ([`ChatView.swift`](../apps/widget/Sources/oo-widget/ChatView.swift)).
The bubble starts a new chat, reusing an empty one, and a chat's unsent draft survives hiding the
panel. Return sends and Shift-Return inserts a newline. The composer takes the standard Edit commands and
opts out of Writing Tools, whose badge otherwise sits at its caret. During onboarding the bubble opens setup
instructions. The chevron collapses whatever is open and always reopens to the session list, so a chat
opens only from the bubble or the Drawer. The chat answers in plain text; tool and skill activity
stays out of it.

The Drawer, opened from the chat's list button, holds every widget chat from `GET /chats`: Needs
you, then Working by creation, then Today and Earlier by latest message. Done chats stay listed
with a Done mark, a filled circle. Hovering or tabbing to an eligible chat reveals its Mark done
button. Bold titles are replies the owner has not viewed. The widget posts the seen watermark to
`POST /chats/:id/seen` when the end of that reply is visible in the open thread. The widget keeps
that timestamp after the panel closes and retries the write on a history refresh if needed. The
bar's bubble counts chats that need the owner or have an unread reply, with no badge at zero. The
list button shows a dot when another chat needs attention. Widget chats stay out of the session
list, its counts, and its ticker.

The thread scrolls by the
[Message Scroller](https://ui.shadcn.com/docs/components/base/message-scroller) rules. A sent
message settles near the top with a sliver of the previous turn above it, and the reply streams
into the room below. The view follows the reply only while the owner is at the live edge;
scrolling away or dragging to select releases it, and Jump to latest returns to the edge. These
rules read scroll phase and geometry, which is why the widget needs macOS 15.

A turn reads Sending until the daemon acknowledges it, then Working with its elapsed time. Each turn
reserves one line for status, including after completion, so a status change keeps the reply in place. Stop
waits for that acknowledgement if it has none yet. A stopped, failed, or cut-off turn offers
Retry, which asks the question again as a new turn. A send without an acknowledgement, including
a rejection while another turn is running, keeps its question and send id for Retry after reopening.
A saved chat whose transcript cannot load shows its status and retries while it stays selected.
When the Gateway drops, a yellow banner shows, the thread dims, a running turn reads Still
running on Owner Operator, and Send and Stop wait. The widget reattaches
to the turn's events after the last one it received. A daemon restart ends a running turn
`interrupted`, so after a restart the turn offers Retry rather than completing.

## Chat turns

A widget chat is an Operator session whose id the widget chooses; the daemon runs each of its
turns ([`src/agent/chat-turns.ts`](../src/agent/chat-turns.ts)), so closing the widget or losing
the connection never stops one.

- `POST /chats/:id/turns` with `{ prompt, sendId? }` answers `202 { chatId, turnId }` once the
  turn's start is saved and before it runs, creating the chat when the id is new. A chat runs one
  turn at a time: a send while one runs gets `409` naming it. A `sendId` the chat already used,
  even before a restart, returns its turn with `200` and runs nothing. An id belonging to a thread
  that began elsewhere, including a populated fork of a chat, gets `409`; the creation surface
  follows the session monitor's rule ([thread surface](sessions.md)). Each turn runs in the
  chat's selected worktree, as `oo` does;
  an unavailable selection ends the turn in `error`.
- `GET /chats/:id/turns/:turn/events` streams the turn as SSE: `text` events carry reply deltas
  numbered by assistant message, and one `end` event carries the state (`completed`, `stopped`,
  `error`, `interrupted`) and the full final text, which replaces what streamed. `replyAt` identifies
  that text for the seen watermark when a reply was recorded. Reconnecting with
  `Last-Event-ID` resumes after the last event received, so no text repeats.
- `GET /chats/:id` reopens a chat from its id alone: `{ chatId, activeTurnId, turns }`, the turns
  on the session's active branch, each its `turnId`, `question`, `answer`, and `state` (an end
  state, or `running`). The turns include `sendId` when the caller supplied one and `replyAt` when
  the transcript recorded a reply. A client
  reattaches to `activeTurnId` through its events. Questions asked before turns carried ids read
  as completed turns with a null `turnId`.
- `POST /chats/:id/turns/:turn/stop` stops that turn only while it is the chat's running turn; a
  stop naming any other turn gets `409`.

The transcript brackets each turn with `oo-chat-turn`, which carries the question, and
`oo-chat-turn-end` entries. The daemon holds only running turns; the events of a finished turn,
including after a restart, are its `end` alone, read from there. A turn with no end entry was cut
off and reports `interrupted`. A turn that fails or stops before Pi records its question
records it once, so the chat still has a history row. An exchange edited onto a new branch from a
turn's question reads as its own completed turn with a null `turnId`. Chats are found by exact
session id across the whole product store, so they survive a runtime upgrade. The chat accepts a new send at once. Widget chats
run without delegated-run delivery, so a run the Operator delegates during a turn never reports
back into the chat.

Install, lifecycle, and client auth live with the daemon ([daemon.md](daemon.md)); until
onboarding completes it displays setup-required ([onboarding.md](onboarding.md)).
