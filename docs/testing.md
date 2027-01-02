---
title: "Testing"
summary: "Test tiers, hermetic rule, and the checks CI runs"
read_when:
  - Adding or placing a test
  - Running checks locally before a PR
---

# Testing

Guards the four public seams: state, session monitor, scheduler, and Gateway/daemon end to end.
Default tests are model-free and deterministic.

## Tiers

Tier = filename suffix, colocated with the code it covers. Cross-cutting tests live in
[`test/`](../test/).

| Tier | Suffix | Model? | Disk/Net | In `npm test`? | Proves |
|------|--------|--------|----------|----------------|--------|
| unit | `*.test.ts` | no | none | yes | one module in isolation |
| integration | `*.integration.test.ts` | no | temp `HOME`/`OO_HOME` | yes | several modules over real fixtures |
| e2e | `*.e2e.test.ts` | no | ephemeral port / subprocess | yes | a whole surface (daemon HTTP+SSE, `oo` CLI) |
| smoke | `*.smoke.ts` | no | live machine | no (manual) | the digest against your real sessions |
| live | `*.behavior.ts` / `*.live.test.ts` | yes (paid) | real model | no (gated) | the agent can answer in prose |

**Hermetic rule.** Default `npm test` never makes a paid call, hits a live model, or reads
your real sessions — each default tier points `HOME`/`OO_HOME` at a fresh `mkdtemp` and tears
it down. `live` is opt-in (auto-skips without auth); `smoke` is run by hand.

**Whole-product live check.** The tiers above cannot see a harness change its storage. The
[`verify-owner-operator`](../.claude/skills/verify-owner-operator/SKILL.md) skill drives real
turns on every installed harness through the installed daemon or an isolated checkout daemon, and
reports per feature with evidence.

**The widget suite stays off your desktop.** Its windows are real ones, kept transparent by
[`hideFromOwner()`](../apps/widget/Tests/oo-widgetTests/HiddenWindow.swift): they take the tests'
events, ignore your mouse, and never take the keyboard. Copy and paste run against a private
pasteboard, so your clipboard is not touched. A new window test uses the same call. To check a run,
build [`DesktopCheck.swift`](../apps/widget/Tests/DesktopCheck.swift) and give it the test command. It
samples visible windows, the frontmost app, keyboard focus, and the clipboard until the command ends,
and its header says how it reads each one.

## Layout

```
test/
  run.mjs                    root src tier runner
  eval-daemon.integration.test.ts
  pinned-runtime.e2e.test.ts dev checkout edits never change or restart the installed daemon
  scan.integration.test.ts   real scan subprocess over session files + git
  sessions-grep.integration.test.ts

src/gateway/test/
  helpers/index.ts           cross-seam tempOoHome, fakeScanRow, waitFor
```

Tests stay colocated with their source; root `test/` holds cross-cutting integration tests.
Tiers are discovered by suffix — drop a `*.integration.test.ts` under the runner's roots and
`run.mjs` picks it up.

**Fixtures.** Built inline; promote into `fixtures/<format>/` once reused across ≥2
tests. Split by transcript format (each a distinct parser) — Conductor/Superset are hosts.
Committed fixtures must be sanitized: no personal paths, repos, or names.

## Running

Replace every `/explicit/...` path and `<exact-model-id>` below with a real local value before
running an opt-in command; they are documentation placeholders, not repository defaults.

```sh
npm test                                              # hermetic: unit + integration + e2e
npm run typecheck                                     # tsc: src, eval, test, scripts + workspaces
npm run lint                                          # oxlint
npm run test:integration                              # one tier
npm run poll:smoke                                    # smoke — reads your live sessions
npm run test:agent                                     # live — needs model auth, paid
npm run eval:behavioral -- --label "<campaign>" \
  --notes "<claim>"                                    # see agent-eval contract below
OO_RUN_LIVE_ACP_TEST=1 npm run test:agent-runs:live    # real Claude/acpx kill + resume
OO_RUN_LIVE_CODEX_ACP_TEST=1 \
  npm run test:agent-runs:codex-live                    # real Codex ACP startup + turn
OO_RUN_LIVE_DELEGATED_IDENTITY=1 \
OO_LIVE_IDENTITY_HARNESS=codex \
OO_LIVE_IDENTITY_MODEL=<exact-model-id> \
OO_LIVE_IDENTITY_EFFORT=high \
OO_LIVE_IDENTITY_CREDENTIAL_SOURCE=/explicit/harness/credential-file \
OO_LIVE_IDENTITY_CONFIG_SOURCE=/explicit/harness/config-file \
  npm run test:delegated-identity:live                  # Gateway → real delegated lifecycle
OO_RUN_LIVE_CANCEL_RESUME=1 \
OO_LIVE_RESUME_HARNESS=codex \
OO_LIVE_RESUME_MODEL=<exact-model-id> \
OO_LIVE_RESUME_EFFORT=high \
  node --import tsx src/agent-runs/resume-cancelled.live.test.ts # CLI cancel + same-conversation recall
cd apps/widget && swift test                            # widget (Swift)
```

The isolation, credential, teardown, diagnostics, and publication contracts for opt-in agent evals
live in [Agent evaluations](evals.md). The operational Promptfoo catalog is
[`eval/README.md`](../eval/README.md).

CI runs on every PR and every landing on `main`: [`ci.yml`](../.github/workflows/ci.yml);
the widget suite: [`widget.yml`](../.github/workflows/widget.yml) (macOS, path-filtered).
