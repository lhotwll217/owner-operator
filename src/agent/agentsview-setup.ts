/** Onboarding's search-index step: install agentsview when it is missing, add Owner Operator's own
 * session store to its sources, keep its daemon running across logins, and index every source
 * once. `oo search` then uses the daemon for discovery (src/session-search/agentsview.mjs). */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { SessionSearchResult } from "@owner-operator/core";
import { agentsviewBinary } from "../session-search/agentsview.mjs";

const execFileAsync = promisify(execFile);

/** agentsview's official installer: it downloads the latest release and checks it against the
 * release's SHA256SUMS before installing to /usr/local/bin or ~/.local/bin
 * (https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/README.md#L26-L32). */
export const AGENTSVIEW_INSTALLER = "https://agentsview.io/install.sh";
export const AGENTSVIEW_LAUNCH_AGENT = "com.owner-operator.agentsview";

export interface AgentsviewSetupOptions {
  ooHome: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  /** Installs the agentsview CLI; defaults to the official installer. */
  install?: (env: NodeJS.ProcessEnv) => Promise<void>;
  /** Loads the written LaunchAgent; defaults to launchctl in the current GUI session. */
  loadLaunchAgent?: (plist: string) => Promise<void>;
}

export interface AgentsviewSetup {
  binary: string;
  /** This run installed agentsview. */
  installed: boolean;
  /** This run added Owner Operator's store to agentsview's config. */
  sourceAdded: boolean;
  launchAgent: string;
}

export async function setupAgentsview(options: AgentsviewSetupOptions): Promise<AgentsviewSetup> {
  const home = options.userHome ?? homedir();
  // Telemetry is opt-in upstream; DO_NOT_TRACK keeps it off even after an opt-in
  // (https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/docs/configuration.md#L2904-L2909).
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), HOME: home, DO_NOT_TRACK: "1" };
  let binary = agentsviewBinary(env, home);
  const installed = !binary;
  if (!binary) {
    await (options.install ?? runInstaller)(env);
    binary = agentsviewBinary(env, home);
    if (!binary) throw new Error(`the agentsview installer finished, but no agentsview is on PATH or in ${join(home, ".local", "bin")}`);
  }
  const dataDir = env.AGENTSVIEW_DATA_DIR?.trim() || join(home, ".agentsview");
  const sessions = join(options.ooHome, "sessions");
  mkdirSync(sessions, { recursive: true });
  const sourceAdded = addPiSessionSource(join(dataDir, "config.toml"), sessions);

  const run = (args: string[], timeout: number) => execFileAsync(binary, args, { env, timeout, maxBuffer: 16 * 1024 * 1024 });
  // Always restart: `daemon start` keeps a running daemon with its own environment, so a daemon
  // started with telemetry on would stay on, and a daemon reads its sources only at startup.
  // Restart starts one when none runs
  // (https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/cmd/agentsview/daemon.go#L826-L850),
  // and stays up until stopped, unlike an idle-exiting automatic one
  // (https://github.com/kenn-io/agentsview/blob/b2e5503bb94ba471996c027ac0e82f3a79d73028/docs/configuration.md#L632-L635).
  await run(["daemon", "restart"], 60_000);
  const launchAgent = writeLaunchAgent(home, options.ooHome, binary, env.AGENTSVIEW_DATA_DIR?.trim());
  await (options.loadLaunchAgent ?? loadLaunchAgent)(launchAgent);
  // A running daemon's sync applies only what its watchers collected; --rescan reads every source.
  await run(["source", "sync", "--rescan"], 30 * 60_000);
  return { binary, installed, sourceAdded, launchAgent };
}

/** Prove `oo search` discovery runs on agentsview: `--backend agentsview` fails instead of falling
 * back to session-grep. `search` runs the wrapper with the given arguments, as the daemon does. */
export async function verifyAgentsviewSearch(
  search: (args: string[]) => Promise<SessionSearchResult>,
): Promise<{ shown: number }> {
  const result = await search(["--query", "Owner Operator", "--limit", "1", "--json", "--backend", "agentsview"]);
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `oo search exited ${result.exitCode}`);
  const output = JSON.parse(result.stdout) as { backend?: { name?: string }; matches?: unknown[] };
  if (output.backend?.name !== "agentsview") throw new Error(`oo search answered with ${output.backend?.name ?? "no backend"}`);
  return { shown: output.matches?.length ?? 0 };
}

/** Append a `[[session_sources]]` entry for Owner Operator's Pi store unless one names it. An
 * appended array-of-tables entry is valid after any existing TOML. */
function addPiSessionSource(config: string, dir: string): boolean {
  let text = "";
  try {
    text = readFileSync(config, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // JSON string escapes are valid TOML basic-string escapes.
  const entry = `dir = ${JSON.stringify(dir)}`;
  if (text.split("\n").some((line) => line.trim() === entry)) return false;
  mkdirSync(dirname(config), { recursive: true });
  const separator = text ? `${text.endsWith("\n") ? "" : "\n"}\n` : "";
  writeFileSync(config, `${text}${separator}# Owner Operator's own sessions, added by its onboarding.\n[[session_sources]]\nagent = "pi"\n${entry}\n`);
  return true;
}

const xml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");

/** A login item that runs `agentsview daemon start` once. The daemon detaches into its own
 * session; AbandonProcessGroup keeps launchd from stopping it when the start command exits. */
function writeLaunchAgent(home: string, ooHome: string, binary: string, dataDir: string | undefined): string {
  const plist = join(home, "Library", "LaunchAgents", `${AGENTSVIEW_LAUNCH_AGENT}.plist`);
  const log = join(ooHome, "agentsview.log");
  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENTSVIEW_LAUNCH_AGENT}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(binary)}</string><string>daemon</string><string>start</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DO_NOT_TRACK</key><string>1</string>${dataDir ? `
    <key>AGENTSVIEW_DATA_DIR</key><string>${xml(dataDir)}</string>` : ""}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`);
  return plist;
}

async function loadLaunchAgent(plist: string): Promise<void> {
  const domain = `gui/${process.getuid?.() ?? 0}`;
  await execFileAsync("launchctl", ["bootout", `${domain}/${AGENTSVIEW_LAUNCH_AGENT}`]).catch(() => undefined);
  await execFileAsync("launchctl", ["bootstrap", domain, plist]);
}

async function runInstaller(env: NodeJS.ProcessEnv): Promise<void> {
  await execFileAsync("/bin/bash", ["-c", `set -o pipefail; curl -fsSL ${AGENTSVIEW_INSTALLER} | bash`], { env, timeout: 5 * 60_000 });
}
