import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { repoRoot } from "../shared/repo-root";

const root = mkdtempSync(join(tmpdir(), "oo-feedback-e2e-"));
const ooHome = join(root, "oo-home");
const log = join(ooHome, "feedback.jsonl");
const env = { PATH: process.env.PATH, HOME: root, OO_HOME: ooHome, OO_AGENT: "1" };
const exec = promisify(execFile);
const oo = (args: string[], caller: NodeJS.ProcessEnv = {}) =>
  exec(join(repoRoot, "oo"), ["feedback", "log", ...args], { env: { ...env, ...caller }, timeout: 60_000 });

try {
  const bugNote = 'The export printed "done" before it wrote the file.';
  const docsNote = "The setup example omitted --cwd.\nThe help page had the flag.";
  await Promise.all([
    oo(["bug", bugNote], { CODEX_THREAD_ID: "codex-caller" }),
    oo(["docs", docsNote], { OO_CURRENT_SESSION_ID: "operator-caller", OO_FROM_SESSION: "operator-parent" }),
  ]);
  const contents = readFileSync(log, "utf8");
  assert.ok(contents.endsWith("\n"));
  const records = contents.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 2);
  for (const { timestamp } of records) assert.equal(new Date(timestamp).toISOString(), timestamp);
  assert.deepEqual(records.filter(({ category }) => category === "bug").map(({ note, sessionId }) => ({ note, sessionId })), [
    { note: bugNote, sessionId: "codex-caller" },
  ]);
  assert.deepEqual(records.filter(({ category }) => category === "docs").map(({ note, sessionId }) => ({ note, sessionId })), [
    { note: docsNote, sessionId: "operator-caller" },
  ]);

  for (const args of [["progress", "Still working"], ["bug", " "], ["bug", "x".repeat(1001)], ["bug", "note", "extra"]]) {
    await assert.rejects(oo(args), { code: 2 });
  }
  assert.equal(readFileSync(log, "utf8"), contents);

  const { stdout } = await oo(["praise", "The migration printed the next command.", "--json"]);
  assert.deepEqual(JSON.parse(stdout), { path: log });
  const [unattributed] = readFileSync(log, "utf8").slice(contents.length).trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(unattributed.category, "praise");
  assert.equal(Object.hasOwn(unattributed, "sessionId"), false);
  assert.equal(existsSync(join(ooHome, "daemon.json")), false);
} finally {
  rmSync(root, { recursive: true, force: true });
}
