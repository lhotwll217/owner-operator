# Run origin

`oo runs delegate --origin <name>` accepts only the owner's allowed origins and refuses the rest. The rule and its setting live in [docs/delegated-runs.md](../../../../docs/delegated-runs.md), under the outside-caller paragraph.

## Sub-features

- `default-accepted` delegates with `--origin grok-bot` under the default set. The `agent_runs.origin` value and a `/session-state` row both carry it.
- `default-refused` delegates with an unlisted origin. The error says `Allowed origins: grok-bot, oo-widget-chat.`, and no run with that origin appears.
- `configured-accepted` sets `allowedRunOrigins` to `["oo-verify-caller"]` and delegates with that origin without restarting the daemon.
- `configured-refused` delegates with `--origin grok-bot` under that setting. The error names only `oo-verify-caller`, because the owner's list replaces the default.

## How to get to it (user POV)

- An outside caller such as the Grok Bot runs `oo runs delegate --origin grok-bot "<task>"`.
- The owner edits `allowedRunOrigins` in `$OO_HOME/settings.json`.

## Driving it with verify-oo

Preconditions:

- A checkout target. The check rewrites the temp home's `settings.json`. On the installed target it reports `skip`, so the owner's file is never touched.

- **Launch.** Run `oo runs delegate --harness <role-harness> --no-wait --timeout 60 --json --cwd $TMPDIR --origin <name> "<reply-with-nonce task>"`, then `oo runs cancel <id>` after the reads. The executor starts an accepted run at once, so each of the two accepted runs may spend one short reply turn.
- **Read.** Run `oo db query "SELECT origin FROM agent_runs WHERE id = '<id>'"` and `oo session-state list --json`.

## Gotchas

- The daemon rereads `settings.json` on every delegation. A value that is not an array of non-empty strings logs `setting-rejected` to the daemon log, and the default applies.
- Retry and resume copy a stored origin without checking it, so historical rows such as `omalingua` keep working.
