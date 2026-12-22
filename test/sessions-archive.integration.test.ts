// Exercise the same search subprocess the daemon runs, with a real SQLite archive
// and a loopback AgentsView API. No source file contains the answer.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const wrapper = fileURLToPath(new URL("../src/session-search/session-search.mjs", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "oo-search-archive-"));
const data = join(home, ".agentsview");
const codex = join(home, ".codex", "sessions");
const antigravity = join(home, ".gemini", "antigravity-cli");
const extra = join(home, "new-provider");
for (const dir of [data, codex, antigravity, extra]) mkdirSync(dir, { recursive: true });
const config = { agentsview: [{ agent: "future", root: extra }] };
writeFileSync(join(home, "session_sources.json"), JSON.stringify(config));
writeFileSync(join(home, "blacklist.json"), JSON.stringify({ paths: [join(home, "private")], repos: ["excluded"] }));
const db = new DatabaseSync(join(data, "sessions.db"));
db.exec(`
  CREATE TABLE pg_sync_state(key,value);
  INSERT INTO pg_sync_state VALUES('artifact_local_installation_id','local');
  CREATE TABLE sessions(id PRIMARY KEY,agent,file_path,cwd,machine,transcript_revision,next_ordinal,first_message,deleted_at,message_count);
`);
const hits: Array<{ session_id: string; agent: string; machine: string; transcript_revision: string; ordinal: number }> = [];
function add(agent: string, name: string, root: string, cwd: string | null = home, machine = "local") {
  const id = agent + ":" + name;
  const file = join(root, name);
  if (name === "escape") symlinkSync(join(home, "blacklist.json"), file);
  else writeFileSync(file, "opaque");
  db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,7,43,'',NULL,1)").run(id, agent, file, cwd, machine);
  hits.push({ session_id: id, agent, machine, transcript_revision: "7", ordinal: 42 });
}
add("codex", "test.jsonl.zst", codex);
add("antigravity-cli", "test.pb", antigravity);
add("future", "opaque.unknown", extra);
add("codex", "missing", codex, null);
add("codex", "private.zst", codex, join(home, "private", "sub"));
add("codex", "outside", home);
add("codex", "escape", codex);
add("antigravity-cli", "blocked", antigravity, join(home, "excluded"));
add("codex", "remote", codex, home, "remote");
db.close();
const reads: string[] = [];
let messageText = "archive-only evidence";
let messageRole = "user";
let contextRows: Array<{ ordinal: number; role: string; content: string }> = [];
const server = createServer((req, res) => {
  const url = new URL(req.url!, "http://localhost");
  if (url.pathname === "/api/v1/search/content") {
    const agents = url.searchParams.get("agent")!.split(",");
    const scoped = url.searchParams.get("session_id");
    res.end(JSON.stringify({ matches: hits.filter(h => agents.includes(h.agent) && (!scoped || scoped === h.session_id)) }));
    return;
  }
  const id = decodeURIComponent(url.pathname.split("/")[4]!);
  reads.push(id);
  assert.equal(url.searchParams.get("expected_revision"), "7");
  res.end(JSON.stringify({ transcript_revision: "7", messages: [
    ...contextRows.map(row => ({ session_id: id, timestamp: "2026-01-01T10:00:00Z", ...row })),
    { session_id: id, ordinal: 42, role: messageRole, content: messageText, timestamp: "2026-01-01T10:00:00Z" },
  ].sort((a, b) => a.ordinal - b.ordinal) }));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
writeFileSync(join(home, "agentsview"), `#!/bin/sh\necho 'agentsview running at ${url}'\n`, { mode: 0o755 });
const run = async (...args: string[]) => (await promisify(execFile)(process.execPath, [wrapper, ...args], {
  env: { HOME: home, OO_HOME: home, PATH: home },
})).stdout;
try {
  const expected = ["av:codex:test.jsonl.zst", "av:antigravity-cli:test.pb", "av:future:opaque.unknown"];
  const output = JSON.parse(await run("--query", "evidence", "--json"));
  assert.deepEqual(output.matches.map((m: { id: string }) => m.id), expected);
  assert.deepEqual(reads, expected.map(id => id.slice(3)), "reject blocked hits before fetching their messages");
  for (const { id, index } of output.matches) {
    assert.equal(index, 42);
    assert.match(await run("--session", id, "--at", String(index)), /\[42\]\* user: archive-only evidence/);
    assert.match(await run("--skim", id), /archive-only evidence/);
    assert.equal(JSON.parse(await run("--session", id, "--query", "evidence", "--json")).shown, 1);
  }
  const coverage = JSON.parse(await run("--coverage", "--json"));
  assert.equal(coverage.rows.reduce((n: number, row: { eligible: number }) => n + row.eligible, 0), 3);
  assert.equal(JSON.parse(await run("--target-type", "antigravity", "--query", "evidence", "--json")).shown, 1);
  for (const [text, counter, role] of [
    ["Base directory for this skill: /tmp/poteto-mode\nevidence", "skillBodyHitsDropped", "user"],
    ["<skill><name>poteto-mode</name>evidence</skill>", "skillBodyHitsDropped", "user"],
    ["Hook name: evidence\nHook event: SessionStart", "noiseHitsDropped", "user"],
    ['{"Query":"evidence"}', "toolHitsDropped", "assistant"],
  ]) {
    messageText = text!;
    messageRole = role!;
    const filtered = JSON.parse(await run("--query", "evidence", "--json"));
    assert.equal(filtered.shown, 0);
    assert.equal(filtered[counter!], 3);
    assert.equal(filtered.unmappedDropped, undefined, "raw skill body matches retain the correct drop category");
    const scoped = JSON.parse(await run("--session", expected[0]!, "--query", "evidence", "--json"));
    assert.equal(scoped.shown, 1, "explicit session queries retain noise hits");
    assert.equal(scoped[counter!], undefined);
    assert.match(scoped.matches[0].match.text, /evidence/, "scoped queries show matched text rather than placeholder");
  }
  messageText = "Base directory for this skill: /tmp/poteto-mode\nevidence";
  messageRole = "user";
  assert.equal(JSON.parse(await run("--query", "evidence", "--include-skill-bodies", "--json")).shown, 3);
  assert.match(await run("--session", expected[0]!, "--at", "42"), /Base directory for this skill: \/tmp\/poteto-mode/);
  messageText = '{"Query":"evidence"}';
  messageRole = "assistant";
  assert.equal(JSON.parse(await run("--query", "evidence", "--include-tools", "--json")).shown, 3);
  for (const text of [
    "[Bash]\n$ echo evidence",
    "[Thinking]\nuseful note\n[/Thinking]\n[Bash]\n$ echo evidence",
    "useful note\n[Bash: echo evidence]",
  ]) {
    messageText = text;
    messageRole = "assistant";
    const filtered = JSON.parse(await run("--query", "evidence", "--json"));
    assert.equal(filtered.shown, 0);
    assert.equal(filtered.toolHitsDropped, 3);
    assert.equal(filtered.unmappedDropped, undefined);
    const included = JSON.parse(await run("--query", "evidence", "--include-tools", "--json"));
    assert.equal(included.shown, 3);
    assert.equal(included.toolHitsDropped, undefined);
    for (const match of included.matches) assert.equal(match.match.text, text);
    const direct = await run("--session", expected[0]!, "--at", "42");
    assert.ok(direct.includes(`[42]* assistant: ${text}\n`), "direct reads retain the full raw message");
    if (text.includes("useful note")) {
      const readable = JSON.parse(await run("--query", "useful note", "--json"));
      assert.equal(readable.shown, 3);
      assert.equal(readable.toolHitsDropped, undefined);
      for (const match of readable.matches) {
        assert.equal(match.match.text, text.startsWith("[Thinking]")
          ? "[Thinking]\nuseful note\n[/Thinking]" : "useful note");
      }
      assert.doesNotMatch(JSON.stringify(readable), /Bash|echo evidence|rawText/);
    }
  }
  const searchAntigravity = async (term: string, ...args: string[]) =>
    JSON.parse(await run("--target-type", "antigravity", "--query", term, "--json", ...args));
  messageText = "[Bash: run_command]\n[Read: read_file]\nAn isolated worktree avoids conflicts.";
  assert.equal((await searchAntigravity("worktree")).matches[0].match.text, "An isolated worktree avoids conflicts.");
  assert.equal((await searchAntigravity("run_command")).toolHitsDropped, 1);
  assert.equal((await searchAntigravity("run_command", "--include-tools")).matches[0].match.text, messageText);
  for (const [role, text] of [
    ["assistant", "Created At: 2026-12-19T13:00:00Z\nCompleted At: 2026-12-19T13:00:01Z\nCommand output:\nevidence"],
    ["assistant", "Created At: 2026-12-19T13:00:00Z\nTool is running as a background task with task id: demo/task-1\nevidence"],
    ["system", "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T13:00:00Z sender=demo/task-1 content=evidence"],
  ] as const) {
    messageRole = role;
    messageText = text;
    assert.equal((await searchAntigravity("evidence")).toolHitsDropped, 1);
    assert.equal((await searchAntigravity("evidence", "--include-tools")).matches[0].match.text, text);
    assert.ok((await run("--session", expected[1]!, "--at", "42")).includes(text));
  }
  messageRole = "user";
  messageText = "Use the poteto-mode skill for evidence";
  contextRows = [
    { ordinal: 40, role: "user", content: "Base directory for this skill: /tmp/poteto-mode\nsecret body" },
    { ordinal: 41, role: "user", content: "Hook name: log\nHook event: SessionStart" },
    { ordinal: 43, role: "assistant", content: "agent_misalignment_response internal noise" },
    { ordinal: 44, role: "user", content: "<skill><name>next-skill</name>secret body</skill>" },
  ];
  const contextual = JSON.parse(await run("--query", "evidence", "--before", "2", "--after", "2", "--json"));
  assert.equal(contextual.shown, 3, "normal skill mentions survive for every archive provider");
  for (const match of contextual.matches) {
    assert.equal(match.match.text, messageText);
    assert.deepEqual(match.before.map((row: { text: string }) => row.text), ["[skill body omitted: poteto-mode]"]);
    assert.deepEqual(match.after.map((row: { text: string }) => row.text), ["[skill body omitted: next-skill]"]);
  }
  assert.doesNotMatch(JSON.stringify(contextual), /secret body|internal noise|Hook event|rawText/);
  contextRows = [];
  messageText = "archive-only evidence";
  const mark = reads.length;
  for (const hit of hits.slice(3)) {
    const id = "av:" + hit.session_id;
    await assert.rejects(run("--session", id, "--at", "42"), /outside authorized stores/);
    await assert.rejects(run("--session", id, "--query", "evidence"), /outside authorized stores/);
  }
  writeFileSync(join(home, "session_sources.json"), JSON.stringify({ disable: ["antigravity"] }));
  await assert.rejects(run("--skim", expected[1]!), /outside authorized stores/);
  await assert.rejects(run("--skim", expected[2]!), /outside authorized stores/);
  assert.equal(reads.length, mark);
  await assert.rejects(run("--query", "evidence", "--case-sensitive"), /does not support --case-sensitive/);
  writeFileSync(join(home, "agentsview"), "#!/bin/sh\nexit 1\n");
  await assert.rejects(run("--query", "evidence"), /archive search: agentsview/);
  console.log("ok — archive discovery, scoped queries and reads share the same source and privacy checks");
} finally {
  server.close();
  rmSync(home, { recursive: true, force: true });
}
