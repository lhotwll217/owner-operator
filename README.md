# Owner Operator

**Owner Operator is an attention router.** It shows you which agent sessions are waiting on you.

> **Status:** macOS only. A Codex subscription is the only tested model backend; others are
> unverified. If you're trying it, it is best you have both.

Owner Operator is an agent that helps you track and manage work across all your local coding
agents. The harness operates a state machine that tracks ongoing agent sessions and their
current status: working, waiting, or stale. It also generates summaries, so you can quickly see
actionable details. Together these act as a high-signal ledger that lets the agent quickly
understand how work has evolved through a session. All of this is viewable from a persistent
widget that surfaces the list of ongoing sessions. The goal is to increase visibility while
promoting the most actionable information.

A core capability is searching and finding context across **all** sessions, independent of
which harness created them. This is built on
[session-grep](https://github.com/lhotwll217/session-grep), which can also be used as a
standalone skill if you want session search directly in Claude Code, Codex, or any other
harness. The harness maintains a directory of session folders, organized by project/repo.

The agent can also delegate work to the [supported coding harnesses](docs/delegated-runs.md)
through the ACP protocol. This lets
the Owner Operator agent oversee a large piece of work while preserving the overall goal and
adhering to the standards set by you. This approach is best coupled with an opinionated
workflow via skills — I use Matt Pocock's skills, for example. A delegated run is plain by
default: the child receives only its task. `--role <name>` adds the prompt you configured for that
role; setup offers starter `implementor` and `worker` roles you can edit
([delegated-runs.md](docs/delegated-runs.md#execution)). An agent off this Mac can
delegate too (`oo runs delegate --origin <name>`) and be woken by a command you configure
when each run ends ([scheduler.md](docs/scheduler.md#waking-an-outside-caller)).

Some core principles drive the design and features of this harness:

1. **Sessions are the ultimate source of truth** for the work your agents do, and should be
   leveraged as such.
2. **Context is everything.** Sessions are easily poisoned and immediately become biased. We
   want to keep sessions in the
   [smart zone](https://www.aihero.dev/ai-coding-dictionary/smart-zone).
3. **The more harness-agnostic your workflows are, the better.** Which coding agent actually
   implements the work should be as trivial a detail as possible.

## Who this is for

- Most of your agent work runs locally, on your own machine.
- You use more than one harness and want to keep it that way.
- You run many sessions at once and want to stay on top of all of them.

## Install

```bash
npm install            # once, from the repo root; needs Node 22+
./oo                   # guided first-run setup
```

Setup walks privacy boundaries, credentials, the supported-harness review, permission mode,
and macOS always-on services: [docs/onboarding.md](docs/onboarding.md).

Always-on services run a pinned copy of one commit, not your checkout, so editing or switching
branches never touches the live daemon. To install or upgrade, run from a checkout:

```bash
scripts/install-runtime.sh [<git-ref>]   # default HEAD, e.g. origin/main
```

How the pinned runtime works: [docs/daemon.md](docs/daemon.md#pinned-runtime).

### Transcript search with AgentsView

Run `oo search --coverage` to check [local search coverage](docs/sessions.md#search-coverage).
`oo search` uses [AgentsView](https://github.com/kenn-io/agentsview) for discovery and retrieval.
See `oo search --help` for fallback limits.

On macOS, onboarding offers to install agentsview, add Owner Operator's own sessions to its
sources, start it at login with telemetry off, index everything, and prove `oo search` answers
through it ([docs/onboarding.md](docs/onboarding.md#transcript-search-index)). Run `/onboarding`
to set it up later or retry. To set it up by hand instead:

1. Install agentsview ([install options](https://github.com/kenn-io/agentsview/blob/65523169ae016d10112b70ed3410487204764fbc/README.md#L23-L44)) and start its daemon with
   `DO_NOT_TRACK=1 agentsview daemon start`, which keeps any usage telemetry off
   ([privacy](https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/docs/configuration.md#L2904-L2909)).
2. To include Owner Operator's own history, add its store to `~/.agentsview/config.toml`,
   using your absolute `OO_HOME` path, then run `agentsview daemon restart`:

   ```toml
   [[session_sources]]
   agent = "pi"
   dir = "/Users/<you>/.owner-operator/sessions"
   ```

3. For `--semantic` and `--hybrid`, enable `[vector]` with a local embeddings server and a model
   of your choice; any OpenAI-compatible endpoint works (Ollama, llama.cpp `llama-server`,
   LM Studio). Follow [Enabling `[vector]`](https://github.com/kenn-io/agentsview/blob/65523169ae016d10112b70ed3410487204764fbc/docs/semantic-search.md#L23-L65), then run
   `agentsview embeddings build`. The first build embeds your whole history and can take hours.

Check that `oo search --query <term>` reports `backend=agentsview`. With a local archive,
search reports a daemon outage instead of returning partial file results. Machines without
an archive can still fall back to plain files. `oo search --coverage` reports a missing archive.

Known limits:

- agentsview indexes every session it finds, including blacklisted ones. Owner Operator still
  drops blacklisted results before showing them.
- How results differ between backends, and which flags always run on session-grep:
  `oo search --help`, section Backends.

## Talking to the agent

You talk to Owner Operator through `oo`, a terminal agent. Run `oo` for an interactive
session; `--continue` picks up your most recent thread. For example:

- "Give me a breakdown of all the projects we worked on last week — any loose ends we need
  to tie up?"
- "This claude code session is going in circles, give me a prompt to course-correct it."
- "Implement gh issue #4 and delegate it to codex; break the work into separate agents if
  needed, and fire off a claude fable review agent for the overall work."

## Harness-to-harness interaction

As Owner Operator can drill down into other sessions, other harness agents can also "drill
up" and get context from Owner Operator and even invoke its native tooling. Think of it like
an IC referring to a manager for context. Any coding agent can shell out to `oo` for a
headless turn (`oo -p "…"`), or invoke operations directly — `oo session-state list --json`,
for example, prints the current session rows with no model call. Flags and rules:
[docs/cli.md](docs/cli.md).

## The widget

A floating macOS panel that shows your sessions, the ones needing attention first, so you can
see what's working, what's waiting, and what you left open. With the daemon running:

```bash
cd apps/widget && make run
```

Behavior and boundaries: [docs/widget.md](docs/widget.md).

## The daemon

`oo daemon` is the long-lived local process hosting the state, session monitor, scheduler,
and loopback Gateway. Lifecycle, discovery, and LaunchAgents: [docs/daemon.md](docs/daemon.md).

## How it works

Built on the [pi coding agent](https://github.com/earendil-works/pi); how Owner Operator
uses it is [docs/agent.md](docs/agent.md). Every surface has its own page in
[docs/](docs/):

```sh
npm run docs:list      # every page with its summary and read-when hints
```
