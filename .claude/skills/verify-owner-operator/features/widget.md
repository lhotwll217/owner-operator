# Widget

The floating panel shows each session in its section. A delegated child is a smaller line under its parent while it works, and it leaves the panel once its run ends. The owner's own sessions move out of Working when their turn ends.

## Sub-features

- `child-row` shows every child on every poll while its run is pending or running, from the launch record before its transcript is indexed (`awaitingTranscript`) and as its thread after. It is in Working, nested under its visible parent (`parentThreadId`, `depth >= 1`), and removed after finish.
- `stale-working` flags, per transcript source, root rows still in Working with no message for 30 minutes and no live delegated child.
- `render` has the real widget binary render the current payload.

## How to get to it (user POV)

- The always-on macOS panel.
- `oo-widget --once`, which prints the panel's sections from the same `/session-state` payload.
- `oo session-state list`.

## Driving it with verify-oo

Preconditions:

- A built widget at the target's `apps/widget/.build/release/oo-widget`. A checkout never borrows the installed binary. Without its own build, `render` reports `skip`.
- `OO_HOME` set to the target daemon's home, because the widget finds its daemon through `$OO_HOME/daemon.json`.

- **Running child.** Launch any turn and poll `oo session-state list --json` every 3 seconds while its run is live. Each poll lists a row whose id is the run id, or the child session id once the run records one. The `widget` turn asks the child to run `python3 -c "import time; time.sleep(45)"` in the foreground before replying with the nonce, so its row is also seen after the transcript is indexed. Expect `section: working` and, with a visible parent, `parentThreadId` equal to the run's parent and `depth >= 1`.
- **Rendered.** Run `oo-widget --once` at that moment. The output contains the child row's `topic`. The script saves it as `widget-while-running.txt`.
- **After finish.** Once the run is terminal, `oo session-state list --json` no longer lists the child.
- **Stale working.** In the final `session-state list`, look for root rows in `working` whose `lastMessageAt` is over 30 minutes old and that are not the parent of a pending or running run. There should be none for any source.

## Gotchas

- Claude Code refuses a foreground `sleep` and backgrounds it, then ends the turn without the nonce. That is why the widget turn waits in Python.
- The child's transcript can settle a poll before its run turns terminal, so a running child may show Idle once. The check needs Working at least once, and the render may carry any title the row had while running, because enrichment retitles rows.
- A reply-only turn usually finishes before a scan admits its child, so its live polls show only the launch-record row. A harness whose transcript the scanner never finds is still checked this way. A reply-only run that finishes before the first poll reports `skip`.
- A child nests only under a parent that is a visible row on the target daemon. A checkout daemon has no run for an agent session that is itself a delegated child (app `Claude SDK`), so that parent is not a row there. To prove nesting from such a session, pass `--from-session` a root visible on the checkout daemon.
- The 30-minute stale threshold is the verifier's own choice, not a product rule. A genuinely long silent turn trips it. Open the transcript to confirm before filing.
