// Integration: oo's saved-sessions policy. (1) Threads persist ONLY under oo's own home, never
// pi's default ~/.pi/agent/sessions — locks the isolation invariant. (2) Every stamp is an
// oo-provenance entry labeling surface/origin/caller repo (+ the calling session id when
// given), and re-stamping a resumed thread accrues an audit trail.
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CALLER_SESSION_ENV } from "../shared/caller-session";

process.env.OO_HOME = join(process.cwd(), ".oo-home-fixture"); // set before importing the module
const { ooSessionsDir, ooProvenance, ownerOperatorTaskCwd, stampProvenance } = await import("./agent");

assert.equal(ooSessionsDir(), join(process.env.OO_HOME, "sessions"), "dir is <OO_HOME>/sessions");
assert.ok(!ooSessionsDir().includes(`${".pi"}/`), "never under pi's session dir");

const originalCwd = process.cwd();
process.chdir(join(originalCwd, "src"));
assert.equal(ownerOperatorTaskCwd(), process.cwd(), "embedded tools default to the caller's current directory");
process.chdir(originalCwd);

const root = mkdtempSync(join(tmpdir(), "oo-provenance-"));
const repo = "demo-repo";
const checkout = join(root, "topic");
const git = (...args: string[]) => execFileSync("git", args, {
  cwd: root,
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
});
let p;
try {
  git("init", "-q", repo);
  git("-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base", "--allow-empty");
  git("-C", repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");
  process.chdir(checkout);
  p = ooProvenance("chat", "caller-session-123");
  assert.equal(p.callerCwd, process.cwd());
} finally {
  process.chdir(originalCwd);
  rmSync(root, { recursive: true, force: true });
}
assert.equal(p.origin, "agent", "--from-session marks the caller as an agent");
assert.equal(p.fromSession, "caller-session-123", "--from-session lands in provenance");
assert.equal(p.callerRepo, repo, "caller repo derived from the invoking git checkout");
const inheritedCallerEnv = Object.fromEntries(CALLER_SESSION_ENV.map((name) => [name, process.env[name]]));
for (const name of CALLER_SESSION_ENV) delete process.env[name];
assert.equal(ooProvenance("interactive").origin, "owner", "interactive without caller identity is an owner surface");
process.env.CLAUDE_CODE_SESSION_ID = "auto-claude-session-456";
assert.equal(ooProvenance("chat").fromSession, "auto-claude-session-456", "Claude Code session id lands in provenance");
delete process.env.CLAUDE_CODE_SESSION_ID;
process.env.CODEX_THREAD_ID = "auto-codex-session-789";
const detected = ooProvenance("chat");
assert.equal(detected.origin, "agent", "Codex caller identity is detected without an extra flag");
assert.equal(detected.fromSession, "auto-codex-session-789", "Codex thread id lands in provenance");
assert.equal(
  ooProvenance("chat", "explicit-session").fromSession,
  "explicit-session",
  "--from-session takes precedence over ambient caller identity",
);
for (const [name, value] of Object.entries(inheritedCallerEnv)) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// Stamp in-memory (same append path as on disk): entry + human-readable session name.
const sm = SessionManager.inMemory(process.cwd());
stampProvenance(sm, p);
const stamps = sm.getEntries().filter((e: any) => e.type === "custom" && e.customType === "oo-provenance");
assert.equal(stamps.length, 1, "one provenance stamp per invocation");
assert.equal((stamps[0] as any).data.surface, "chat", "stamp carries the surface");
assert.equal(sm.getSessionName(), `chat ← caller-session-123 @ ${repo}`, "session named for pickers/greps");

stampProvenance(sm, ooProvenance("chat", "caller-session-456")); // a later resume by someone else
const trail = sm.getEntries().filter((e: any) => e.type === "custom" && e.customType === "oo-provenance");
assert.deepEqual(trail.map((e: any) => e.data.fromSession), ["caller-session-123", "caller-session-456"], "resumes accrue an audit trail");

process.stdout.write("ok — oo sessions: pinned to <OO_HOME>/sessions, provenance labels + audit trail stamp correctly\n");
