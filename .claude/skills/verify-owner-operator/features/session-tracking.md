# Session tracking

Owner Operator observes the child's transcript as a session thread, sees the turn finish, reads the reply, and writes a status summary.

## Sub-features

- `observed` gives the child session a `threads` row under the harness's transcript format (`claude`, `codex`, `cursor`, `opencode`, `antigravity`).
- `project` records the run's working folder as the thread's `project`, and a known `repo`.
- `finished` leaves the latest `thread_details` state off `working` once the run ends.
- `reply` has the transcript reader return the assistant message containing the nonce.
- `summary` gives the thread a `written_by='model'` status summary.
- `busy-summary` keeps a continuously active session's status line updating while it works (#286).

## How to get to it (user POV)

- The widget row's title, state, and summary.
- `oo session-state list` and `oo db query` over `threads` and `thread_details`.
- `oo search --session <id>` and `--skim <id>`.

## Driving it with verify-oo

Preconditions:

- A completed harness turn with its `childSessionId`.

- **Observed.** Run `oo db query "select id, source, app, transcript_path from threads where id = '<child>'" --json`. One row whose `source` matches the harness.
- **Project.** Run `oo db query "select repo, project from threads where id = '<child>'" --json`. `project` resolves to the run's `cwd` and `repo` is not `(unknown)`.
- **Finished.** Run `oo db query "select version, written_by, state from thread_details where thread_id = '<child>' order by version desc limit 1" --json`. `state` is `idle` or `needs-you` within 120 seconds. `working` after the run ended means the reader missed the reply.
- **Reply.** Run `oo search --session <child> --query <nonce> --role assistant --json`. A match whose role is `assistant`.
- **Summary.** Run `oo db query "select status_summary from thread_details where thread_id = '<child>' and written_by = 'model' and status_summary is not null order by version desc limit 1" --json`. One non-null row within 60 seconds.
- **Busy summary.** The `busy` turn runs 30 short tool calls back to back, so its child keeps writing while summaries run. While the child is `working`, each poll records its `threads.last_message_at` and `enriched_through_message_at` in `busy-watermarks-<label>.json`. Both take at least two distinct values: the child kept writing, and accepted assessments kept advancing. Fewer than two last messages means the child never kept writing, so the check reports `skip`. Status line wording is evidence only, because enrichment keeps the previous line when the task's state has not changed. A pass proves the line keeps updating, not that any one assessment was overtaken; `src/session-monitor/busy-session-summary.integration.test.ts` forces that race.

## Gotchas

- Known gap `child-summary`: a finished delegated child projects as done, and enrichment skips done rows, so `summary` fails for every harness today.
- Known gap `summary-1200`: summaries see only the first 1,200 characters of a reply for sources other than Claude, Codex, and Pi (`AGENT_STATE_RESULT_MAX_LENGTH`). No delegated child gets a summary, so this cannot be observed live yet.
- `session-state list` omits done rows, so a finished child is absent there by design. Read tracking from the database.
