---
title: "Inspiration"
summary: "Adopted open source borrows with pinned sources"
read_when:
  - Before building a new system, feature, or integration
  - Recording an adopted borrow
---

# Inspiration

Borrow battle-tested, maintained patterns. Check here before designing anything new; hunt
beyond this list when it comes up short; cite the borrow in the issue/PR.

## Sources

One entry per source: a one-line identity, then bulleted **Borrowed** patterns, each pinned to
source. Add a source once and grow its bullets; do not open a second entry for the same project.
Why something was *not* adopted belongs in the issue/PR where that call was made, not here.

- **[agentsview](https://github.com/kenn-io/agentsview/tree/65523169ae016d10112b70ed3410487204764fbc)** — local session archive
  with substring, regex, semantic, and hybrid content search.
  - Borrowed: its [content search API](https://github.com/kenn-io/agentsview/blob/65523169ae016d10112b70ed3410487204764fbc/internal/server/huma_routes_search.go#L39-L60) as an
    optional `oo search` discovery backend, detected through
    [`serve status`](https://github.com/kenn-io/agentsview/blob/65523169ae016d10112b70ed3410487204764fbc/cmd/agentsview/serve_lifecycle.go#L265-L268); hits are mapped back to
    session-grep pointers in `src/session-search/agentsview.mjs`.
  - Borrowed: its [official installer](https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/README.md#L26-L32)
    and [explicit `daemon start`](https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/docs/configuration.md#L632-L635),
    which onboarding runs to install and keep the daemon up (`src/agent/agentsview-setup.ts`).
- **[OpenClaw](https://github.com/openclaw/openclaw/tree/372b527da4a1cee5b819e7852f6e26ef11160e85)** —
  local coding-agent daemon; both the scheduler and the delegated-run substrate borrow from it.
  - Borrowed (scheduler): an explicit
    [cron service facade](https://github.com/openclaw/openclaw/blob/372b527da4a1cee5b819e7852f6e26ef11160e85/src/cron/service-contract.ts#L27-L45),
    [Croner time-zone evaluation](https://github.com/openclaw/openclaw/blob/372b527da4a1cee5b819e7852f6e26ef11160e85/src/cron/schedule.ts#L13-L55),
    [fresh isolated sessions](https://github.com/openclaw/openclaw/blob/372b527da4a1cee5b819e7852f6e26ef11160e85/docs/automation/cron-jobs.md#L203-L220),
    an installed [service version stamp](https://github.com/openclaw/openclaw/blob/372b527da4a1cee5b819e7852f6e26ef11160e85/src/daemon/service-env.ts#L430-L446),
    LaunchAgent [enable → kickstart → bootstrap recovery](https://github.com/openclaw/openclaw/blob/d4e93e791bc5/src/daemon/launchd.ts#L656-L684),
    and the [docs-list script](https://github.com/openclaw/openclaw/blob/372b527da4a1cee5b819e7852f6e26ef11160e85/scripts/docs-list.js#L1-L179)
    behind `npm run docs:list`.
  - Borrowed (delegated runs, [#69](https://github.com/lhotwll217/owner-operator/issues/69); ACP
    control-plane patterns studied, MIT, pinned `6bd9e5f158f7b5dcb54491425ee54135abecc825`): a
    runtime-agnostic durable task ledger with per-runtime adapters and monotonic terminal states
    ([tasks](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/docs/automation/tasks.md));
    liveness as an in-process active-turn set plus durable rows, never persisted metadata alone
    ([active-turns](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/src/acp/control-plane/active-turns.ts#L1-L47));
    the control plane owning its own turn deadline because a launcher timeout after partial output
    reads as completion
    ([runtime](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/extensions/acpx/src/runtime.ts#L80-L87));
    two-level resume identity — harness session id + acpx record id
    ([handle-ensure](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/src/acp/control-plane/manager.runtime-handle-ensure.ts#L95-L154));
    and process ownership through a
    [durable pre-spawn lease](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/extensions/acpx/src/runtime.ts#L967-L987)
    plus a fail-closed
    [startup orphan reaper](https://github.com/openclaw/openclaw/blob/6bd9e5f158f7b5dcb54491425ee54135abecc825/extensions/acpx/src/process-reaper.ts#L413-L446).
  - Borrowed (delegated-run effort, [#104](https://github.com/lhotwll217/owner-operator/issues/104)):
    the normalized `minimal | low | medium | high | xhigh` subset of OpenClaw's canonical
    [thinking-level vocabulary](https://github.com/openclaw/openclaw/blob/8c802aa683510c7f7503597b54c3021733245e59/src/auto-reply/thinking.shared.ts#L7-L16).
- **[pi-subagents](https://github.com/nicobailon/pi-subagents/tree/c940fe20e86d9ba429eebcac809ec79d478ef206)** —
  pi-only subagent framework; a design donor, not a dependency.
  - Borrowed: its versioned lifecycle-artifact contract and lifecycle state names informed the
    `agent_runs` shape
    ([types](https://github.com/nicobailon/pi-subagents/blob/c940fe20e86d9ba429eebcac809ec79d478ef206/src/shared/types.ts#L34),
    [README](https://github.com/nicobailon/pi-subagents/blob/c940fe20e86d9ba429eebcac809ec79d478ef206/README.md#L257-L279)).
  - Borrowed (design donor): the
    [Pi bundled subagent example](https://github.com/earendil-works/pi/blob/f4e9ca7466b5576090d1093c27fe38d73909f3d2/packages/coding-agent/examples/extensions/subagent/README.md)
    — spawn-and-parse in a few hundred lines.
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** (Nous Research) — proven patterns
  at viral scale.
  - Borrowed: skills grown from experience, persistent memory, and one gateway process serving many
    chat surfaces — the pattern source for skills, memory, and surface design
    ([overview](https://github.com/NousResearch/hermes-agent/blob/766c617e8356b9db7efd059c48156f68ff6b8fc0/README.md#L19-L28)).
- **[opencode](https://github.com/sst/opencode)** — widely used local coding agent.
  - Borrowed: a session source to read
    ([session model](https://github.com/sst/opencode/blob/4a81e8392b4c18cbcc0914527bdab8ff94b9a434/packages/opencode/src/session/session.ts#L57-L118),
    [#16](https://github.com/lhotwll217/owner-operator/issues/16)) and a reference
    [terminal-agent codebase](https://github.com/sst/opencode/blob/4a81e8392b4c18cbcc0914527bdab8ff94b9a434/packages/opencode/src/cli/cmd/tui.ts#L72-L103).
- **[pi-tool-display](https://github.com/MasuRii/pi-tool-display/tree/91cef7580078371f8dc49a8607222807ad6a424d)** —
  the pinned Pi extension that owns Owner Operator's ordinary terminal tool presentation.
  - Borrowed: compact built-in and opt-in custom tool rendering with standard Pi expansion
    ([features](https://github.com/MasuRii/pi-tool-display/blob/91cef7580078371f8dc49a8607222807ad6a424d/README.md#L17-L32)),
    plus registration through the package's public consumer adapter
    ([adapter](https://github.com/MasuRii/pi-tool-display/blob/91cef7580078371f8dc49a8607222807ad6a424d/tool-display-api-consumer.js#L1-L36)).
- **[session-grep](https://github.com/lhotwll217/session-grep)** — the search primitive we vendor
  ([#20](https://github.com/lhotwll217/owner-operator/issues/20)).
  - Borrowed: the house vendoring model — the shared wrapper owns local policy (sources, blacklist),
    and its private `vendor/` receives the
    [pinned upstream primitive](https://github.com/lhotwll217/session-grep/blob/787f87e418329db9cca80c71f8b3bae11a31aa34/skills/session-grep/session-grep.mjs#L1-L5)
    untouched.
- **[Promptfoo](https://github.com/promptfoo/promptfoo/tree/7d26d8f3cccb35dc6df53b18af32f0082cef2197)** —
  first-party real-agent evaluation examples.
  - Borrowed (behavioral harness, [#129](https://github.com/lhotwll217/owner-operator/issues/129)):
    serialize mutation-capable cases
    ([advanced config](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/claude-agent-sdk/advanced/promptfooconfig.yaml#L8-L23))
    and capture/reset observable effects after each case
    ([hooks](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/claude-agent-sdk/advanced/hooks.js#L58-L98));
    configure real-provider sandbox behavior
    ([advanced options](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/claude-agent-sdk/advanced-options/promptfooconfig.yaml#L7-L16));
    capture real agent turns
    ([tracing](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/claude-agent-sdk/basic/promptfooconfig.tracing.yaml#L15-L50));
    and evaluate real agent providers in fixture workspaces with observable assertions
    ([agent SDK comparison](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/compare-agentic-sdks/promptfooconfig.yaml#L9-L76),
    [outcome assertion](https://github.com/promptfoo/promptfoo/blob/7d26d8f3cccb35dc6df53b18af32f0082cef2197/examples/compare-agentic-sdks/promptfooconfig.yaml#L89-L123)).
- **Agent Deck**
  - Borrowed: one canonical, ordered tool registry and exact-set regression tests
    ([registry contract](https://github.com/asheshgoplani/agent-deck/blob/350a640649d9c4d6b52524030f63d426dcd309d0/internal/session/toolregistry.go#L15-L33),
    [canonical test](https://github.com/asheshgoplani/agent-deck/blob/350a640649d9c4d6b52524030f63d426dcd309d0/internal/session/toolregistry_test.go#L8-L27)).
- **Herdr** — AGPL-3.0-or-later/commercial, so no code was copied
  ([license declaration](https://github.com/ogulcancelik/herdr/blob/3a8490f6515dfea13292ae28e34f1174d2f68af1/README.md#L81-L88)).
  - Borrowed: the separation of host workspace/pane identity from an opaque upstream agent-session
    reference
    ([snapshot](https://github.com/ogulcancelik/herdr/blob/3a8490f6515dfea13292ae28e34f1174d2f68af1/src/persist/snapshot.rs#L11-L29),
    [reference](https://github.com/ogulcancelik/herdr/blob/3a8490f6515dfea13292ae28e34f1174d2f68af1/src/persist/snapshot.rs#L97-L116)).
- **Paperclip**
  - Borrowed: stable runtime identity, adapter-owned native session decoding, and a versioned parser
    boundary
    ([Pi codec](https://github.com/paperclipai/paperclip/blob/ce7dedf33d2689673826ffdcfd6af7ee06be39af/packages/adapters/pi-local/src/server/index.ts#L7-L49),
    [parser contract](https://github.com/paperclipai/paperclip/blob/ce7dedf33d2689673826ffdcfd6af7ee06be39af/server/src/adapters/plugin-loader.ts#L82-L109)).
- **Harnss**
  - Borrowed: the distinction between an engine ID and a concrete installed agent
    ([types](https://github.com/OpenSource03/harnss/blob/dc1dfd8a33caa46a1eefcfe9e14697b27ac4c33d/shared/types/engine.ts#L19-L28),
    [installed record](https://github.com/OpenSource03/harnss/blob/dc1dfd8a33caa46a1eefcfe9e14697b27ac4c33d/shared/types/registry.ts#L8-L25)).
- **Conductor**
  - Borrowed: validation that a workspace host and the harness running inside it are separate — one
    workspace may run Claude Code, Codex, Cursor, or OpenCode
    ([workspace guide](https://www.conductor.build/docs/first-workspace),
    [workspace model](https://www.conductor.build/docs/concepts/workspaces-and-branches)).
- **Superset**
  - Borrowed: a worktree home configurable globally and per project, so host detection reads those
    settings instead of assuming `~/.superset/worktrees`
    ([schema](https://github.com/superset-sh/superset/blob/df775f8e62c82758cf37ef47f6a9a20978de4df0/packages/host-service/src/db/schema.ts#L60-L91),
    [resolution](https://github.com/superset-sh/superset/blob/df775f8e62c82758cf37ef47f6a9a20978de4df0/packages/host-service/src/trpc/router/settings/worktree-location.ts#L11-L73)).

## pi — the toolkit we build on

[pi](https://github.com/earendil-works/pi) ships most agent plumbing (sessions, tools,
skills, extensions, modes); check its toolbox first. Tracked implementations:

| pi piece | Where it runs here |
|---|---|
| `@earendil-works/pi-coding-agent` | `src/agent/` and `src/cli/interactive.ts` — session build, tools, skills, saved sessions, and pi interactive mode |
| `@earendil-works/pi-ai` | model, tool, and credential types (`src/agent/agent.ts`, `src/agent/enrichment.ts`) |
| `@earendil-works/pi-schema` | JSON Schema builders for tool parameters (`src/agent/enrichment.ts`); Pi validates tool arguments with it |
| [`croner`](https://github.com/Hexagon/croner) | `src/scheduler/schedule.ts` — cron expression and IANA time-zone math only |
| [`acpx`](https://github.com/openclaw/acpx) (MIT, pinned `0.21.0`) | `src/agent-runs/acp-launcher.ts` — the Agent Client Protocol wire runtime for delegated children (spawn, handshake, resume, typed event stream) on the official ACP SDK. Effort uses the generic runtime's adapter-advertised [`configOptionKeys` and `setConfigOption`](https://github.com/openclaw/acpx/blob/2d735cf18220e539bf7961a996bff0aceefcf3b0/src/runtime.ts#L282-L318), not a harness-specific path. Owner Operator keeps the control plane (`agent_runs`) and resolves directly pinned adapter entrypoints for [`@agentclientprotocol/claude-agent-acp` `0.95.0`](https://github.com/agentclientprotocol/claude-agent-acp/blob/ebfbfbdaa9c2a6a8bd9eb0a4965b521009152350/package.json#L1-L26) and [`@agentclientprotocol/codex-acp` `2.2.2`](https://github.com/agentclientprotocol/codex-acp/blob/202e66e63343ec4f5a5e35ab590251d813d129ca/package.json#L1-L16), so the package lock—not an `npx` range cache—owns adapter compatibility. |
| `jsonc-parser` | `packages/core/src/permissions.mjs` — parse and locate Pi's comment-bearing config ([source](https://github.com/microsoft/node-jsonc-parser/blob/3c9b4203d663061d87d4d34dd0004690aef94db5/src/main.ts#L100-L114)), then apply targeted edits without replacing the document ([source](https://github.com/microsoft/node-jsonc-parser/blob/3c9b4203d663061d87d4d34dd0004690aef94db5/src/main.ts#L400-L423)) |

Issue #89's separate raw-tool expansion follows Pi's expandable-component contract: tool rows
re-render from `setExpanded`
([tool component](https://github.com/earendil-works/pi/blob/f4e9ca7466b5576090d1093c27fe38d73909f3d2/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L201-L224))
and the host applies expansion to each expandable chat component
([interactive mode](https://github.com/earendil-works/pi/blob/f4e9ca7466b5576090d1093c27fe38d73909f3d2/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3754-L3767)).
Pi has no supported hook that suppresses a built-in tool row while retaining it for later
expansion, so Owner Operator keeps the existing construction-site shim narrow: it gates only the
row's `render` method and leaves execution, updates, ordering, and expansion ownership with Pi.

Issue #131's root cwd restoration adapts the exact installed
`@earendil-works/pi-coding-agent` 1.4.0 runtime contract: OO resolves its State/Git selection before
the shared runtime factory constructs services, and reopens the same session through Pi's
[`switchSession`](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/agent-session-runtime.ts#L196-L224)
only after Pi's
[`agent_settled`](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/agent-session.ts#L1078-L1100)
event. OO preserves Pi's teardown-before-rebuild ordering and stable session ID, while deliberately
keeping the Pi header as install-root lookup identity rather than task assignment. The manager's
supported
[`create`/`open` cwd contract](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/src/core/session-manager.ts#L1755-L1786)
is used without introducing a separate runtime or session store.

Permission gating is adopted wholesale from
[`@gotgenes/pi-permission-system`](https://pi.dev/packages/pi-permission-system). The full
contract, with every claim pinned to the extension's source, lives in
[agent.md — Permissions](agent.md#permissions).

For pi-facing behavior, search the live [pi package catalog](https://pi.dev/packages) plus
npm/GitHub before building local behavior; cite the adopted package or rejection reason in
the issue/PR.
