---
title: "Widget"
summary: "The always-on macOS panel: what it shows and its pure-client boundary"
read_when:
  - Changing what the widget shows or how it connects
  - Debugging widget install or an empty or setup-required panel
---

# Widget

A floating macOS panel that routes attention: the collapsed bar says what is waiting, and opening it
says what about. Three tabs hold the three kinds of work, each grouped its own way.

## The bar and the tabs

- **Collapsed**, the bar shows the sessions that need the owner in yellow, the working ones in green, a
  ticker of sessions that came back in the last five minutes, and an icon each for chats and
  schedules with the number waiting. An icon opens its tab.
- **Open**, the tabs carry a yellow dot while something in them waits, so the two icons leave and the
  ticker takes their room.
- Each tab reopens as it was left: the same chat or run, or its list at the same scroll position. An
  open run keeps its reading position, and opening one from the list starts at its top. An open chat
  returns to the passage that was showing, or to its newest text if it was following a reply. Opening
  one from the list shows its latest message. Choosing the tab already showing, or the back button,
  returns to its list. An open run stays open until then, even after newer runs push it off the list.
- While the panel is open, the bar and tabs move only when a list or chat is too tall for the room
  below them. The panel then moves up to fit and stays there for shorter content. Collapsing returns
  the bar to its own place, where the owner put it, so after such a move the chevron moves away from the
  pointer. A bar placed past the edge of the usable screen, such as beside the Dock, comes back inside
  that edge once the panel opens or collapses.
- A list changes in one step with the panel's height, without animation. Only the ticker and Jump to
  latest move. With Reduce Motion on, the ticker stays at its start and the jump is immediate.
- **New chat** is the first row of Chats, the plus in an open chat, and the right-click menu. It reuses
  an empty chat.

| Tab | Rows | Waiting means |
| --- | --- | --- |
| Sessions | coding-agent and terminal `oo` sessions | the needs-you section |
| Chats | chats that began in the widget | the latest reply, or a failure to reply, is unread |
| Scheduled | one per schedule | a result the owner has not seen |

## Sessions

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
the chat turns below, and schedules with their runs, and never spawns a process or reads the `agent_runs` ledger directly.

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

## Chats

The Chats tab lists every widget chat from `GET /chats`
([`ChatView.swift`](../apps/widget/Sources/oo-widget/ChatView.swift)): Today open, then Earlier folded
behind an envelope with its unread count. Both run newest message first. A chat whose reply is on its
way sits in Today. Unfolding Earlier brings its search. An unread chat is bold and yellow until the
owner opens it. A chat marked done outside the widget never counts as waiting.

An open chat is a thread over a composer. An open chat or run always
makes the panel 760 tall, or less on a short screen so the composer stays in view. The height never
follows the content, so the composer stays put. Lists are as tall as their rows.
Unsent text survives collapsing and switching, and the next keystroke lands where the caret or
selection was left. Opening a chat or run from its list puts the caret at the end of its unsent
text. Text too tall for the composer opens scrolled to that place. Return sends and Shift-Return inserts a newline. The composer takes the standard Edit commands and opts out of Writing Tools, whose badge otherwise sits
at its caret. During onboarding the panel shows setup instructions instead of the tabs. The chat
answers in plain text; tool and skill activity stays out of it.

A turn that fails or is cut off waits on the owner as a reply does, from the moment it ended. One the
owner stopped does not, and neither does one lost to a daemon crash, which records no end.

The widget posts the seen watermark to `POST /chats/:id/seen` when the end of the latest reply, or
the line saying it failed, is visible in the open thread. It keeps that timestamp after the panel closes and retries the write on a
history refresh if needed.

The thread scrolls by the
[Message Scroller](https://ui.shadcn.com/docs/components/base/message-scroller) rules. A sent
message settles near the top with a sliver of the previous turn above it, and the reply streams
into the room below. The view follows the reply only while the owner is at the live edge;
scrolling away or dragging to select releases it, and Jump to latest returns to the edge. These
rules read scroll phase and geometry, which is why the widget needs macOS 15.

A return resumes those rules where they were. A sent message keeps its place and the room below it. A
released view shows the same passage at the same height, even when earlier text changed height, and
offers Jump to latest. A reply that arrived meanwhile stays unread until its end is visible.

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

## Scheduled

Each row is one schedule: its latest result, when it runs, and its next run
([`ScheduleView.swift`](../apps/widget/Sources/oo-widget/ScheduleView.swift)). The schedule that ran
last comes first. The chevron at its left unfolds its other runs, up to the latest ten. Opening a run
shows the end of what it printed (the daemon keeps the last 32 KB), and its error output if it failed.

A failed or cut-off run waits on the owner, and so does one that printed something. A run that
succeeded and printed nothing does not. The row shows and opens the newest result that waits, even behind newer runs that
printed nothing.

A run is marked seen when the start of its output, or the line saying it failed or printed nothing,
is visible in the open run; reading to the end is not required. That clears it and every run before
it. A run left before its output shows stays unread, and a run opened while it is going clears
nothing until its result shows.

A scheduled run's own conversation cannot be continued, because its thread began outside the widget.
The composer under a run asks about it in a new chat instead: the question carries the run's
`schedule_runs.id`, which the Operator reads with `oo db query`, and the thread shows the schedule's
name above it. The routes are in [scheduler.md](scheduler.md#reading-runs).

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
  `error`, `interrupted`) and the full final text, which replaces what streamed. `replyAt` is the
  instant a seen watermark must reach: when the reply was recorded, or when the turn failed. Reconnecting with
  `Last-Event-ID` resumes after the last event received, so no text repeats.
- `GET /chats/:id` reopens a chat from its id alone: `{ chatId, activeTurnId, turns }`, the turns
  on the session's active branch, each its `turnId`, `question`, `answer`, and `state` (an end
  state, or `running`). The turns include `sendId` when the caller supplied one and `replyAt` when
  the transcript recorded a reply or a failed end. A client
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
