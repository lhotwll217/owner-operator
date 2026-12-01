---
title: "Widget ask design decisions"
summary: "Evidence behind the widget's one-off ask: where the noise is, Grok Bot, and mobile chat layouts"
read_when:
  - Reconsidering what the widget's ask shows or hides
  - Changing the ask panel's layout
---

# Widget ask: design decisions (2026-12-01)

The owner wanted a minimal chat in the widget for one-off asks to the Operator, with less noise
than the Operator gives today and a layout that suits the panel. The shipped behavior is in
[widget.md](../widget.md#ask). This page records why it has that shape. Web sources were read
through Exa search and fetch on 2026-12-01.

## Where the noise is

Measured over every owner-origin `chat` and `interactive` transcript under
`~/.owner-operator/sessions` (3,396 owner turns):

| Per owner turn | Median | p90 |
|---|---|---|
| Tool calls the TUI renders | 2 | 12 |
| Words in all assistant text | 89 | 309 |
| Words in the final assistant message | 69 | 264 |

In 732 turns (22%), the Operator narrated between tool calls before its answer. That narration
is 18% of all assistant words. `oo -p` streams every text delta (`src/cli/oo.ts`, the
`text_delta` subscriber), so it prints the narration too. The interactive TUI shows the narration
and the tool calls.

The answer itself is moderate in length. So the widget removes noise by structure. `POST /ask`
returns only the final assistant message (`lastAssistantText`), and the panel shows nothing of the
turn's steps. The Operator's prompt is unchanged. A panel-specific brevity rule had no source
beyond "less noise", so it was left out. Open decision: add one if answers read long in the panel.

## Grok Bot as the example

- xAI's design write-up ([Designing Grok Bot](https://x.ai/news/designing-grok-bot)) says three
  animated dots were too little, because users could not tell working from stuck. A written
  current action made users want every step. Grok Bot shows that the bot is active and reveals
  the current action on hover.
- Its product lead describes a Slack-like green dot and typing indicator, then the finished
  result, with tool calls and chain of thought hidden
  ([interview retrospective](https://yage.ai/share/grokbot-builder-interview-en-20260918.html),
  [episode notes](https://smashnotes.com/p/lenny-s-podcast-product-career-growth/e/how-we-built-grok-bot-in-a-month-roman-ugarte-spacexai/s/what-does-grokbot-hide-while-it-works)).
  Users still asked for coarse progress such as a to-do list.
- A teardown ([weisu.io](https://www.weisu.io/articles/decoding-grok-bot/message-mechanism))
  reports that Grok Bot shows only `SendMessage` tool calls, treating other model text as
  internal.

The panel takes the hidden-steps stance and adds the cheapest proof of life the widget already
uses. That is the working row's green dot, plus an elapsed counter so a long turn reads as alive.
Hover-to-see-current-action and progress updates need a streaming route and were left out.

## Do mobile chat layouts suit the panel?

The panel is a fixed 440pt column (`UI.swift`, `WidgetRoot`). That is near a 390px phone, the
width a narrow-layout spec designs for
([raft-design responsive pattern](https://raft-design.botiverse.build/patterns/responsive.md)).
The same spec says to switch layout on the region's width, not the window's. So the
single-column phone pattern applies by width. The panel also differs from a phone in ways that
rule some patterns out.

| Mobile pattern | Used | Why |
|---|---|---|
| One column, list and thread never split ([cssgridgenerator chat layout](https://cssgridgenerator.net/layouts/chat/)) | Yes | The ask replaces the session list under the bar. It does not sit beside it. |
| Composer docked at the bottom, never floating over messages ([Setproduct](https://www.setproduct.com/blog/ai-chat-interface-ui-design)) | Yes | The composer is the last row, under a divider. |
| Input-first for task-scoped assistants, no history until the first send (Setproduct) | Yes | An empty ask is the bar plus the composer. |
| User message as a right bubble up to 85% of the column, assistant answer unboxed at full width ([ayeeye chat spec](https://ayeeye.net/posts/claude-opus/chat-ui-design-philosophy)) | Yes | The question has a 56pt leading inset (about 87%), and the answer is plain text. |
| Composer grows with the draft, then scrolls (ayeeye) | Yes | `lineLimit(1...6)`. |
| Autofocus on desktop, not on phones (ayeeye) | Yes | The composer takes focus when the ask opens. |
| Keyboard avoidance, safe areas, 16px no-zoom inputs, 44pt touch targets | No | These are phone hardware concerns. The panel has a hardware keyboard and a pointer, so it keeps the widget's 13pt text and 24pt icon buttons. |
| History drawer, scroll anchoring, jump-to-latest pill | No | The panel holds one exchange. Each ask is a fresh Operator session with no memory of the last, so showing older asks as a conversation would mislead. |

Verdict: the narrow single-column patterns suit the panel. The phone-hardware patterns do not.

## Daemon boundary

The widget stays a pure Gateway client ([widget.md](../widget.md)). It cannot spawn `oo -p`, so
the daemon runs the turn behind `POST /ask` (`runWidgetAsk` in `src/agent/agent.ts`), the same
way it runs scheduled prompts. A widget ask is saved with surface `widget` and kept out of
session state, as schedule runs are, because its answer is already on screen.
