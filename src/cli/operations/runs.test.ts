// Unit: `oo runs delegate` offers --role only for roles configured under $OO_HOME/workspace/roles/.
// Help and parsing read the workspace each time; the --role checks exit before any Gateway call.
import assert from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runs } from "./runs";
import { runNoun, verbHelp } from "./operation";

const home = mkdtempSync(join(tmpdir(), "oo-runs-roles-"));
const roles = join(home, "workspace", "roles");
const previousHome = process.env.OO_HOME;
process.env.OO_HOME = home;

const help = (): string => verbHelp("runs", "delegate", runs.verbs.delegate!);
async function exitCode(...args: string[]): Promise<{ code: number; stderr: string }> {
  let stderr = "";
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  try {
    return { code: await runNoun("runs", runs, ["delegate", "--harness", "codex", ...args, "task"]), stderr };
  } finally {
    process.stderr.write = write;
  }
}

try {
  assert.doesNotMatch(help(), /--role <value>/, "with no role configured, delegate offers no --role flag");
  assert.match(help(), /No role is configured/, "the guide says no role is configured");
  const unconfigured = await exitCode("--role", "worker");
  assert.equal(unconfigured.code, 2, "--role with no role configured is a usage error");
  assert.match(unconfigured.stderr, /Unknown option '--role'/, "the flag itself is unknown");

  for (const [role, text] of [["worker", "Work."], ["reviewer", "Review."], ["blank", "  \n"]]) {
    mkdirSync(join(roles, role), { recursive: true });
    writeFileSync(join(roles, role, "prompt.md"), text);
  }
  writeFileSync(join(roles, ".DS_Store"), "");
  assert.match(help(), /--role <value>\s+reviewer, worker; omitted/, "help lists exactly the configured roles");
  assert.match(help(), /--role reviewer "/, "the example uses a configured role");
  for (const role of ["blank", "implementor"]) {
    const refused = await exitCode("--role", role);
    assert.equal(refused.code, 2, `--role ${role} is refused`);
    assert.match(refused.stderr, /--role must be a configured role: reviewer, worker/, `--role ${role} names the configured roles`);
  }
} finally {
  if (previousHome === undefined) delete process.env.OO_HOME;
  else process.env.OO_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
}

process.stdout.write("ok - delegate's --role flag is built from the configured roles\n");
