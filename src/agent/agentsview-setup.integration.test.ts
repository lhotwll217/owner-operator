// Integration: onboarding's AgentsView setup over a fake `agentsview` CLI. A missing CLI is
// installed and found in ~/.local/bin even off PATH; Owner Operator's store is appended to an
// existing config once; the daemon is always restarted under telemetry-off; the LaunchAgent starts
// it at login with telemetry off; every source is rescanned; and verification accepts only an
// answer from the agentsview backend.
import assert from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTSVIEW_LAUNCH_AGENT, setupAgentsview, verifyAgentsviewSearch } from "./agentsview-setup";

const root = mkdtempSync(join(tmpdir(), "oo-agentsview-setup-"));
const userHome = join(root, "home");
const ooHome = join(root, "oo-home");
const calls = join(root, "calls.log");
const config = join(userHome, ".agentsview", "config.toml");
const env = { PATH: "/usr/bin:/bin" };
const fakeCli = `#!/bin/sh\necho "DO_NOT_TRACK=$DO_NOT_TRACK HOME=$HOME $*" >> ${JSON.stringify(calls)}\n`;
const callLog = (): string[] => readFileSync(calls, "utf8").trim().split("\n");

try {
  mkdirSync(join(userHome, ".agentsview"), { recursive: true });
  writeFileSync(config, "[vector]\nenabled = false");

  const loaded: string[] = [];
  let installs = 0;
  const first = await setupAgentsview({
    ooHome,
    userHome,
    env,
    async install() {
      installs += 1;
      // The installer's fallback location, which neither PATH above nor a LaunchAgent PATH holds.
      mkdirSync(join(userHome, ".local", "bin"), { recursive: true });
      writeFileSync(join(userHome, ".local", "bin", "agentsview"), fakeCli);
      chmodSync(join(userHome, ".local", "bin", "agentsview"), 0o755);
    },
    async loadLaunchAgent(plist) { loaded.push(plist); },
  });
  const binary = join(userHome, ".local", "bin", "agentsview");
  assert.equal(installs, 1);
  assert.deepEqual({ ...first }, {
    binary,
    installed: true,
    sourceAdded: true,
    launchAgent: join(userHome, "Library", "LaunchAgents", `${AGENTSVIEW_LAUNCH_AGENT}.plist`),
  });
  const sessions = join(ooHome, "sessions");
  assert.equal(readFileSync(config, "utf8"),
    `[vector]\nenabled = false\n\n# Owner Operator's own sessions, added by its onboarding.\n[[session_sources]]\nagent = "pi"\ndir = ${JSON.stringify(sessions)}\n`,
    "the existing config is kept and Owner Operator's store is appended");
  assert.deepEqual(callLog(), [
    `DO_NOT_TRACK=1 HOME=${userHome} daemon restart`,
    `DO_NOT_TRACK=1 HOME=${userHome} source sync --rescan`,
  ], "a new source restarts the daemon so it reads the source, then every source is rescanned");
  assert.deepEqual(loaded, [first.launchAgent]);
  const plist = readFileSync(first.launchAgent, "utf8");
  assert.match(plist, new RegExp(`<string>${binary}</string><string>daemon</string><string>start</string>`));
  assert.match(plist, /<key>DO_NOT_TRACK<\/key><string>1<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.doesNotMatch(plist, /AGENTSVIEW_DATA_DIR/, "the default data directory is not pinned");

  writeFileSync(calls, "");
  const rerun = await setupAgentsview({
    ooHome,
    userHome,
    env,
    async install() { throw new Error("an installed agentsview is not reinstalled"); },
    async loadLaunchAgent() {},
  });
  assert.equal(rerun.installed, false);
  assert.equal(rerun.sourceAdded, false);
  assert.equal(readFileSync(config, "utf8").match(/\[\[session_sources\]\]/g)?.length, 1, "a rerun does not duplicate the source");
  assert.deepEqual(callLog(), [
    `DO_NOT_TRACK=1 HOME=${userHome} daemon restart`,
    `DO_NOT_TRACK=1 HOME=${userHome} source sync --rescan`,
  ], "with the source already present, the running daemon is still replaced so telemetry is off in the one serving search");

  const dataDir = join(root, "data");
  await setupAgentsview({ ooHome, userHome, env: { ...env, AGENTSVIEW_DATA_DIR: dataDir }, async loadLaunchAgent() {} });
  assert.match(readFileSync(join(dataDir, "config.toml"), "utf8"), /agent = "pi"/, "a custom data directory gets its own config");
  assert.match(readFileSync(first.launchAgent, "utf8"), new RegExp(`<key>AGENTSVIEW_DATA_DIR</key><string>${dataDir}</string>`));

  await assert.rejects(setupAgentsview({
    ooHome,
    userHome: join(root, "bare-home"),
    env,
    async install() {},
    async loadLaunchAgent() {},
  }), /installer finished, but no agentsview/);

  const answer = (backend: string, exitCode = 0) => async () => ({
    exitCode,
    stdout: JSON.stringify({ backend: { name: backend }, matches: [{}] }),
    stderr: exitCode ? "oo search: --backend agentsview: agentsview not running\n" : "",
  });
  assert.deepEqual(await verifyAgentsviewSearch(answer("agentsview")), { shown: 1 });
  await assert.rejects(verifyAgentsviewSearch(answer("session-grep")), /answered with session-grep/);
  await assert.rejects(verifyAgentsviewSearch(answer("agentsview", 2)), /agentsview not running/);

  process.stdout.write("ok — AgentsView setup installs, configures once, supervises, indexes, and verifies the backend\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
