// Unit: the live verifier keeps the caller's session for `oo` CLI calls (so `oo runs delegate`
// records the parent the widget check asserts) and scrubs every ambient agent variable from the
// checkout daemon. Scrubbing the CLI environment too made the parent null and let the nesting
// assertion pass vacuously.
import assert from "node:assert/strict";
import { AMBIENT_AGENT_ENV, CALLER_SESSION_ENV } from "@owner-operator/core";
import { parentSessionId } from "../src/shared/caller-session";
import {
  expectedParentSession,
  verifierCliEnv,
  verifierDaemonEnv,
} from "../.claude/skills/verify-owner-operator/scripts/verify-env.mjs";

const polluted: Record<string, string | undefined> = { PATH: "/usr/bin" };
for (const key of AMBIENT_AGENT_ENV) polluted[key] = `ambient-${key}`;

const cli = verifierCliEnv(polluted);
assert.equal(cli.OO_AGENT, undefined, "the CLI drops OO_AGENT");
assert.equal(cli.OO_AGENT_RUN_LEASE_ID, undefined, "the CLI drops the run lease");
for (const key of CALLER_SESSION_ENV) assert.equal(cli[key], `ambient-${key}`, `the CLI keeps ${key}`);
assert.equal(polluted.OO_AGENT, "ambient-OO_AGENT", "the parent environment is not mutated");

const daemon = verifierDaemonEnv(cli);
assert.equal(daemon.PATH, "/usr/bin");
for (const key of AMBIENT_AGENT_ENV) assert.equal(daemon[key], undefined, `the daemon gets no ${key}`);

// The verifier's expected parent is the one the CLI itself resolves from that environment.
const resolvedBy = (env: Record<string, string | undefined>, explicit?: string) => {
  const keys = ["OO_CURRENT_SESSION_ID", ...CALLER_SESSION_ENV];
  const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return parentSessionId(explicit);
  } finally {
    for (const key of keys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
};
const cases: Array<[Record<string, string | undefined>, string | undefined]> = [
  [{ CODEX_THREAD_ID: "codex-parent" }, undefined],
  [{ CLAUDE_CODE_SESSION_ID: "claude-parent", CURSOR_CONVERSATION_ID: "cursor" }, undefined],
  [{ OO_CURRENT_SESSION_ID: "operator", CODEX_THREAD_ID: "codex" }, undefined],
  [{ CODEX_THREAD_ID: "codex" }, "explicit"],
  [{}, undefined],
];
for (const [env, explicit] of cases) {
  const verifierEnv = verifierCliEnv({ PATH: "/usr/bin", OO_AGENT: "1", ...env });
  assert.equal(expectedParentSession(verifierEnv, explicit), resolvedBy(verifierEnv, explicit), JSON.stringify({ env, explicit }));
}
assert.equal(
  resolvedBy(verifierCliEnv({ CODEX_THREAD_ID: "codex-parent", OO_AGENT: "1" })),
  "codex-parent",
  "a delegate run from the verifier's CLI environment keeps the detected parent",
);

process.stdout.write("ok — verify-oo env: CLI keeps the caller's session, daemon gets none\n");
