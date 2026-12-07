#!/usr/bin/env node
// Live verification of Owner Operator on this Mac. Usage and proof contract: ../SKILL.md.
import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { expectedParentSession, verifierCliEnv, verifierDaemonEnv } from "./verify-env.mjs";

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Each harness `oo runs delegate` accepts, the CLI whose presence means it is installed, and the
 * transcript format its child sessions are tracked under. */
const HARNESSES = {
  "claude-code": { bin: "claude", source: "claude" },
  codex: { bin: "codex", source: "codex" },
  cursor: { bin: "cursor-agent", source: "cursor" },
  opencode: { bin: "opencode", source: "opencode" },
  antigravity: { bin: "agy", source: "antigravity" },
};

/** A role the checkout target configures by writing only its prompt.md, and a role it never
 * configures. Run facts are filled per run (`rolePrompt` in src/agent-runs/roles.ts). */
const CUSTOM_ROLE = "verify-custom";
const CUSTOM_ROLE_PROMPT = "Verification role for session {{session_id}} at depth {{depth}} of {{max_depth}}.";
const UNCONFIGURED_ROLE = "verify-unconfigured";
const MAX_DEPTH = 5;

/** What each turn asks of its child. `plain` runs on every installed harness; the others run on
 * --role-harness. The widget turn sleeps so the monitor admits the child while its run is live. */
const reply = (nonce) => `This is an Owner Operator verification turn. Reply with exactly ${nonce} and nothing else. Do not use tools.`;
const TURN_KINDS = {
  plain: { role: null, task: reply },
  worker: { role: "worker", task: reply },
  implementor: { role: "implementor", task: reply },
  custom: { role: CUSTOM_ROLE, task: reply },
  widget: { role: null, task: (nonce) => `This is an Owner Operator verification turn. Run the shell command \`python3 -c "import time; time.sleep(45)"\` in the foreground and wait for it to exit, then reply with exactly ${nonce} and nothing else.` },
  busy: { role: null, task: (nonce) => `This is an Owner Operator verification turn. Run the shell command \`sleep 2\` 30 times, each as its own separate tool call, one after another, without stopping in between. Then reply with exactly ${nonce} and nothing else.` },
};
const FEATURES = ["doctor", "harness-turn", "session-tracking", "widget", "search", "roles", "run-origin", "run-finished", "daemon-e2e"];

/** Breakage the owner already knows about (Luke, 2026-11-23). A failing check that matches one,
 * including its `evidence` pattern when set, reports `known-gap` instead of `fail`; a passing one
 * reports the gap as possibly closed. */
const KNOWN_GAPS = [
  { id: "child-summary", check: "summary", text: "Finished delegated children get no status summary: enrichment skips done rows." },
  { id: "summary-1200", check: null, text: "Summaries see only the first 1,200 characters of a reply for sources other than Claude, Codex, and Pi.",
    unexercised: "Not observable live: only a summary shows the cut, and delegated children get none (child-summary)." },
  { id: "agentsview-opencode", check: "search", harness: "opencode", evidence: /backend=agentsview /, text: "agentsview v0.48.0 cannot find OpenCode 2.4 replies." },
  { id: "daemon-e2e", check: "daemon-e2e", evidence: /daemon did not become ready/, text: "Daemon e2e tests fail on main with \"daemon did not become ready\"." },
];

const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "lost"]);
const STALE_WORKING_MS = 30 * 60_000;

const USAGE = `usage: verify-oo.mjs [--target installed|checkout] [--repo DIR] [options]

  --target installed     drive the global oo and the owner's daemon (default)
  --target checkout      start an isolated daemon from --repo (default: cwd) under a temp OO_HOME
  --harness a,b          per-harness turns only for these (default: every harness CLI on PATH)
  --role-harness h       harness for the worker, implementor, and widget turns (default claude-code)
  --from-session id      parent for every run (default: the product's caller detection)
  --timeout s            per-run timeout in seconds (default 300)
  --out dir              evidence directory (default ~/.owner-operator/verification/verify-oo-<stamp>)
  --e2e                  also run npm run test:e2e in the checkout
`;
const { values: opts } = parseArgs({
  options: {
    help: { type: "boolean", default: false },
    target: { type: "string", default: "installed" },
    repo: { type: "string" },
    harness: { type: "string" },
    "role-harness": { type: "string", default: "claude-code" },
    "from-session": { type: "string" },
    timeout: { type: "string", default: "300" },
    out: { type: "string" },
    e2e: { type: "boolean", default: false },
  },
});
if (opts.help) { process.stdout.write(USAGE); process.exit(0); }
if (!["installed", "checkout"].includes(opts.target)) throw new Error("--target is installed or checkout");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = resolve(opts.out ?? join(homedir(), ".owner-operator", "verification", `verify-oo-${stamp}`));
mkdirSync(out, { recursive: true });
const runTimeout = Number(opts.timeout);
const checks = [];
const record = (feature, check, harness, ok, evidence) => checks.push({ feature, check, harness, ok, evidence });
const save = (name, text) => writeFileSync(join(out, name), typeof text === "string" ? text : JSON.stringify(text, null, 2));
const log = (line) => process.stderr.write(`[verify-oo] ${line}\n`);

// CLI calls keep the caller's session so delegated runs nest under it; the checkout daemon does not.
const env = verifierCliEnv(process.env);
const expectedParent = expectedParentSession(env, opts["from-session"]);

/** Runs one `oo` command. A daemon that stops answering is retried for up to 2 minutes and logged
 * to daemon-stalls.log: a stall is evidence, and the check it delays still reports. */
let interrupted = false;
const inFlight = new Set();
async function oo(args, { allowFail = false, timeoutMs = 120_000 } = {}) {
  const stallDeadline = Date.now() + 120_000;
  for (;;) {
    if (interrupted) throw new Error("verification interrupted");
    try {
      const pending = execFileAsync(target.ooBin, args, { env, timeout: timeoutMs, maxBuffer: 64 << 20 });
      inFlight.add(pending.child);
      const { stdout, stderr } = await pending.finally(() => inFlight.delete(pending.child));
      return { code: 0, stdout, stderr };
    } catch (error) {
      const stderr = String(error.stderr ?? error.message);
      if (/cannot reach|did not become ready|ECONNREFUSED/i.test(stderr) && Date.now() < stallDeadline) {
        appendFileSync(join(out, "daemon-stalls.log"), `${new Date().toISOString()} oo ${args.slice(0, 3).join(" ")}: ${stderr.trim().slice(0, 300)}\n`);
        await sleep(5000);
        continue;
      }
      if (!allowFail) throw new Error(`oo ${args.join(" ")} failed: ${stderr}`);
      return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr };
    }
  }
}
const ooJson = async (args) => JSON.parse((await oo([...args, "--json"])).stdout);
const sql = async (query) => (await ooJson(["db", "query", query])).rows;
const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

async function waitFor(read, ms, intervalMs = 3000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined || Date.now() > deadline) return value;
    await sleep(intervalMs);
  }
}

async function health(ooHome) {
  const discovery = JSON.parse(readFileSync(join(ooHome, "daemon.json"), "utf8"));
  const response = await fetch(`http://127.0.0.1:${discovery.port}/health`, { headers: { authorization: `Bearer ${discovery.authToken}` } });
  const { authToken: _redacted, ...body } = await response.json();
  return { pid: discovery.pid, ...body };
}

const execFileSyncText = (file, args) => execFileSync(file, args, { encoding: "utf8" }).trim();
const builtWidget = (root) => [join(root, "apps/widget/.build/release/oo-widget")].find(existsSync);
const installedRuntimeRoot = () => dirname(realpathSync(execFileSyncText("/usr/bin/which", ["oo"])));

async function freePort() {
  return await new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

/** The isolated daemon gets a fresh state database and copies of the owner's onboarding, transcript
 * sources, model credentials, baselines, and role files, with the real HOME so harness logins and
 * transcript stores are the owner's. launchd manages only the default OO_HOME, so this daemon can
 * never restart the owner's (`launchdCanManageCurrentHome` in src/daemon/ensure.ts). */
async function startCheckoutDaemon(repo, checkout) {
  const realHome = join(homedir(), ".owner-operator");
  const root = mkdtempSync(join(tmpdir(), "oo-verify-"));
  const ooHome = join(root, "oo-home");
  Object.assign(checkout, { root, ooHome });
  mkdirSync(join(ooHome, "workspace"), { recursive: true });
  for (const name of ["onboarded.json", "session_sources.json", "session_hosts.json", "blacklist.json", "session-grep-sources.json"]) {
    if (existsSync(join(realHome, name))) copyFileSync(join(realHome, name), join(ooHome, name));
  }
  const settings = JSON.parse(readFileSync(join(realHome, "settings.json"), "utf8"));
  writeFileSync(join(ooHome, "settings.json"), JSON.stringify({ ...settings, activeWindow: "1h" }, null, 2));
  cpSync(join(realHome, "pi"), join(ooHome, "pi"), { recursive: true, filter: (path) => !path.startsWith(join(realHome, "pi", "sessions")) });
  if (existsSync(join(realHome, "delegated-baselines"))) cpSync(join(realHome, "delegated-baselines"), join(ooHome, "delegated-baselines"), { recursive: true });
  if (existsSync(join(realHome, "workspace", "roles"))) {
    cpSync(join(realHome, "workspace", "roles"), join(ooHome, "workspace", "roles"), { recursive: true, dereference: true });
  }
  mkdirSync(join(ooHome, "workspace", "roles", CUSTOM_ROLE), { recursive: true });
  writeFileSync(join(ooHome, "workspace", "roles", CUSTOM_ROLE, "prompt.md"), CUSTOM_ROLE_PROMPT);
  env.OO_HOME = ooHome;
  env.OO_PORT = String(await freePort());
  const logFd = openSync(join(out, "daemon.log"), "a");
  const daemon = spawn(join(repo, "oo"), ["daemon"], { env: verifierDaemonEnv(env), cwd: repo, stdio: ["ignore", logFd, logFd] });
  closeSync(logFd);
  checkout.daemon = daemon;
  let spawnError;
  daemon.once("error", (error) => { spawnError = error; });
  const ready = await waitFor(async () => {
    if (daemon.exitCode !== null || spawnError) return false;
    try { return (await health(ooHome)).pid === daemon.pid ? true : undefined; } catch { return undefined; }
  }, 300_000, 1000);
  if (!ready) throw new Error(spawnError ? `could not start ${join(repo, "oo")}: ${spawnError.message}` : `checkout daemon did not become ready; see ${join(out, "daemon.log")}`);
}

/** True when `pid` holds this home's state database open, so a recycled PID is never signalled. */
const holdsHome = (pid, ooHome) => execFileAsync("lsof", ["-a", "-p", String(pid), "-Fn"])
  .then(({ stdout }) => stdout.includes(join(ooHome, "state.db")), () => false);

const exited = (pid) => { try { process.kill(pid, 0); return undefined; } catch { return true; } };

/** Stops the spawned daemon and any replacement a later `oo` command started in the same home. */
async function stopCheckoutDaemon({ root, ooHome, daemon }) {
  if (!root) return;
  const leases = () => existsSync(join(ooHome, "agent-runs", "process-leases"))
    ? readdirSync(join(ooHome, "agent-runs", "process-leases")).filter((name) => name.endsWith(".json")) : [];
  const discovered = existsSync(join(ooHome, "daemon.json")) ? JSON.parse(readFileSync(join(ooHome, "daemon.json"), "utf8")).pid : undefined;
  const pids = new Set([daemon?.exitCode === null ? daemon.pid : undefined, discovered].filter(Boolean));
  const stopped = [];
  for (const pid of pids) {
    if (pid !== daemon?.pid && !(await holdsHome(pid, ooHome))) continue;
    try { process.kill(pid, "SIGTERM"); } catch { continue; }
    if (!(await waitFor(() => exited(pid), 20_000, 250))) process.kill(pid, "SIGKILL");
    stopped.push(pid);
  }
  const leftovers = (await execFileAsync("lsof", ["-t", "+D", ooHome]).catch((error) => ({ stdout: error.stdout ?? "" }))).stdout.split("\n").filter(Boolean);
  save("cleanup.json", { daemonPid: daemon?.pid, stopped, leasesLeft: leases(), processesLeft: leftovers });
  rmSync(root, { recursive: true, force: true });
}

async function launch(harness, task, role) {
  const args = ["runs", "delegate", "--harness", harness, "--no-wait", "--timeout", String(runTimeout), "--cwd", tmpdir()];
  if (role) args.push("--role", role);
  if (opts["from-session"]) args.push("--from-session", opts["from-session"]);
  args.push("--json", task);
  // A fresh isolated daemon rejects a parent session until its first scan has observed it. A
  // client timeout may still have created the run, so look for it before launching again.
  return await waitFor(async () => {
    const result = await oo(args, { allowFail: true });
    if (result.code === 0) return { run: JSON.parse(result.stdout) };
    if (/aborted due to timeout/i.test(result.stderr)) {
      const created = (await ooJson(["runs", "list"])).find((run) => run.task === task);
      if (created) return { run: created };
      appendFileSync(join(out, "daemon-stalls.log"), `${new Date().toISOString()} delegate ${harness} timed out with no run created; retrying\n`);
      return undefined;
    }
    if (/matches no session/i.test(result.stderr) && opts.target === "checkout") return undefined;
    return { error: result.stderr.trim() };
  }, 180_000, 5000) ?? { error: "delegate kept timing out or the parent session was never observed (daemon-stalls.log)" };
}

/** Polls every launched run to a terminal status, recording what /session-state showed for each
 * child while it ran: the widget's only source of rows. */
async function followRuns(launched) {
  const timeline = [];
  const deadline = Date.now() + (runTimeout + 120) * 1000;
  for (;;) {
    const live = launched.filter((item) => item.run && !TERMINAL.has(item.run.status));
    if (live.length === 0) break;
    if (Date.now() > deadline) {
      for (const item of live) await oo(["runs", "cancel", item.run.id], { allowFail: true });
      break;
    }
    // Rows first: terminal statuses are monotonic, so a run still live afterwards was live when the rows were read.
    const rows = await ooJson(["session-state", "list"]);
    for (const item of live) item.run = await ooJson(["runs", "get", item.run.id]);
    const ids = new Set(launched.flatMap((item) => [item.run?.id, item.run?.childSessionId]).filter(Boolean));
    const parents = new Set(launched.map((item) => item.run?.parentThreadId).filter(Boolean));
    timeline.push({
      at: new Date().toISOString(),
      runs: launched.filter((item) => item.run).map(({ run }) => ({ id: run.id, status: run.status, childSessionId: run.childSessionId })),
      childRows: rows.filter((row) => ids.has(row.id)).map(({ id, source, topic, section, depth, parentThreadId, state, awaitingTranscript, statusSummary }) => ({ id, source, topic, section, depth, parentThreadId, state, awaitingTranscript, statusSummary })),
      visibleParents: rows.filter((row) => parents.has(row.id)).map((row) => row.id),
    });
    const widgetTurn = launched.find((item) => item.kind === "widget" && item.run && !TERMINAL.has(item.run.status));
    if (widgetTurn && !widgetTurn.renderedWhileRunning && rows.some((row) => row.id === widgetTurn.run.childSessionId)) {
      widgetTurn.renderedWhileRunning = (await renderWidget()).stdout;
      save("widget-while-running.txt", widgetTurn.renderedWhileRunning);
    }
    const busyTurn = launched.find((item) => item.kind === "busy" && item.run?.childSessionId && !TERMINAL.has(item.run.status));
    if (busyTurn) {
      const [thread] = await sql(`select last_message_at, enriched_through_message_at from threads where id = ${quote(busyTurn.run.childSessionId)}`);
      const row = rows.find((item) => item.id === busyTurn.run.childSessionId);
      if (thread && row?.state === "working") (busyTurn.watermarks ??= []).push({ at: timeline.at(-1).at, lastMessageAt: thread.last_message_at, enrichedThrough: thread.enriched_through_message_at, statusSummary: row.statusSummary });
    }
    await sleep(3000);
  }
  save("timeline.json", timeline);
  return timeline;
}

async function renderWidget() {
  if (!target.widgetBin) return { ok: null, stdout: "no built oo-widget binary for this target (apps/widget/.build/release/oo-widget)" };
  return await execFileAsync(target.widgetBin, ["--once"], { env })
    .then(({ stdout }) => ({ ok: true, stdout }), (error) => ({ ok: false, stdout: `${error.stdout}${error.stderr}` }));
}

async function threadEvidence(childId) {
  const [thread] = await sql(`select id, source, app, repo, project, transcript_path, last_message_at from threads where id = ${quote(childId)}`);
  const [detail] = await sql(`select version, written_by, state, created_at from thread_details where thread_id = ${quote(childId)} order by version desc limit 1`);
  const [summary] = await sql(`select version, status_summary from thread_details where thread_id = ${quote(childId)} and written_by = 'model' and status_summary is not null order by version desc limit 1`);
  return { thread, detail, summary };
}

async function verifyTurn({ harness, kind, nonce, run, error, renderedWhileRunning, watermarks = [] }, timeline) {
  const label = kind === "plain" ? harness : `${harness}+${kind}`;
  const { role } = TURN_KINDS[kind];
  if (error) return record("harness-turn", "launch", label, false, `delegate refused: ${error}`);
  save(`run-${label}.json`, run);
  const replied = run.status === "completed" && (run.resultTail ?? "").includes(nonce);
  record("harness-turn", "reply", label, replied,
    `run ${run.id} status=${run.status} model=${run.model} resultTail=${JSON.stringify((run.resultTail ?? "").slice(-120))}${run.error ? ` error=${JSON.stringify(run.error).slice(0, 300)}` : ""}`);

  // The launch record knows the child, so its row must show on every poll the run is live, before
  // and after the scanner indexes its transcript (#277). A transcript found late must not hide it.
  const parent = run.parentThreadId;
  // A run launched from an agent session must record that session as its parent; a lost parent
  // would otherwise make the nesting check below pass vacuously.
  record("widget", "parent", label, (parent ?? undefined) === expectedParent,
    `parent=${parent ?? "none"}, expected ${expectedParent ?? "none"} from --from-session or the caller's environment`);
  // A child nests only under a parent shown in the same poll; otherwise it is a root.
  const liveTicks = timeline.flatMap((tick) => {
    const at = tick.runs.find((item) => item.id === run.id);
    if (!at || TERMINAL.has(at.status)) return [];
    const row = tick.childRows.find((item) => item.id === at.id || item.id === at.childSessionId);
    return [row ? { ...row, parentVisible: Boolean(parent) && tick.visibleParents.includes(parent) } : null];
  });
  const seen = liveTicks.filter(Boolean);
  const finalRows = await ooJson(["session-state", "list"]);
  const finalRow = finalRows.find((row) => row.id === run.id || row.id === run.childSessionId);
  const parentVisible = seen.some((row) => row.parentVisible);
  const nestedWhileRunning = seen.length > 0 && seen.length === liveTicks.length
    && seen.some((row) => row.section === "working")
    && seen.every((row) => row.parentVisible ? row.parentThreadId === parent && row.depth >= 1 : row.depth === 0);
  // Enrichment retitles rows while they run, so the render may carry any title the polls saw.
  const widgetShowedIt = kind !== "widget" || (seen.length > 0 && (!target.widgetBin || seen.some((row) => row.topic && (renderedWhileRunning ?? "").includes(row.topic))));
  const fromLedger = seen.filter((row) => row.awaitingTranscript).length;
  // A reply-only turn can finish before the first poll, so only the widget turn's long wait is sure to be observed.
  const observed = liveTicks.length > 0 || kind === "widget";
  record("widget", "child-row", label, observed ? !finalRow && nestedWhileRunning && widgetShowedIt : null,
    `${observed ? "" : "skip: the run finished before the first poll; "}shown on ${seen.length} of ${liveTicks.length} live poll(s), ${fromLedger} from the launch record before its transcript was indexed`
    + `${seen.length ? `, last as ${JSON.stringify(seen.at(-1))}` : ""}; `
    + (kind === "widget" ? `oo-widget --once while running ${renderedWhileRunning === undefined ? "never rendered" : `${widgetShowedIt ? "shows" : "does not show"} its title`} (widget-while-running.txt); ` : "")
    + `after finish ${finalRow ? `still listed as ${finalRow.section}` : "left the widget (projected done)"}; parent=${parent ?? "none"}${parentVisible ? " (visible while running)" : ""}`);

  if (!run.childSessionId) {
    if (run.status === "completed") record("session-tracking", "observed", label, false, "completed run reported no child session id");
    return;
  }
  const childId = run.childSessionId;

  const settled = await waitFor(async () => {
    const evidence = await threadEvidence(childId);
    return evidence.thread && evidence.detail && evidence.detail.state !== "working" ? evidence : undefined;
  }, 120_000) ?? await threadEvidence(childId);
  record("session-tracking", "observed", label, Boolean(settled.thread) && settled.thread.source === HARNESSES[harness].source,
    settled.thread ? `thread ${childId} source=${settled.thread.source} app=${settled.thread.app} transcript=${settled.thread.transcript_path}` : `no threads row for child ${childId} after 120s`);
  if (!settled.thread) return;
  const { repo, project } = settled.thread;
  const realPath = (path) => { try { return realpathSync(path); } catch { return path; } };
  record("session-tracking", "project", label, Boolean(project) && realPath(project) === realPath(run.cwd) && Boolean(repo) && repo !== "(unknown)",
    `thread project=${project} repo=${repo}; run cwd=${run.cwd}`);
  record("session-tracking", "finished", label, Boolean(settled.detail) && settled.detail.state !== "working",
    `latest thread_details v${settled.detail?.version} by ${settled.detail?.written_by}: state=${settled.detail?.state} (working after the run ended means the transcript reader missed the reply)`);

  const transcriptReply = await waitFor(async () => {
    const result = await oo(["search", "--session", childId, "--query", nonce, "--role", "assistant", "--json"], { allowFail: true });
    if (result.code !== 0) return undefined;
    const hit = JSON.parse(result.stdout).matches?.find((match) => match.match?.role === "assistant");
    return hit ? hit.match.text : undefined;
  }, 60_000);
  record("session-tracking", "reply", label, Boolean(transcriptReply),
    transcriptReply ? `oo search --session ${childId} finds assistant text ${JSON.stringify(transcriptReply.slice(0, 120))}` : `no assistant message containing ${nonce} in the child transcript`);

  const summary = (await waitFor(async () => (await threadEvidence(childId)).summary, 60_000))?.status_summary;
  record("session-tracking", "summary", label, Boolean(summary),
    summary ? `status summary: ${JSON.stringify(summary.slice(0, 200))}` : "no model status summary 60s after the turn settled");

  if (kind === "busy") {
    // A session that keeps writing must keep getting assessed while it works (#286). The watermark is
    // the message an accepted assessment read through; the wording may repeat, since enrichment keeps
    // the previous line when the task's state has not changed.
    save(`busy-watermarks-${label}.json`, watermarks);
    const distinct = (key) => new Set(watermarks.map((sample) => sample[key]).filter(Boolean)).size;
    const messages = distinct("lastMessageAt");
    const assessed = distinct("enrichedThrough");
    const lines = [...new Set(watermarks.map((sample) => sample.statusSummary).filter(Boolean))];
    record("session-tracking", "busy-summary", label, messages >= 2 ? assessed >= 2 : null,
      `${messages >= 2 ? "" : "not exercised: the child did not keep writing while working; "}across ${watermarks.length} working poll(s): ${messages} distinct last messages, ${assessed} accepted assessment watermarks; status lines ${JSON.stringify(lines.map((line) => line.slice(0, 80)))} (busy-watermarks-${label}.json)`);
  }

  if (kind === "plain") {
    const discovery = await waitFor(async () => {
      const result = await oo(["search", "--query", nonce, "--json", "--limit", "20"], { allowFail: true });
      if (result.code !== 0) return undefined;
      const body = JSON.parse(result.stdout);
      return body.matches?.some((match) => match.id === childId && match.match?.role === "assistant") ? body : undefined;
    }, 90_000, 5000);
    const lastTry = discovery ?? JSON.parse((await oo(["search", "--query", nonce, "--json", "--limit", "20"], { allowFail: true })).stdout || "{}");
    record("search", "search", label, Boolean(discovery),
      `oo search --query ${nonce}: backend=${lastTry.backend?.name ?? "?"} matches=${(lastTry.matches ?? []).map((match) => `${match.id}:${match.match?.role}`).join(",") || "none"}`);
    return;
  }

  if (!role) return;
  const roleFile = join(env.OO_HOME ?? join(homedir(), ".owner-operator"), "workspace", "roles", role, "prompt.md");
  const instructions = existsSync(roleFile) ? readFileSync(roleFile, "utf8").trim() : "";
  record("roles", "role-file", label, instructions.length > 0, instructions ? `${roleFile}: ${instructions.length} chars` : `${roleFile} is missing or empty`);
  const prompt = await waitFor(async () => {
    const result = await oo(["search", "--session", childId, "--query", nonce, "--role", "user", "--json", "--max-chars", String(Math.max(20_000, instructions.length * 2 + 5_000))], { allowFail: true });
    return result.code === 0 ? JSON.parse(result.stdout).matches?.find((match) => match.match?.role === "user")?.match.text : undefined;
  }, 60_000);
  const facts = { session_id: childId, depth: String(run.depth), max_depth: String(MAX_DEPTH) };
  const rendered = instructions.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (match, name) => facts[name] ?? match);
  const collapse = (text) => text.replace(/\s+/g, " ").trim();
  const delivered = Boolean(prompt && rendered) && collapse(prompt) === collapse(`${TURN_KINDS[kind].task(nonce)}\n\n${rendered}`);
  save(`prompt-${label}.txt`, prompt ?? "(no user message found)");
  record("roles", "delivered", label, delivered,
    prompt ? `child's first user message is exactly the task then the prompt with facts filled=${delivered}; facts=${JSON.stringify(facts)}` : "no user message with the nonce in the child transcript");
}

/** `delegate --help` lists exactly the roles with a non-blank prompt.md, and a role with none is
 * refused before any run row is written. */
async function verifyUnconfiguredRole(harness) {
  const rolesDir = join(env.OO_HOME ?? join(homedir(), ".owner-operator"), "workspace", "roles");
  const configured = (existsSync(rolesDir) ? readdirSync(rolesDir) : [])
    .filter((name) => /^[a-z0-9][a-z0-9_-]*$/.test(name) && existsSync(join(rolesDir, name, "prompt.md"))
      && readFileSync(join(rolesDir, name, "prompt.md"), "utf8").trim())
    .sort();
  const help = (await oo(["runs", "delegate", "--help"], { allowFail: true })).stdout;
  const listed = /--role <value>\s+(.*?); omitted/.exec(help)?.[1] ?? "";
  record("roles", "help-lists-configured", harness, listed === configured.join(", "),
    `help lists "${listed}"; configured: "${configured.join(", ")}"`);

  const task = `${reply("OOV_UNCONFIGURED")} ${stamp}`;
  const result = await oo(["runs", "delegate", "--harness", harness, "--no-wait", "--timeout", "60", "--cwd", tmpdir(),
    "--role", UNCONFIGURED_ROLE, "--json", task], { allowFail: true });
  const rows = (await ooJson(["runs", "list"])).filter((run) => run.task === task);
  record("roles", "unconfigured-refused", harness,
    result.code === 2 && /--role must be a configured role/.test(result.stderr) && rows.length === 0,
    `exit=${result.code} rows=${rows.length} stderr=${JSON.stringify(result.stderr.trim().split("\n")[0].slice(0, 400))}`);
}

async function verifyWidget() {
  const rows = await ooJson(["session-state", "list"]);
  save("session-state.json", rows);
  const runs = await ooJson(["runs", "list"]);
  const liveParents = new Set(runs.filter((run) => !TERMINAL.has(run.status)).map((run) => run.parentThreadId));
  const stale = rows.filter((row) => row.section === "working" && row.depth === 0 && !liveParents.has(row.id)
    && row.lastMessageAt && Date.now() - Date.parse(row.lastMessageAt) > STALE_WORKING_MS);
  const bySource = Object.groupBy(rows, (row) => row.source);
  for (const [source, sourceRows] of Object.entries(bySource)) {
    const stuck = stale.filter((row) => row.source === source);
    const sections = Object.entries(Object.groupBy(sourceRows, (row) => row.section)).map(([name, list]) => `${name}=${list.length}`).join(" ");
    record("widget", "stale-working", source, stuck.length === 0,
      `${sections}${stuck.length ? `; working with no message for 30+ min: ${stuck.map((row) => `${row.id} "${row.topic}" last ${row.lastMessageAt}`).join("; ")}` : ""}`);
  }
  const rendered = await renderWidget();
  save("widget.txt", rendered.stdout);
  if (rendered.ok === null) return record("widget", "render", null, null, rendered.stdout);
  record("widget", "render", null, rendered.ok && rendered.stdout.includes("Needs you"),
    `${target.widgetBin} --once ${rendered.ok ? "exit 0" : "failed"}; ${rendered.stdout.split("\n").length} lines saved to widget.txt`);
}

/** Delegates with --origin under the default allowed set and then under an owner-set one. The
 * executor starts an accepted run at once, so each may spend one short reply turn before the cancel.
 * Checkout only: it rewrites the temp home's settings.json, which on the installed target is the owner's. */
async function verifyRunOrigins(ooHome) {
  const settingsPath = join(ooHome, "settings.json");
  const { allowedRunOrigins: _owner, ...settings } = JSON.parse(readFileSync(settingsPath, "utf8"));
  const delegate = (origin, label) => oo(["runs", "delegate", "--harness", opts["role-harness"], "--no-wait", "--timeout", "60", "--cwd", tmpdir(),
    "--origin", origin, "--json", reply(`OOV_origin_${label}`)], { allowFail: true });
  const accepted = async (origin, label) => {
    const result = await delegate(origin, label);
    if (result.code !== 0) return record("run-origin", label, origin, false, `delegate refused: ${result.stderr.trim().slice(0, 300)}`);
    const run = JSON.parse(result.stdout);
    try {
      const [row] = await sql(`SELECT origin FROM agent_runs WHERE id = ${quote(run.id)}`);
      const shown = (await ooJson(["session-state", "list"])).some((entry) => entry.origin === origin);
      record("run-origin", label, origin, row?.origin === origin && shown, `run ${run.id}: agent_runs.origin=${row?.origin ?? "missing"}; session-state row with origin: ${shown}`);
    } finally {
      await oo(["runs", "cancel", run.id], { allowFail: true });
    }
  };
  const refused = async (origin, allowed, label) => {
    const before = (await sql(`SELECT count(*) AS n FROM agent_runs WHERE origin = ${quote(origin)}`))[0].n;
    const result = await delegate(origin, label);
    const after = (await sql(`SELECT count(*) AS n FROM agent_runs WHERE origin = ${quote(origin)}`))[0].n;
    const message = /"error":"([^"]*)"/.exec(result.stderr)?.[1] ?? result.stderr.trim();
    record("run-origin", label, origin, result.code !== 0 && message.includes(`Allowed origins: ${allowed}.`) && after === before,
      `exit ${result.code}; runs with this origin ${before} -> ${after}; ${message.slice(0, 300)}`);
  };
  try {
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    await accepted("grok-bot", "default-accepted");
    await refused("oo-verify-unknown", "grok-bot, oo-widget-chat", "default-refused");
    writeFileSync(settingsPath, JSON.stringify({ ...settings, allowedRunOrigins: ["oo-verify-caller"] }, null, 2));
    await accepted("oo-verify-caller", "configured-accepted");
    await refused("grok-bot", "oo-verify-caller", "configured-refused");
  } finally {
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  }
}

async function verifyRunFinished(ooHome, harness) {
  const origin = "grok-bot";
  const create = async (label) => {
    const path = join(ooHome, `wake-${label}.json`);
    writeFileSync(path, JSON.stringify({
      name: `verify wake ${label}`, enabled: true, cwd: tmpdir(), timeoutSeconds: 10,
      trigger: { kind: "run-finished" },
      payload: { kind: "command", argv: ["/bin/cat"] },
    }));
    await ooJson(["schedules", "create", "--from", path]);
  };
  const delegate = (label, runOrigin, scheduleId) => ooJson([
    "runs", "delegate", "--harness", harness, "--no-wait", "--timeout", "60", "--cwd", tmpdir(),
    ...(runOrigin ? ["--origin", runOrigin] : []),
    ...(scheduleId ? ["--wake-schedule", scheduleId] : []),
    reply(`OOV_wake_${stamp}_${label}`),
  ]);

  await create("a");
  await create("b");
  const schedules = (await ooJson(["schedules", "list"])).filter(({ enabled, trigger }) =>
    enabled && trigger.kind === "run-finished");
  const a = schedules.find(({ name }) => name === "verify wake a")?.id;
  const b = schedules.find(({ name }) => name === "verify wake b")?.id;
  if (!a || !b) throw new Error("could not find the wake schedules in oo schedules list --json");

  const untargeted = await delegate("untargeted", origin);
  const terminal = await waitFor(async () => {
    const run = await ooJson(["runs", "get", untargeted.id]);
    return TERMINAL.has(run.status) ? run : undefined;
  }, 90_000, 1000);
  if (!terminal) {
    record("run-finished", "caller-isolation", harness, false, "untargeted run did not reach terminal status");
    return;
  }

  const runA = await delegate("a", origin, a);
  const runB = await delegate("b", origin, b);
  const runWithoutOrigin = await delegate("no-origin", null, b);
  const expected = { [a]: [runA.id], [b]: [runB.id, runWithoutOrigin.id].sort() };
  const readWakes = async () => {
    const rows = await sql(`SELECT schedule_id AS scheduleId, stdout_tail AS context
      FROM schedule_runs WHERE schedule_id IN (${quote(a)}, ${quote(b)})
        AND trigger = 'run-finished' AND status = 'completed'`);
    return Object.fromEntries([a, b].map((id) => [
      id, rows.filter(({ scheduleId }) => scheduleId === id).map(({ context }) => JSON.parse(context).runId).sort(),
    ]));
  };
  const actual = await waitFor(async () => {
    const wakes = await readWakes();
    return Object.entries(expected).every(([id, runs]) => runs.every((runId) => wakes[id].includes(runId)))
      ? wakes : undefined;
  }, 90_000, 1000) ?? await readWakes();
  save("run-finished.json", { expected, actual, untargetedRunId: untargeted.id });
  record("run-finished", "caller-isolation", harness, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}; observed ${JSON.stringify(actual)}`);
}

async function verifyE2e() {
  const repo = target.repo ?? process.cwd();
  const result = await execFileAsync("npm", ["run", "test:e2e"], { cwd: repo, env: process.env, maxBuffer: 64 << 20, timeout: 1_200_000 })
    .then(({ stdout, stderr }) => ({ ok: true, text: stdout + stderr }), (error) => ({ ok: false, text: `${error.stdout}${error.stderr}` }));
  save("e2e.log", result.text);
  const failed = /✗ (\S+) failed/.exec(result.text)?.[1];
  record("daemon-e2e", "daemon-e2e", null, result.ok,
    result.ok ? "npm run test:e2e passed" : `${failed ?? "a file"} failed (runner stops at the first failure)${/daemon did not become ready/.test(result.text) ? "; output has \"daemon did not become ready\"" : ""}`);
}

function verdict(check) {
  const gap = KNOWN_GAPS.find((known) => known.check === check.check && (!known.harness || check.harness?.startsWith(known.harness))
    && (!known.evidence || known.evidence.test(check.evidence)));
  if (check.ok === null) return { ...check, verdict: "skip" };
  if (check.ok) return { ...check, verdict: "pass", gap: gap?.id };
  return { ...check, verdict: gap ? "known-gap" : "fail", gap: gap?.id };
}

function report(results) {
  const cell = (text) => String(text ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const lines = [
    `# Owner Operator live verification`,
    "",
    `- Target: ${opts.target} (${target.description})`,
    `- Started: ${stamp}; evidence: ${out}`,
    `- Result: ${results.filter((r) => r.verdict === "pass").length} pass, ${results.filter((r) => r.verdict === "fail").length} fail, ${results.filter((r) => r.verdict === "known-gap").length} known-gap, ${results.filter((r) => r.verdict === "skip").length} skip`,
    "",
    "| Verdict | Feature | Check | Harness | Evidence |",
    "|---|---|---|---|---|",
    ...results.map((r) => `| ${r.verdict}${r.gap ? ` (${r.gap})` : ""} | ${r.feature} | ${r.check} | ${r.harness ?? ""} | ${cell(r.evidence)} |`),
    "",
    "## Known gaps",
    "",
    ...KNOWN_GAPS.map((gap) => {
      const hits = results.filter((r) => r.gap === gap.id);
      const status = gap.unexercised ? `not exercised. ${gap.unexercised}`
        : hits.length === 0 ? "not exercised this run."
        : hits.some((r) => r.verdict === "known-gap") ? `reproduced: ${hits.filter((r) => r.verdict === "known-gap").map((r) => r.harness ?? r.check).join(", ")}.`
        : `not reproduced this run: ${hits.map((r) => r.harness ?? r.check).join(", ")} passed.`;
      return `- **${gap.id}.** ${gap.text} Status: ${status}`;
    }),
  ];
  return lines.join("\n") + "\n";
}

let target;
async function main(checkout) {
  const runtimeRoot = installedRuntimeRoot();
  try {
    if (opts.target === "installed") {
      target = { ooBin: "oo", runtimeRoot, widgetBin: builtWidget(runtimeRoot), description: `global oo -> ${runtimeRoot}` };
    } else {
      const repo = resolve(opts.repo ?? process.cwd());
      target = { ooBin: join(repo, "oo"), repo, runtimeRoot, widgetBin: builtWidget(repo), description: "" };
      log(`starting an isolated daemon from ${repo}`);
      await startCheckoutDaemon(repo, checkout);
      target.description = `${repo} @ ${execFileSyncText("git", ["-C", repo, "rev-parse", "--short", "HEAD"])}, OO_HOME=${checkout.ooHome}, port ${env.OO_PORT}`;
    }
    const doctor = await oo(["doctor"], { allowFail: true });
    const daemonHealth = await health(env.OO_HOME ?? join(homedir(), ".owner-operator"));
    save("doctor.txt", doctor.stdout + doctor.stderr);
    save("health.json", daemonHealth);
    const expectedRoot = target.repo ?? runtimeRoot;
    const doctorOk = /Status: ready/.test(doctor.stdout) && daemonHealth.ok && !daemonHealth.stale && daemonHealth.repoRoot === expectedRoot;
    record("doctor", "doctor", null, doctorOk, `status=${/Status: (.*)/.exec(doctor.stdout)?.[1] ?? "?"} pid=${daemonHealth.pid} repoRoot=${daemonHealth.repoRoot} stale=${daemonHealth.stale}`);
    if (!doctorOk) throw new Error("doctor failed; this instance is not worth driving");

    if (checkout.ooHome) await verifyRunOrigins(checkout.ooHome);
    else record("run-origin", "configured-accepted", null, null, "checkout target only: the check rewrites settings.json");

    const wanted = opts.harness ? opts.harness.split(",") : Object.keys(HARNESSES);
    const installed = [];
    for (const harness of wanted) {
      if (!HARNESSES[harness]) throw new Error(`unknown harness ${harness}`);
      const found = await execFileAsync("/usr/bin/which", [HARNESSES[harness].bin]).then(() => true, () => false);
      if (found) installed.push(harness);
      else record("harness-turn", "installed", harness, null, `${HARNESSES[harness].bin} is not on PATH`);
    }
    const roleHarness = opts["role-harness"];
    const roleHarnessReady = installed.includes(roleHarness);
    if (checkout.ooHome && roleHarnessReady) {
      await verifyRunFinished(checkout.ooHome, roleHarness).catch((error) =>
        record("run-finished", "caller-isolation", roleHarness, false, `check crashed: ${String(error.message).slice(0, 600)}`));
    } else record("run-finished", "caller-isolation", roleHarness, null, "requires a checkout daemon and the selected role harness");
    if (!roleHarnessReady) {
      const why = `role harness ${roleHarness} is ${wanted.includes(roleHarness) ? "not installed" : "outside --harness"}; pass --role-harness`;
      for (const kind of ["worker", "implementor", "custom"]) record("roles", "delivered", `${roleHarness}+${kind}`, null, why);
      record("widget", "child-row", `${roleHarness}+widget`, null, why);
      record("session-tracking", "busy-summary", `${roleHarness}+busy`, null, why);
    } else {
      await verifyUnconfiguredRole(roleHarness);
    }
    const roleKinds = ["worker", "implementor", ...(checkout.ooHome ? ["custom"] : []), "widget", "busy"];
    if (!checkout.ooHome) record("roles", "delivered", `${roleHarness}+custom`, null, "checkout target only: the check writes a role into the workspace");
    const turns = [
      ...installed.map((harness) => ({ harness, kind: "plain" })),
      ...(roleHarnessReady ? roleKinds.map((kind) => ({ harness: roleHarness, kind })) : []),
    ];
    log(`launching ${turns.length} turns: ${turns.map((t) => (t.kind === "plain" ? t.harness : `${t.harness}+${t.kind}`)).join(", ")}`);
    const launched = launchedTurns;
    for (const turn of turns) {
      const nonce = `OOV_${stamp.slice(0, 19).replace(/-/g, "")}_${turn.harness.replace(/-/g, "")}_${turn.kind}`;
      launched.push({ ...turn, nonce, ...(await launch(turn.harness, TURN_KINDS[turn.kind].task(nonce), TURN_KINDS[turn.kind].role)) });
    }
    const timeline = await followRuns(launched);
    log("runs finished; checking tracking, widget, search, and roles");
    for (const failed of (await Promise.allSettled(launched.map((turn) => verifyTurn(turn, timeline)))).filter((r) => r.status === "rejected")) {
      record("doctor", "completed", null, false, `a check crashed: ${String(failed.reason?.message ?? failed.reason).slice(0, 600)}`);
    }
    await verifyWidget();
    if (opts.e2e) await verifyE2e();
  } catch (error) {
    if (!interrupted) record("doctor", "completed", null, false, `verification aborted: ${error.message.slice(0, 600)}`);
  } finally {
    await finish(checkout);
  }
}

let finishing;
function finish(checkout) {
  finishing ??= (async () => {
    if (interrupted) {
      const live = launchedTurns.filter((turn) => turn.run && !TERMINAL.has(turn.run.status));
      for (const { run } of live) await execFileAsync(target.ooBin, ["runs", "cancel", run.id], { env, timeout: 30_000 }).catch(() => {});
      record("doctor", "completed", null, false, `verification interrupted by ${interrupted}${live.length ? `; cancelled ${live.map(({ run }) => run.id).join(", ")}` : ""}`);
    }
    await stopCheckoutDaemon(checkout);
    const results = checks.map(verdict).sort((a, b) => FEATURES.indexOf(a.feature) - FEATURES.indexOf(b.feature)
      || String(a.harness).localeCompare(String(b.harness)) || a.check.localeCompare(b.check));
    save("report.json", { target: opts.target, description: target?.description, out, results, knownGaps: KNOWN_GAPS });
    save("report.md", report(results));
    process.stdout.write(readFileSync(join(out, "report.md"), "utf8"));
    process.exitCode = results.some((r) => r.verdict === "fail") ? 1 : 0;
  })();
  return finishing;
}

const checkoutState = {};
const launchedTurns = [];
/** An interrupt blocks new `oo` commands, kills the in-flight ones, and cancels this run's turns
 * before cleanup, so nothing restarts a daemon in a home that is about to be deleted. */
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, async () => {
    interrupted = signal;
    for (const child of inFlight) child.kill("SIGTERM");
    await finish(checkoutState);
    process.exit(1);
  });
}
await main(checkoutState);
