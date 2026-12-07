import assert from "node:assert";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_HARNESS_DESCRIPTORS,
  KNOWN_AGENT_HARNESSES,
  KNOWN_TRANSCRIPT_FORMATS,
  REVIEWED_SESSION_HOSTS,
  isOnboarded,
  loadBlacklist,
  loadHarnessSettings,
  loadSessionSources,
  markOnboardingStep,
  pendingOnboardingSteps,
  type SessionSourceCandidate,
} from "@owner-operator/core";
import { runOnboarding } from "./onboarding";
import { installStarterRoles, STARTER_ROLES_DIR } from "../agent-runs/roles";
import type { SessionCatalogReview } from "./session-catalog-review";

// Skill links follow these overrides; keep them on the temporary home.
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
const root = mkdtempSync(join(tmpdir(), "oo-onboarding-flow-"));
const ooHome = join(root, "oo-home");
const piAgentDir = join(root, "pi-agent");
const codexRoot = join(root, "codex-sessions");
const blocked = join(root, "Private");
mkdirSync(piAgentDir, { recursive: true });
mkdirSync(codexRoot, { recursive: true });
writeFileSync(join(codexRoot, "one.jsonl"), "{}\n");
writeFileSync(join(piAgentDir, "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "token" } }));
writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify({ defaultProvider: "codex", defaultModel: "gpt-test", extensions: ["ambient"] }));

const userHome = join(root, "user-home");
const skillFolder = (harness: string) => join(userHome, `.${harness}`, "skills");
for (const harness of ["claude", "codex", "cursor"]) mkdirSync(skillFolder(harness), { recursive: true });
const skillOf = (harness: string) => join(skillFolder(harness), "owner-operator");
// The owner's own customized copy of the skill where the Claude Code link would go.
const customSkill = "---\nname: owner-operator\n---\nThe owner's customized instructions.\n";
mkdirSync(skillOf("claude"));
writeFileSync(join(skillOf("claude"), "SKILL.md"), customSkill);
const customSkillKept = (message: string) => {
  assert.ok(!lstatSync(skillOf("claude")).isSymbolicLink(), message);
  assert.equal(readFileSync(join(skillOf("claude"), "SKILL.md"), "utf8"), customSkill, message);
};
const unsupportedHarnesses = AGENT_HARNESS_DESCRIPTORS
  .filter(({ transcriptFormat }) => !["claude", "codex", "cursor"].includes(transcriptFormat))
  .map(({ label }) => label);
const marker = (home: string) => JSON.parse(readFileSync(join(home, "onboarded.json"), "utf8"));

const confirms = [true, true, false, false, true]; // intro, Pi import, always-on, AgentsView, starter roles
const inputs = [blocked, "calendar, mail"];
const selects = ["Allow shell commands and changes by default (recommended)", "36h", "Selected personal skills"];
const asked: string[] = [];
const notices: string[] = [];
const ui = {
  async confirm(title: string): Promise<boolean> { asked.push(title); return confirms.shift() ?? false; },
  async input(title: string): Promise<string | undefined> { asked.push(title); return inputs.shift(); },
  async select(title: string): Promise<string | undefined> { asked.push(title); return selects.shift(); },
  notify(message: string): void { notices.push(message); },
};

const candidates: SessionSourceCandidate[] = [{
  source: "codex",
  root: codexRoot,
  tier: 1,
  exists: true,
  shape: false,
}];
let installCalls = 0;

try {
  const completed = await runOnboarding({ hasUI: true, ui } as any, {
    ooHome,
    piAgentDir,
    platform: "darwin",
    detectCandidates: (_deep) => candidates,
    detectHosts: () => [
      { host: "superset", root: join(root, "superset-worktrees"), exists: true, origin: "superset-settings" },
      { host: "conductor", root: join(root, "missing-conductor"), exists: false, origin: "catalog" },
    ],
    reviewCatalog: async (catalog) => {
      asked.push("Agent session access");
      assert.deepEqual(catalog.harnesses.map(({ id }) => id), [...KNOWN_AGENT_HARNESSES]);
      assert.deepEqual(catalog.hosts.map(({ id }) => id), [...REVIEWED_SESSION_HOSTS]);
      assert.ok(catalog.harnesses.find(({ id }) => id === "codex")?.detected);
      assert.ok(catalog.hosts.find(({ id }) => id === "superset")?.detected);
      const selectedFormats = KNOWN_TRANSCRIPT_FORMATS.filter((format) => format !== "cursor");
      return {
        selectedFormats,
        defaultFormats: selectedFormats,
        roots: [{ format: "codex", root: codexRoot }],
      };
    },
    resolveModel: () => true,
    installAlwaysOn: async () => { installCalls += 1; },
    userHome,
    setupSearchIndex: async () => { throw new Error("a declined AgentsView step never sets it up"); },
  });
  assert.equal(completed, true);
  assert.equal(isOnboarded(ooHome), true);
  assert.deepEqual(loadBlacklist(ooHome).paths, [blocked]);
  assert.deepEqual(JSON.parse(readFileSync(join(ooHome, "pi", "auth.json"), "utf8")), {
    codex: { type: "api_key", key: "token" },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(ooHome, "pi", "settings.json"), "utf8")), {
    defaultProvider: "codex",
    defaultModel: "gpt-test",
  });
  const configuredRoots = loadSessionSources(ooHome);
  assert.ok(configuredRoots.some(({ source, root }) => source === "codex" && root === codexRoot));
  assert.ok(!configuredRoots.some(({ source }) => source === "cursor"), "the harness marked ignored is excluded");
  const sourceConfig = JSON.parse(readFileSync(join(ooHome, "session_sources.json"), "utf8"));
  assert.deepEqual(sourceConfig.disable, ["cursor"], "only harnesses marked ignored are disabled");
  assert.deepEqual(JSON.parse(readFileSync(join(ooHome, "session_hosts.json"), "utf8")).roots, [
    { host: "superset", root: join(root, "superset-worktrees") },
  ]);
  const settings = loadHarnessSettings(ooHome);
  assert.equal(settings.permissionMode, "allow");
  assert.equal(settings.activeWindow, "36h");
  assert.deepEqual(settings.skillPolicy, { mode: "allowlist", allowlist: ["calendar", "mail"] });
  assert.equal(settings.alwaysOn, "declined");
  assert.equal(installCalls, 0, "declining always-on never invokes the installer");
  assert.deepEqual(asked.slice(0, 5), [
    "Owner Operator",
    "Are there any coding projects or repositories you don’t want Owner Operator to interact with?",
    "Import existing standalone Pi setup?",
    "Permission mode",
    "Agent session access",
  ], "privacy, model, and permissions precede the single catalog review");
  assert.ok(asked.indexOf("Keep Owner Operator running?") < asked.indexOf("Index transcripts with AgentsView?"), "always-on precedes the search index");
  assert.ok(asked.indexOf("Index transcripts with AgentsView?") < asked.indexOf("How far back counts as active?"), "the search index precedes the active window");
  assert.equal(marker(ooHome).searchIndex, "declined");
  const rolePrompt = (role: string) => readFileSync(join(ooHome, "workspace", "roles", role, "prompt.md"), "utf8");
  assert.equal(asked.at(-1), "Install starter roles?", "setup ends by offering the starter roles");
  assert.equal(rolePrompt("worker"), readFileSync(join(STARTER_ROLES_DIR, "worker", "prompt.md"), "utf8"),
    "accepting copies the starter prompts into the workspace");
  writeFileSync(join(ooHome, "workspace", "roles", "implementor", "prompt.md"), "Owner's own implementor.\n");
  rmSync(join(ooHome, "workspace", "roles", "worker"), { recursive: true });
  assert.deepEqual(installStarterRoles(join(ooHome, "workspace", "roles")), ["worker"], "only a missing starter role is installed");
  assert.equal(rolePrompt("implementor"), "Owner's own implementor.\n", "installing never replaces the owner's prompt");

  // Fresh setup links the skill for included harnesses only, and leaves the owner's copy alone.
  const freshSkill = marker(ooHome).agentSkill;
  assert.deepEqual(freshSkill.linked, ["shared skills root", "Codex"]);
  assert.deepEqual(freshSkill.unresolved, []);
  assert.deepEqual(freshSkill.skipped.map(({ harness }: { harness: string }) => harness), ["Claude Code"]);
  assert.match(freshSkill.skipped[0].detail, /a copy oo did not make; left untouched/);
  assert.deepEqual(freshSkill.excluded, ["Cursor Agent"], "the harness marked ignored is excluded");
  assert.deepEqual(freshSkill.unsupported, unsupportedHarnesses);
  assert.match(readFileSync(join(skillOf("codex"), "SKILL.md"), "utf8"), /^name: owner-operator$/m, "the Codex link resolves to the skill");
  customSkillKept("automatic setup never replaces the owner's customized skill copy");
  assert.equal(existsSync(skillOf("cursor")), false, "no link for an excluded harness");
  assert.ok(notices.some((notice) => notice.includes("linked: shared skills root, Codex") &&
    notice.includes("skipped Claude Code") && notice.includes("excluded in the harness review: Cursor Agent") &&
    notice.includes(`unsupported (no skills folder oo links): ${unsupportedHarnesses.join(", ")}`)),
    "the summary separates linked, skipped, excluded, and unsupported harnesses");

  // Rerunning /onboarding: Cursor is now kept and Codex ignored, and AgentsView is accepted.
  const rerun = async (
    searchResult: { backend: string; exitCode?: number },
    access: { selectedFormats: string[]; defaultFormats: string[]; roots: Array<{ format: string; root: string }> } = {
      selectedFormats: KNOWN_TRANSCRIPT_FORMATS.filter((format) => format !== "codex"),
      defaultFormats: KNOWN_TRANSCRIPT_FORMATS.filter((format) => format !== "codex"),
      roots: [],
    },
  ) => {
    const setups: unknown[] = [];
    const rerunNotices: string[] = [];
    const completed = await runOnboarding({
      hasUI: true,
      ui: {
        async confirm(title: string): Promise<boolean> { return title !== "Keep Owner Operator running?"; },
        async input(): Promise<string> { return ""; },
        async select(title: string): Promise<string> {
          return title === "Permission mode" ? "Allow shell commands and changes by default (recommended)"
            : title === "How far back counts as active?" ? "1d" : "Owner Operator only (recommended)";
        },
        notify(message: string): void { rerunNotices.push(message); },
      },
    } as any, {
      force: true,
      ooHome,
      piAgentDir,
      platform: "darwin",
      userHome,
      detectCandidates: () => candidates,
      detectHosts: () => [],
      reviewCatalog: async () => access as any,
      resolveModel: () => true,
      setupSearchIndex: async (options) => { setups.push(options); },
      searchTranscripts: async (args) => {
        assert.deepEqual(args.slice(-2), ["--backend", "agentsview"], "verification refuses a session-grep fallback");
        return {
          exitCode: searchResult.exitCode ?? 0,
          stdout: JSON.stringify({ backend: { name: searchResult.backend }, matches: [] }),
          stderr: searchResult.exitCode ? "agentsview not running\n" : "",
        };
      },
    });
    return { completed, setups, rerunNotices };
  };
  const accepted = await rerun({ backend: "agentsview" });
  assert.equal(accepted.completed, true);
  assert.deepEqual(accepted.setups, [{ ooHome, userHome }]);
  assert.equal(marker(ooHome).searchIndex, "agentsview");
  const rerunSkill = marker(ooHome).agentSkill;
  assert.deepEqual(rerunSkill.linked, ["shared skills root", "Cursor Agent"]);
  assert.deepEqual(rerunSkill.excluded, ["Codex"]);
  assert.equal(existsSync(skillOf("codex")), false, "the link oo made for a now-ignored harness is removed");
  assert.ok(lstatSync(skillOf("cursor")).isSymbolicLink());
  assert.match(readFileSync(join(skillOf("cursor"), "SKILL.md"), "utf8"), /^name: owner-operator$/m);
  customSkillKept("a rerun still leaves the owner's copy alone");

  const fellBack = await rerun({ backend: "session-grep" });
  assert.equal(fellBack.completed, true, "a search-index failure does not block setup");
  assert.equal(marker(ooHome).searchIndex, "failed");
  assert.ok(fellBack.rerunNotices.some((notice) => /answered with session-grep.*run \/onboarding to retry/.test(notice)));
  assert.deepEqual(marker(ooHome).agentSkill.linked, ["shared skills root", "Cursor Agent"], "an unchanged rerun keeps the links");

  // Cursor kept through an explicit root alone, with its standard roots off, is still included.
  const cursorRoot = join(root, "cursor-custom");
  mkdirSync(cursorRoot, { recursive: true });
  await rerun({ backend: "agentsview" }, {
    selectedFormats: [...KNOWN_TRANSCRIPT_FORMATS],
    defaultFormats: KNOWN_TRANSCRIPT_FORMATS.filter((format) => format !== "cursor"),
    roots: [{ format: "cursor", root: cursorRoot }],
  });
  const customRootSkill = marker(ooHome).agentSkill;
  assert.ok(customRootSkill.linked.includes("Cursor Agent"), "a custom-root-only harness keeps its link");
  assert.ok(!customRootSkill.excluded.includes("Cursor Agent"), "a custom-root-only harness is not reported excluded");
  assert.ok(lstatSync(skillOf("cursor")).isSymbolicLink());

  const detectionHome = join(root, "source-environment-home");
  const standaloneSourcePi = join(root, "standalone-source-pi");
  const standaloneSessions = join(standaloneSourcePi, "custom-sessions");
  const ownedSourcePi = join(detectionHome, "pi");
  mkdirSync(standaloneSessions, { recursive: true });
  mkdirSync(ownedSourcePi, { recursive: true });
  writeFileSync(join(standaloneSourcePi, "settings.json"), JSON.stringify({ sessionDir: "custom-sessions" }));
  for (const step of ["intro", "privacy", "auth", "permissions"] as const) markOnboardingStep(detectionHome, step);
  const priorPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = ownedSourcePi;
  try {
    await runOnboarding({
      hasUI: true,
      ui: {
        async confirm(): Promise<boolean> { return false; },
        async input(): Promise<string> { return ""; },
        async select(title: string): Promise<string> {
          return title === "How far back counts as active?" ? "1d" : "Owner Operator only (recommended)";
        },
        notify(): void {},
      },
    } as any, {
      ooHome: detectionHome,
      platform: "linux",
      userHome: join(root, "linux-user-home"),
      sessionSourceHome: root,
      sessionSourceEnv: { PI_CODING_AGENT_DIR: standaloneSourcePi },
      detectHosts: () => [],
      reviewCatalog: async (catalog: SessionCatalogReview) => {
        const pi = catalog.harnesses.find(({ id }) => id === "pi");
        assert.ok(pi?.roots.includes(standaloneSessions), "source detection keeps the standalone Pi environment");
        assert.ok(!pi?.roots.includes(join(ownedSourcePi, "sessions")), "source detection never offers Owner Operator's own Pi sessions");
        return {
          selectedFormats: [...KNOWN_TRANSCRIPT_FORMATS],
          defaultFormats: [...KNOWN_TRANSCRIPT_FORMATS],
          roots: [],
        };
      },
    } as any);
  } finally {
    if (priorPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = priorPiDir;
  }
  assert.equal(marker(detectionHome).searchIndex, "unsupported-platform", "the AgentsView step is macOS-only and asks nothing elsewhere");

  const cancelledHome = join(root, "cancelled-permissions-home");
  const cancelledPi = join(cancelledHome, "pi");
  mkdirSync(cancelledPi, { recursive: true });
  writeFileSync(join(cancelledPi, "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "owned" } }));
  writeFileSync(join(cancelledPi, "settings.json"), JSON.stringify({ defaultProvider: "codex", defaultModel: "gpt-test" }));
  assert.equal(await runOnboarding({
    hasUI: true,
    ui: {
      async confirm(): Promise<boolean> { return true; },
      async input(): Promise<string> { return ""; },
      async select(): Promise<string | undefined> { return undefined; },
      notify(): void {},
    },
  } as any, { ooHome: cancelledHome, piAgentDir: cancelledPi, resolveModel: () => true }), false);
  assert.ok(pendingOnboardingSteps(cancelledHome).includes("permissions"), "cancelling does not silently accept the default");

  const freshHome = join(root, "fresh-home");
  const freshPi = join(root, "fresh-pi");
  mkdirSync(freshPi, { recursive: true });
  let editorText = "";
  const freshUi = {
    async confirm(): Promise<boolean> { return true; },
    async input(): Promise<string> { return ""; },
    async select(): Promise<string | undefined> { return undefined; },
    notify(): void {},
    setEditorText(value: string): void { editorText = value; },
  };
  assert.equal(await runOnboarding({ hasUI: true, ui: freshUi } as any, { ooHome: freshHome, piAgentDir: freshPi }), false);
  assert.equal(editorText, "/login", "fresh setup hands authorization to Pi’s maintained login wizard");
  assert.ok(!JSON.parse(readFileSync(join(freshHome, "onboarded.json"), "utf8")).completed.includes("auth"), "auth remains pending until credentials exist");
  writeFileSync(join(freshHome, "pi", "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "token" } }));
  editorText = "";
  assert.equal(await runOnboarding({ hasUI: true, ui: freshUi } as any, { ooHome: freshHome, piAgentDir: freshPi }), false);
  assert.equal(editorText, "/model", "after login, onboarding resumes at Pi’s model picker without replaying earlier steps");

  const declinedHome = join(root, "declined-home");
  const standalonePi = join(root, "standalone-pi");
  mkdirSync(standalonePi, { recursive: true });
  writeFileSync(join(standalonePi, "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "standalone" } }));
  writeFileSync(join(standalonePi, "settings.json"), JSON.stringify({ defaultProvider: "codex", defaultModel: "gpt-test" }));
  let importOffers = 0;
  const declinedUi = {
    async confirm(title: string): Promise<boolean> {
      if (title === "Import existing standalone Pi setup?") { importOffers += 1; return false; }
      return true;
    },
    async input(): Promise<string> { return ""; },
    async select(): Promise<string | undefined> { return undefined; },
    notify(): void {},
    setEditorText(value: string): void { editorText = value; },
  };
  editorText = "";
  assert.equal(await runOnboarding({ hasUI: true, ui: declinedUi } as any, { ooHome: declinedHome, piAgentDir: standalonePi }), false);
  assert.equal(editorText, "/login");
  writeFileSync(join(declinedHome, "pi", "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "owned" } }));
  editorText = "";
  assert.equal(await runOnboarding({ hasUI: true, ui: declinedUi } as any, { ooHome: declinedHome, piAgentDir: standalonePi }), false);
  assert.equal(editorText, "/model");
  assert.equal(importOffers, 1, "a declined standalone import is not asked again between login and model selection");

  const recoverHome = join(root, "recover-home");
  const recoverPi = join(recoverHome, "pi");
  mkdirSync(recoverPi, { recursive: true });
  writeFileSync(join(recoverPi, "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "owned" } }));
  writeFileSync(join(recoverPi, "settings.json"), JSON.stringify({ defaultProvider: "codex", defaultModel: "removed-model" }));
  editorText = "";
  assert.equal(await runOnboarding({
    hasUI: true,
    ui: freshUi,
    modelRegistry: { find: () => undefined, getAvailable: () => [], hasConfiguredAuth: () => false },
  } as any, { ooHome: recoverHome, piAgentDir: standalonePi }), false);
  assert.equal(JSON.parse(readFileSync(join(recoverPi, "settings.json"), "utf8")).defaultModel, "gpt-test", "an unavailable owned selection does not suppress a valid standalone import");
  assert.equal(editorText, "/model", "the imported selection is still checked against the live registry");

  const staleHome = join(root, "stale-model-home");
  const staleOwnedPi = join(staleHome, "pi");
  mkdirSync(staleOwnedPi, { recursive: true });
  writeFileSync(join(staleOwnedPi, "auth.json"), JSON.stringify({ codex: { type: "api_key", key: "token" } }));
  writeFileSync(join(staleOwnedPi, "settings.json"), JSON.stringify({ defaultProvider: "codex", defaultModel: "removed-model" }));
  editorText = "";
  assert.equal(await runOnboarding({ hasUI: true, ui: freshUi } as any, {
    ooHome: staleHome,
    piAgentDir: staleOwnedPi,
    resolveModel: () => false,
  }), false);
  assert.equal(editorText, "/model", "a configured but unavailable model opens the embedded model picker");
  assert.ok(!JSON.parse(readFileSync(join(staleHome, "onboarded.json"), "utf8")).completed.includes("auth"));

  process.stdout.write("ok — onboarding flow writes every consent through the core config API\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
