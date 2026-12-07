---
title: "Onboarding"
summary: "First-run setup: privacy boundaries, credentials, harness review, permission mode, always-on services"
read_when:
  - Running or revisiting first-run setup
  - Debugging setup-required or fail-closed behavior
---

# Onboarding

`./oo` starts guided setup when needed. Setup creates `~/.owner-operator/workspace`, asks
which coding projects are off-limits, offers to copy existing standalone Pi authorizations and
model settings, then shows every supported harness and recognized app or CLI on one review
surface. Setup also asks whether shell commands and changes should ask, run automatically, or
remain unavailable. Standalone Pi is optional; fresh installs use Owner Operator's built-in
provider login and store credentials under `~/.owner-operator/pi`. Harnesses start included;
mark any to ignore. It then configures macOS always-on services, which run a
[pinned runtime](daemon.md#pinned-runtime) of the current commit, the transcript search index,
the outside-agent skill, the active window, and skills. The copy does not change standalone Pi.
Setup ends by offering to install the starter delegated-run roles; the offer is not a setup step,
so declining it, or an install that finished setup before the offer existed, leaves setup
complete ([delegated-runs.md](delegated-runs.md#execution)).

## Transcript search index

On macOS, setup asks to index transcripts with [AgentsView](https://github.com/kenn-io/agentsview),
the discovery backend of `oo search` ([README](../README.md#transcript-search-with-agentsview)).
Accepting runs [`setupAgentsview`](../src/agent/agentsview-setup.ts):

1. Installs AgentsView with its official installer when no `agentsview` is on `PATH` or in
   `~/.local/bin`.
2. Adds `$OO_HOME/sessions` to `[[session_sources]]` in its `config.toml` once, keeping the rest
   of the file.
3. Restarts its daemon with `DO_NOT_TRACK=1`, so a daemon already running with telemetry on is
   replaced and the new source is read, and
   writes the `com.owner-operator.agentsview` LaunchAgent, which runs `agentsview daemon start` at
   login and logs to `$OO_HOME/agentsview.log`.
4. Rescans every source, then runs `oo search --backend agentsview` through the daemon. That
   backend fails instead of falling back to session-grep, so success proves search uses the
   index.

A failure is reported and recorded as `searchIndex: "failed"` in `onboarded.json`; setup still
finishes, `oo search` falls back to session-grep, and `/onboarding` retries. Declining records
`"declined"`.

## Outside-agent skill

Setup then links the [outside-agent skill](cli.md) (`oo skill install`) without asking, into the
skills folders of the Claude Code, Codex, and Cursor harnesses kept in the harness review. For a
harness marked ignored, it removes only a link `oo skill install` made. It never touches a file,
copied skill, or link it did not make; `oo skill install` replaces a copy on request. The shared root `~/.agents/skills/owner-operator` is linked while any
supported harness is kept; a harness that reads that root itself sees the skill even when ignored.
A harness counts as kept when the review includes it, through its standard roots or explicit ones.
The summary, also recorded as `agentSkill` in `onboarded.json`, separates harnesses whose link
resolves to the skill, links that do not resolve, folders skipped (missing, or holding the owner's
own file or skill copy), ignored harnesses, and included harnesses with no skills folder `oo` links. Rerunning
`/onboarding` applies the current harness review again. Links point into the install that ran setup.

Until setup finishes, headless calls and transcript/model processing fail closed: the daemon
does not scan or enrich transcripts, headless model calls return setup-required, and the
widget displays setup-required. The versioned consent marker records the reviewed harness IDs
and an access contract hash ([sessions.md](sessions.md) covers what reopens the review).

`./oo doctor` (or `./oo status`) prints the effective home, workspace, task directory,
credentials/model source, transcript stores, session host roots, skills, tools, and permission
mode without printing secrets. Use `/permissions` to change the mode, `/permission-system
show` to inspect the composed Pi rules, or `/onboarding` to revisit setup.
