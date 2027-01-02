---
title: "Features"
summary: "Everything Owner Operator does today, one line per feature with its known limit"
read_when:
  - Changing or reviewing a user-facing feature or limit
  - Describing Owner Operator to someone new, or writing about what it does
  - Checking whether a feature exists, or what limits it, before claiming it
---

# Features

What Owner Operator (`oo`) does today, with each known limit beside its feature. Each section
links to the page that owns the behavior.

## The oo agent

- Is its own agent, built on Pi, with its own model login, tools, skills and saved conversations.
- Talks with you in the terminal. Run `oo`, or `oo --continue` to pick up the last conversation.
- Chats with you in the widget.
- Answers one question from a script or another agent with `oo -p "question"`.
- Answers questions about your past and current agent sessions in plain language.
- Follows standing instructions and skills you add to its workspace.
- Runs in the background, so it keeps watching sessions and running schedules when no window is open.

**Limit:** a Codex subscription is the only tested model login.

More: [agent.md](agent.md), [daemon.md](daemon.md).

## Orchestration

- Starts work in Claude Code, Codex, Cursor, OpenCode or Antigravity. *Limit: Cursor runs only Grok models.*
- Runs up to 50 agents at once and queues the rest. *Limit: two agents can end up in the same checkout ([#279](https://github.com/lhotwll217/owner-operator/issues/279)).*
- Lets an agent it started start its own agents, up to five levels deep. When they finish, the parent agent is resumed with their results.
- Reports finished work back to the terminal conversation that started it. *Limit: work started from a widget chat does not report back to that chat.*
- Tracks each run's status and log, and can cancel it. *Limit: you cannot steer an agent mid-run, and it cannot ask its parent a question.*
- Retries a failed run, or resumes a finished or cancelled one with a new task in the same conversation. *Limit: resuming is proven live only for Claude Code and Codex.*
- Sets the model and reasoning effort per run, following preferences you write down.
- Uses roles you define. Setup offers two starters, implementor and worker.
- Splits a job across agents, or adds a review agent, when you ask it to. *Limit: neither is automatic, and there is no built-in reviewer role.*
- Creates separate git worktrees and works in the one selected. *Limit: runs do not get their own worktree automatically.*
- Shows which models and effort levels each agent offers right now, and how much of your Codex allowance is left.

More: [delegated-runs.md](delegated-runs.md).

## Search and history

- Searches past sessions from Claude Code, Codex, Cursor, OpenCode, Antigravity and Pi, plus oo's own. *Limit: full coverage needs AgentsView, which setup can install. Without it, only plain Claude, Codex and Pi files are searched.*
- Searches by exact words, any of several words, or a pattern.
- Searches by meaning, or by meaning and words together. *Limit: this needs an embeddings server you set up by hand. AgentsView does the ranking.*
- Filters by date, tool and who was speaking, and opens the conversation around a result.
- Leaves out tool output and boilerplate unless you ask for it.
- Shows how much of your history is searchable, with `oo search --coverage`.
- Answers read-only database queries over session titles, status history, agent runs and schedules, with `oo db`.

More: `oo search --help`, [sessions.md](sessions.md).

## Widget

- The installed widget starts at login and restarts after a crash. Choose **Quit oo-widget** to keep it closed until you [start it again](widget.md#reopen-the-widget) or log back in. The daemon keeps running.
- Floats above your other windows as a small bar that counts what is waiting on you. *Limit: it needs macOS 15 or later.*
- Opens into three tabs: your agent sessions, your chats with oo, and your schedules. Each tab reopens where you left it, down to the caret or selection in an unsent message and your place in a chat or a scheduled run's output.
- Keeps the bar where you drag it. The panel grows above or below it, keeps the tabs beside it and scrolls long content inside. You can reverse a resize while it moves.
- Follows the macOS Reduce Motion setting. The panel then changes size immediately. *Limit: the bar's ticker then shows only the start of a long line.*
- Groups sessions into Needs you, Working, Idle and Snoozed.
- Shows each session's title, repo, lines changed and a one-line status written by a model.
- Marks a session Needs you when it stopped with its task unfinished. *Limits:*
  - *It needs a TypeSafe key. Without one, stopped sessions stay Idle and get no new title or status.*
  - *Claude Code permission prompts can show as Working ([#193](https://github.com/lhotwll217/owner-operator/issues/193)).*
  - *Old rows can stay for weeks ([#197](https://github.com/lhotwll217/owner-operator/issues/197)).*
- Shows agents that oo started under the session that started them. *Limit: open reports say deeper levels and Cursor runs can be missing ([#217](https://github.com/lhotwll217/owner-operator/issues/217), [#248](https://github.com/lhotwll217/owner-operator/issues/248)).*
- Lets you rename, snooze or mark a session done. *Limit: a done session returns when any new message lands ([#215](https://github.com/lhotwll217/owner-operator/issues/215)).*
- Opens Codex and Claude desktop sessions when you click them, except Codex sessions inside Conductor or Superset. Clicking any Antigravity row opens the desktop app without selecting a conversation. *Limit: The app may not show conversations started in the terminal with `agy`.*
- Keeps the newest chats closest to the bar, with today's in view and older ones folded, marks unread and failed replies, and lets you stop or retry an answer. *Limit: only earlier chats can be searched.*
- Shows each schedule's latest result and next run, marks results you have not seen, and lets you ask about a run in a new chat. You can expand several schedules at once. Short run results fit their output, and long results scroll. *Limits:*
  - *It lists the last ten runs of each schedule, and the last 32 KB each run printed.*
  - *You cannot create, edit or start a schedule from the widget.*

**Limit:** the widget has no system notifications.

More: [widget.md](widget.md).

## Automation

- Runs a prompt or a command once, on an interval, or on a cron schedule.
- Starts one when a session needs you. *Limit: this relies on the same TypeSafe check as the widget.*
- Starts one when an agent run finishes, for example to wake an outside tool.
- Keeps a history of every scheduled run.

**Limit:** scheduled prompts cannot stop to ask you for permission. Steps that would need it are denied.

More: [scheduler.md](scheduler.md).

## Other agents calling oo

- Claude Code, Codex and Cursor get a skill, linked during setup, that tells them how to use oo.
- Any agent that can run shell commands can check session status, search history, start work or ask oo a question.
- Session status, search and run commands work without calling oo's model, and can print JSON.
- An agent on another machine or service can start work and be woken when it ends. *Limit: you write the script that wakes it.*

More: [cli.md](cli.md).

## Setup and control

- A guided first run covers privacy, model login, which tools to include, permissions and background services. *Limit: you clone the repo and build it yourself, with Node 22 or later.*
- Projects you mark off-limits are left out. *Limit: some subagent sessions from them can still appear in search ([#212](https://github.com/lhotwll217/owner-operator/issues/212)), and there is no system-level sandbox ([#61](https://github.com/lhotwll217/owner-operator/issues/61)).*
- Permission modes control whether shell commands and file changes ask first or run automatically. *Limit: oo's own commands, including starting agents and schedules, never ask.*
- State and conversations are stored on your Mac. *Limit: parts of your sessions are sent to your model provider and to TypeSafe.*
- `oo doctor` shows the current setup: model, permissions, skills and which session folders it reads.
- `oo feedback log` records problems to a local file.
- Free and open source under the MIT license.

More: [onboarding.md](onboarding.md).

## Not built yet

- A local web page for reading a session. Only a placeholder exists.
- Prewritten workflow scripts. Only a placeholder exists.
