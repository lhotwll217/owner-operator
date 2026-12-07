import { copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { AGENT_RUN_MAX_DEPTH, isAgentRunRole, ownerOperatorPaths, type AgentRunRole } from "@owner-operator/core";
import { ownerOperatorHome } from "../shared/paths";
import { repoRoot } from "../shared/repo-root";

/** Starter role prompts that onboarding offers to copy into the workspace. Runs never read them. */
export const STARTER_ROLES_DIR = join(repoRoot, "src", "agent-runs", "starter-roles");

/** Run facts a role prompt can reference as {{name}}; the daemon fills them for each task message. */
export interface RolePromptFacts {
  sessionId?: string;
  depth: number;
}

const rolesDir = (): string => ownerOperatorPaths(ownerOperatorHome()).workspaceRoles;
const promptPath = (dir: string, role: AgentRunRole): string => join(dir, role, "prompt.md");

const isAbsent = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error
  && (error.code === "ENOENT" || error.code === "ENOTDIR");

function readPrompt(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
}

/** Roles whose prompt.md reads as non-blank text: the only roles a run can use. An entry that
 * cannot be read is left out here; launching it reports the read error. */
export function configuredRoles(dir = rolesDir()): AgentRunRole[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
  return names.filter((name) => {
    if (!isAgentRunRole(name)) return false;
    try {
      return readPrompt(promptPath(dir, name)) !== undefined;
    } catch {
      return false;
    }
  }).sort();
}

function notConfigured(role: AgentRunRole, dir: string): Error {
  const configured = configuredRoles(dir);
  return new Error(`role "${role}" is not configured: ${promptPath(dir, role)} is missing or blank. `
    + `Configured roles: ${configured.length ? configured.join(", ") : "none"}. `
    + "Write that file, or run /onboarding in the Operator to install the starter roles.");
}

/** Refuse a role that has no prompt, so a role run never goes out without one. */
export function assertRoleConfigured(role: AgentRunRole): void {
  const dir = rolesDir();
  if (readPrompt(promptPath(dir, role)) === undefined) throw notConfigured(role, dir);
}

/** The role's prompt with its {{name}} facts filled. Throws when the prompt is missing or names a
 * fact this run does not have, so the turn fails instead of sending a partial prompt. */
export function rolePrompt(role: AgentRunRole, facts: RolePromptFacts): string {
  const dir = rolesDir();
  const path = promptPath(dir, role);
  const text = readPrompt(path);
  if (text === undefined) throw notConfigured(role, dir);
  const values: Record<string, string | undefined> = {
    session_id: facts.sessionId,
    depth: String(facts.depth),
    max_depth: String(AGENT_RUN_MAX_DEPTH),
  };
  return text.replace(/\{\{([^{}]*)\}\}/g, (_, raw: string) => {
    const name = raw.trim();
    if (!Object.hasOwn(values, name)) throw new Error(`${path} names unknown fact {{${name}}}; known: ${Object.keys(values).join(", ")}`);
    const value = values[name];
    if (value === undefined) throw new Error(`${path} names {{${name}}}, which this run did not confirm`);
    return value;
  });
}

/** Starter roles with no prompt in the workspace yet. */
export function missingStarterRoles(dir = rolesDir()): AgentRunRole[] {
  return configuredRoles(STARTER_ROLES_DIR).filter((role) => readPrompt(promptPath(dir, role)) === undefined);
}

/** Copy each missing starter role into the workspace. A non-blank prompt.md is never replaced. */
export function installStarterRoles(dir = rolesDir()): AgentRunRole[] {
  const installed = missingStarterRoles(dir);
  for (const role of installed) {
    mkdirSync(join(dir, role), { recursive: true });
    copyFileSync(promptPath(STARTER_ROLES_DIR, role), promptPath(dir, role));
  }
  return installed;
}
