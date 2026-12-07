// Unit: caller and parent session resolution from flags and environment, plus canonical env
// scrubbing guards (no duplicated caller-session env lists; every test tier's process observes
// no ambient agent env).
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import ts from "typescript";
import {
  AMBIENT_AGENT_ENV,
  CALLER_SESSION_ENV,
  callerSessionId,
  parentSessionId,
  scrubAmbientAgentEnv,
  withoutAmbientAgentEnv,
} from "./caller-session";
import { repoRoot } from "./repo-root";

const KEYS = [...CALLER_SESSION_ENV, "OO_CURRENT_SESSION_ID"] as const;
const withEnv = <T>(env: Partial<Record<(typeof KEYS)[number], string>>, read: () => T): T => {
  const prior = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  try {
    return read();
  } finally {
    for (const key of KEYS) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
};

assert.equal(withEnv({}, () => parentSessionId()), undefined, "no identity, no parent");
assert.equal(withEnv({ OO_CURRENT_SESSION_ID: " operator " }, () => parentSessionId()), "operator",
  "the Operator's own bash names its session as the parent");
assert.equal(withEnv({ OO_CURRENT_SESSION_ID: "operator" }, () => callerSessionId()), undefined,
  "the caller id never reads the Operator's current session");
assert.equal(withEnv({ OO_CURRENT_SESSION_ID: "operator", OO_FROM_SESSION: "coder" }, () => parentSessionId("flag")), "flag",
  "an explicit --from-session wins");
assert.equal(withEnv({ OO_CURRENT_SESSION_ID: "operator", OO_FROM_SESSION: "coder" }, () => parentSessionId()), "operator",
  "the current Operator session outranks the coding session that called it");
assert.equal(withEnv({ OO_CURRENT_SESSION_ID: "  ", CODEX_THREAD_ID: "codex" }, () => parentSessionId()), "codex",
  "outside an Operator, the caller session is the parent");
assert.equal(withEnv({ CLAUDE_CODE_SESSION_ID: "claude" }, () => callerSessionId()), "claude",
  "a Claude Code session identifies itself without a flag");
assert.equal(withEnv({ CURSOR_CONVERSATION_ID: "cursor" }, () => callerSessionId()), "cursor",
  "a Cursor agent session identifies itself without a flag");
assert.equal(withEnv({ CODEX_THREAD_ID: "codex", CLAUDE_CODE_SESSION_ID: "claude" }, () => callerSessionId()), "codex",
  "Codex's own thread id outranks a Claude Code id inherited from an enclosing shell");

// Ambient agent env helpers strip every caller-session and OO agent identity key.
const polluted: Record<string, string | undefined> = { PATH: "/usr/bin" };
for (const key of AMBIENT_AGENT_ENV) polluted[key] = `leaked-${key}`;
const stripped = withoutAmbientAgentEnv(polluted);
assert.equal(stripped.PATH, "/usr/bin");
for (const key of AMBIENT_AGENT_ENV) {
  assert.equal(stripped[key], undefined, `withoutAmbientAgentEnv strips ${key}`);
  assert.equal(polluted[key], `leaked-${key}`, "withoutAmbientAgentEnv does not mutate its input");
}
scrubAmbientAgentEnv(polluted);
for (const key of AMBIENT_AGENT_ENV) {
  assert.equal(polluted[key], undefined, `scrubAmbientAgentEnv deletes ${key}`);
}

// Guard: no file outside packages/core/src/caller-env.mjs may hardcode a duplicate caller-session
// env list; import CALLER_SESSION_ENV / AMBIENT_AGENT_ENV / scrubAmbientAgentEnv instead. A list
// is an array literal whose direct string elements name three or more caller variables; strings
// nested in objects (table-driven test rows) are not a list.
const duplicateCallerLists = (fileName: string, text: string): string[] => {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isArrayLiteralExpression(node)) {
      const names = node.elements.flatMap((element) =>
        (ts.isStringLiteral(element) || ts.isNoSubstitutionTemplateLiteral(element)) &&
          (CALLER_SESSION_ENV as readonly string[]).includes(element.text) ? [element.text] : []);
      if (new Set(names).size >= 3) found.push(node.getText(source).replace(/\s+/g, " ").slice(0, 100));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};
assert.equal(duplicateCallerLists("list.ts", 'const keys = ["OO_FROM_SESSION", "CODEX_THREAD_ID", "CURSOR_CONVERSATION_ID"];').length, 1,
  "a copied list is a duplicate");
assert.equal(duplicateCallerLists("list.mjs", "for (const k of ['CODEX_THREAD_ID', `CLAUDE_CODE_SESSION_ID`, 'OO_FROM_SESSION']) delete env[k];").length, 1,
  "quote style does not hide a duplicate");
assert.deepEqual(duplicateCallerLists("table.test.ts", [
  "const rows = [",
  '  { env: "CODEX_THREAD_ID", fallback: "CLAUDE_CODE_SESSION_ID", explicit: "OO_FROM_SESSION" },',
  "];",
].join("\n")), [], "a table-driven row naming caller variables as property values is not a list");

const walk = (dir: string, out: string[] = []): string[] => {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "vendor") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:[cm]?[jt]s)$/.test(entry.name) && !entry.name.endsWith(".d.mts")) out.push(full);
  }
  return out;
};
// Maintained scripts that consume the list live outside the four source roots.
const scannedRoots = ["src", "packages", "eval", "test", "scripts", ".claude/skills"];
const scanned = scannedRoots.flatMap((dir) => walk(join(repoRoot, dir)));
assert.ok(
  scanned.some((file) => relative(repoRoot, file) === ".claude/skills/verify-owner-operator/scripts/verify-oo.mjs"),
  "the live verifier is scanned",
);
const duplicateLists: string[] = [];
for (const file of scanned) {
  const rel = relative(repoRoot, file);
  if (rel === "packages/core/src/caller-env.mjs") continue;
  for (const literal of duplicateCallerLists(file, readFileSync(file, "utf8"))) duplicateLists.push(`${rel}: ${literal}`);
}
assert.deepEqual(
  duplicateLists,
  [],
  `duplicate caller-session env arrays found — import CALLER_SESSION_ENV, AMBIENT_AGENT_ENV, or scrubAmbientAgentEnv from "@owner-operator/core":\n${duplicateLists.join("\n")}`,
);

// Behavior: test/run.mjs hands every tier's test process an environment with no ambient agent
// variable, whatever the launching shell carries. Probe files in a throwaway tree report what
// they received; a non-ambient variable proves the environment is passed through at all.
const probeRoot = mkdtempSync(join(tmpdir(), "oo-runner-env-"));
try {
  mkdirSync(join(probeRoot, "src"));
  symlinkSync(join(repoRoot, "node_modules"), join(probeRoot, "node_modules"));
  const probe = (tier: string) => [
    "const keys = JSON.parse(process.env.OO_RUNNER_PROBE_KEYS ?? \"null\") as string[] | null;",
    "if (!keys) { console.error(\"probe did not receive the parent environment\"); process.exit(3); }",
    `console.log(\`runner-probe ${tier} \${JSON.stringify(keys.filter((key) => process.env[key] !== undefined))}\`);`,
    "",
  ].join("\n");
  writeFileSync(join(probeRoot, "src", "probe.test.ts"), probe("unit"));
  writeFileSync(join(probeRoot, "src", "probe.integration.test.ts"), probe("integration"));
  writeFileSync(join(probeRoot, "src", "probe.e2e.test.ts"), probe("e2e"));
  const pollutedParent: Record<string, string | undefined> = { ...process.env, OO_RUNNER_PROBE_KEYS: JSON.stringify(AMBIENT_AGENT_ENV) };
  for (const key of AMBIENT_AGENT_ENV) pollutedParent[key] = `leaked-${key}`;
  for (const tier of ["unit", "integration", "e2e"]) {
    const result = spawnSync(process.execPath, [join(repoRoot, "test", "run.mjs"), tier, "--root", probeRoot], {
      env: pollutedParent,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${tier} runner exits cleanly: ${result.stderr}`);
    const line = result.stdout.split("\n").find((text) => text.startsWith(`runner-probe ${tier} `));
    assert.ok(line, `${tier} probe ran: ${result.stdout}`);
    assert.deepEqual(JSON.parse(line.slice(`runner-probe ${tier} `.length)), [], `${tier} test process sees no ambient agent env`);
  }
} finally {
  rmSync(probeRoot, { recursive: true, force: true });
}

process.stdout.write("ok — caller session: explicit, then the current Operator session, then Codex, Claude Code, or Cursor\n");
