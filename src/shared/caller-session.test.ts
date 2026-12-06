// Unit: caller and parent session resolution from flags and environment, plus canonical env
// scrubbing guards (no duplicated caller-session env arrays; test/run.mjs strips ambient agent env).
import assert from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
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
// env array literal; import CALLER_SESSION_ENV / AMBIENT_AGENT_ENV / scrubAmbientAgentEnv instead.
const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "vendor") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:[cm]?[jt]s)$/.test(entry.name)) out.push(full);
  }
  return out;
};
const duplicateLists: string[] = [];
for (const file of ["src", "packages", "eval", "test"].flatMap((dir) => walk(join(repoRoot, dir)))) {
  const rel = relative(repoRoot, file);
  if (rel === "packages/core/src/caller-env.mjs" || rel === "packages/core/src/caller-env.d.mts") continue;
  const src = readFileSync(file, "utf8");
  for (const match of src.matchAll(/\[[^\]]*\]/g)) {
    const literal = match[0];
    const hits = CALLER_SESSION_ENV.filter((key) => literal.includes(`"${key}"`) || literal.includes(`'${key}'`));
    if (hits.length >= 3) {
      duplicateLists.push(`${rel}: ${literal.replace(/\s+/g, " ").slice(0, 100)}`);
    }
  }
}
assert.deepEqual(
  duplicateLists,
  [],
  `duplicate caller-session env arrays found — import CALLER_SESSION_ENV, AMBIENT_AGENT_ENV, or scrubAmbientAgentEnv from "@owner-operator/core":\n${duplicateLists.join("\n")}`,
);

// Guard: test/run.mjs strips ambient agent env centrally before spawning any test tier.
const runnerSource = readFileSync(join(repoRoot, "test", "run.mjs"), "utf8");
assert.match(
  runnerSource,
  /const env = withoutAmbientAgentEnv\(process\.env\)/,
  "test/run.mjs must strip ambient agent env via withoutAmbientAgentEnv",
);
assert.match(
  runnerSource,
  /spawnSync\(process\.execPath, \["--import", "tsx", file\], \{ stdio: "inherit", cwd: root, env \}\)/,
  "test/run.mjs must pass that scrubbed env to every test process",
);

process.stdout.write("ok — caller session: explicit, then the current Operator session, then Codex, Claude Code, or Cursor\n");
