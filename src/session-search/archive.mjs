// The search API returns IDs and ordinals, but omits the store path and cwd needed
// for authorization. Read only local provenance from SQLite. Message text always
// comes from the daemon's redacted, revision-checked API.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { isBlacklisted, pathIdentities } from "../../packages/core/src/blacklist.mjs";
import { KNOWN_TRANSCRIPT_FORMATS } from "../../packages/core/src/session-sources.mjs";
import { resolveRepo } from "../../packages/core/src/session-cwd.mjs";
import { openCodeDatabasePath, openCodeSessionDirectory, openOpenCodeDatabase } from "../../packages/core/src/opencode-sessions.mjs";

const aliases = { antigravity: ["antigravity", "antigravity-cli"], "grok-build": ["grok"] };

export function archiveStores(configured, product, ooHome) {
  const stores = configured.flatMap(({ source, root }) =>
    (aliases[source] ?? [source]).map(agent => ({ agent, root, type: source, namespace: "coding" })));
  // Archive-only providers have no monitor adapter. An indexed row by itself
  // grants no access. Each additional store needs an explicit local root.
  const config = path.join(ooHome, "session_sources.json");
  if (fs.existsSync(config)) {
    const { agentsview = [] } = JSON.parse(fs.readFileSync(config, "utf8"));
    const known = new Set(KNOWN_TRANSCRIPT_FORMATS.flatMap(type => aliases[type] ?? [type]));
    for (const { agent, root } of agentsview) {
      if (known.has(agent)) continue;
      if (typeof agent === "string" && /^[a-z][a-z0-9-]*$/.test(agent) && typeof root === "string" && path.isAbsolute(root)) {
        stores.push({ agent, root, type: agent, namespace: "coding" });
      }
    }
  }
  return [{ ...product, agent: product.type }, ...stores];
}

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

export function openArchive(stores, blacklist, slugExclusions, fileBlacklisted) {
  const dir = process.env.AGENTSVIEW_DATA_DIR || process.env.AGENT_VIEWER_DATA_DIR || path.join(os.homedir(), ".agentsview");
  const file = path.join(dir, "sessions.db");
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  const machine = db.prepare("SELECT value FROM pg_sync_state WHERE key='artifact_local_installation_id'").get()?.value;
  if (!machine) throw new Error("local AgentsView machine identity unavailable");
  const lookup = db.prepare(`SELECT agent, file_path, cwd, machine, transcript_revision, next_ordinal,
      first_message = '[approval review]' OR first_message LIKE 'The following is the Codex agent history %' AS review
    FROM sessions WHERE id = ? AND deleted_at IS NULL AND machine = ?`);
  const databases = new Map();
  function authorize(id) {
    const row = lookup.get(id, machine);
    if (!row?.file_path || !path.isAbsolute(row.file_path) || !row.transcript_revision) return null;
    const source = row.file_path.replace(/\.((?:db|vscdb))#.*$/, ".$1");
    const store = stores.find(s => s.agent === row.agent && (s.agent === "opencode"
      ? source === openCodeDatabasePath(s.root)
      : inside(s.root, source)));
    if (!store) return null;
    let cwd = row.cwd;
    try {
      if (row.agent === "opencode") {
        if (!databases.has(source)) databases.set(source, openOpenCodeDatabase(source));
        const database = databases.get(source);
        if (!database || !id.startsWith("opencode:")) return null;
        cwd = openCodeSessionDirectory(database, id.slice(9));
        if (cwd !== row.cwd) return null;
      } else {
        const canonical = fs.realpathSync(source);
        if (!inside(fs.realpathSync(store.root), canonical)) return null;
        if (slugExclusions.some(pattern => pattern.test(source) || pattern.test(canonical))) return { blocked: true };
        if (source.endsWith(".jsonl") && fileBlacklisted(source)) return { blocked: true };
      }
      if (!cwd || !path.isAbsolute(cwd)) return { blocked: true };
      for (const directory of pathIdentities(path.resolve(cwd))) {
        if (isBlacklisted(blacklist, { cwd: directory, repo: resolveRepo(directory) })) return { blocked: true };
      }
      return {
        type: store.type, file: row.file_path, repo: resolveRepo(cwd), agent: row.agent,
        identity: { namespace: store.namespace, ...(store.app ? { app: store.app } : {}) },
        machine: row.machine, revision: String(row.transcript_revision), end: row.next_ordinal,
        review: row.agent === "codex" && !!row.review,
      };
    } catch { return { blocked: true }; }
  }
  function coverage() {
    const totals = new Map();
    const rows = db.prepare("SELECT agent, id, message_count FROM sessions WHERE deleted_at IS NULL AND machine = ? ORDER BY agent");
    for (const { agent, id, message_count } of rows.iterate(machine)) {
      if (!totals.has(agent)) totals.set(agent, { agent, indexed: 0, eligible: 0, empty: 0, outside: 0, blocked: 0, reviews: 0 });
      const entry = totals.get(agent);
      entry.indexed++;
      if (!message_count) { entry.empty++; continue; }
      const result = authorize(id);
      if (!result) entry.outside++;
      else if (result.blocked) entry.blocked++;
      else if (result.review) entry.reviews++;
      else entry.eligible++;
    }
    return [...totals.values()];
  }
  return {
    authorize, coverage,
    close() {
      for (const database of databases.values()) database?.close();
      db.close();
    },
  };
}
