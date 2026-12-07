// E2E: onboarding's AgentsView setup with the real agentsview CLI, in a temporary HOME and data
// directory, then `oo search --backend agentsview` through the real search wrapper. Proves the
// daemon starts, indexes both a harness store and Owner Operator's own store (added by setup),
// and answers discovery without falling back. Skips without agentsview or ripgrep; the LaunchAgent
// is written but not loaded, so launchd is untouched.
import assert from "node:assert";
import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionSearchResult } from "@owner-operator/core";
import { agentsviewBinary } from "../session-search/agentsview.mjs";
import { setupAgentsview, verifyAgentsviewSearch } from "./agentsview-setup";

const installed = agentsviewBinary();
const rg = spawnSync("sh", ["-c", "command -v rg"], { encoding: "utf8" }).stdout.trim();
if (!installed || !rg) {
  process.stdout.write(`skip — ${installed ? "ripgrep (rg)" : "agentsview"} not installed\n`);
  process.exit(0);
}

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), "..", "session-search", "session-search.mjs");
const NEEDLE = "ZZSETUPNEEDLEZZ";
const root = mkdtempSync(join(tmpdir(), "oo-agentsview-e2e-"));
const home = join(root, "home");
const ooHome = join(root, "oo-home");
// AgentsView re-roots its transcript sources from harness overrides such as CLAUDE_CONFIG_DIR, so
// the subprocess env is built from scratch rather than inherited. Planting overrides that point
// away from the fixture proves none reach AgentsView: if one did, the Claude fixture would be
// missing from the results below.
const external = join(root, "external");
mkdirSync(external);
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_PROJECTS_DIR"]) process.env[name] = external;
const env: NodeJS.ProcessEnv = {
  TMPDIR: process.env.TMPDIR,
  LANG: process.env.LANG,
  HOME: home,
  OO_HOME: ooHome,
  AGENTSVIEW_DATA_DIR: join(root, "agentsview"),
  // Never auto-start a daemon in the owner's own data directory from this test.
  PATH: `${dirname(installed)}:${dirname(rg)}:/usr/bin:/bin`,
};
const line = (record: object) => `${JSON.stringify(record)}\n`;

const cwd = join(home, "dev", "repo");
const claudeId = "aaaa1111-2222-3333-4444-555555555555";
const claudeDir = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9-]/g, "-"));
mkdirSync(claudeDir, { recursive: true });
writeFileSync(join(claudeDir, `${claudeId}.jsonl`),
  line({ type: "user", cwd, sessionId: claudeId, uuid: "u1", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: `harness ${NEEDLE}` } }) +
  line({ type: "assistant", cwd, sessionId: claudeId, uuid: "u2", parentUuid: "u1", timestamp: "2026-12-01T10:00:05.000Z", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "noted for Owner Operator" }] } }));
const ooId = "dddd1111-2222-3333-4444-555555555555";
mkdirSync(join(ooHome, "sessions"), { recursive: true });
writeFileSync(join(ooHome, "sessions", `2026-12-02T10-00-00-000Z_${ooId}.jsonl`),
  line({ type: "session", version: 3, id: ooId, timestamp: "2026-12-02T10:00:00.000Z", cwd }) +
  line({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-02T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text: `owner ${NEEDLE}` }] } }) +
  line({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-02T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } }));

const search = (args: string[]) => new Promise<SessionSearchResult>((resolve) => {
  execFile(process.execPath, [WRAPPER, ...args], { env, encoding: "utf8" }, (error, stdout, stderr) =>
    resolve({ exitCode: error ? Number((error as { code?: number }).code ?? 1) : 0, stdout, stderr }));
});

try {
  const setup = await setupAgentsview({ ooHome, userHome: home, env, async loadLaunchAgent() {} });
  assert.equal(setup.sourceAdded, true);
  await verifyAgentsviewSearch(search);
  const found = await search(["--query", NEEDLE, "--json", "--backend", "agentsview"]);
  assert.equal(found.exitCode, 0, found.stderr);
  const output = JSON.parse(found.stdout) as { backend: { name: string }; matches: Array<{ id: string }> };
  assert.equal(output.backend.name, "agentsview");
  assert.deepEqual(output.matches.map(({ id }) => id).sort(), [claudeId, ooId],
    "the harness store and Owner Operator's own store are both indexed");
  process.stdout.write("ok — real AgentsView set up, indexed, and answered oo search without fallback\n");
} finally {
  spawnSync(installed, ["daemon", "stop"], { env, encoding: "utf8" });
  rmSync(root, { recursive: true, force: true });
}
