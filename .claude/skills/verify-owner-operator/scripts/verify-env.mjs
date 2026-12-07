// The two environments the verifier runs processes with. `oo` CLI calls keep the caller's session
// identity, because `oo runs delegate` detects its parent from it and the widget check asserts the
// child nests under that parent. The checkout daemon is a service, not a caller, so it starts with
// every ambient agent variable scrubbed.
import { CALLER_SESSION_ENV, withoutAmbientAgentEnv } from "../../../../packages/core/src/caller-env.mjs";

/** Agent policy the verifier drops for every process, so an agent caller with no approved
 * baseline still gets the harness default (as the owner's manual live checks did). */
export const VERIFIER_DROPPED_POLICY_ENV = Object.freeze(["OO_AGENT", "OO_AGENT_RUN_LEASE_ID"]);

export function verifierCliEnv(parent = process.env) {
  const env = { ...parent };
  for (const name of VERIFIER_DROPPED_POLICY_ENV) delete env[name];
  return env;
}

export function verifierDaemonEnv(cliEnv) {
  return withoutAmbientAgentEnv(cliEnv);
}

/** The parent `oo runs delegate` should record under `env`, in the CLI's precedence: an explicit
 * `--from-session`, the Operator's own session, then the calling coding session. */
export function expectedParentSession(env, explicit) {
  const present = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  return present(explicit) ?? present(env.OO_CURRENT_SESSION_ID)
    ?? CALLER_SESSION_ENV.map((name) => present(env[name])).find(Boolean);
}
