# Roles

`oo runs delegate --role <name>` sends the child the task, then `$OO_HOME/workspace/roles/<name>/prompt.md` with its run facts (`{{session_id}}`, `{{depth}}`, `{{max_depth}}`) filled. The code adds no other text. `--help` lists only configured roles, and `--role` refuses any other name before a run is created. A plain run gets the task alone.

## Sub-features

- `role-file` confirms the role's prompt file exists and is non-empty in the target's `$OO_HOME`.
- `delivered` shows the child's first user message is exactly the task, then the prompt file with its facts filled (whitespace collapsed). It runs for the owner's `worker` and `implementor` roles. On a checkout target it also runs for `verify-custom`, a role the script configures by writing only its `prompt.md`.
- `help-lists-configured` shows `oo runs delegate --help` lists exactly the roles whose `prompt.md` is non-blank.
- `unconfigured-refused` shows `--role verify-unconfigured`, which has no prompt, exits 2 with "--role must be a configured role" and writes no run row.

## How to get to it (user POV)

- `oo runs delegate --role <name> "<task>"`.
- The Operator choosing a role when it delegates.
- Setup and `/onboarding` offer to install the starter `implementor` and `worker` prompts.

## Driving it with verify-oo

Preconditions:

- The owner's prompt files exist under `$OO_HOME/workspace/roles/`. A checkout target copies that directory and adds `verify-custom`.

- **Launch.** Run `oo runs delegate --harness claude-code --role worker --no-wait --json --cwd $TMPDIR "<reply-with-nonce task>"`, then the same with `--role implementor` and, on a checkout target, `--role verify-custom`.
- **Delivered.** After the run, run `oo search --session <child> --query <nonce> --role user --json --max-chars 20000`. The user message is the task, then the prompt with facts filled. The script saves it as `prompt-<harness>+<kind>.txt`.
- **Refused.** `oo runs delegate --role verify-unconfigured ...` exits 2 before any run is created; `--help` lists only the configured roles.

## Gotchas

- When the role harness is not installed or is outside `--harness`, the role checks report `skip`. Pass `--role-harness` to run them elsewhere.
- The files are reread for every task message, so an edit applies to the next run.
- A prompt that names `{{session_id}}` fails the turn when the launcher confirmed no child session id.
- The launcher adds no delegation text. An implementor prompt without `{{session_id}}` gives its child no `--from-session` command.
