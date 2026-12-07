import { AGENT_HARNESS_DESCRIPTORS, loadTranscriptAccess } from "@owner-operator/core";
import {
  SKILL_LINK_LABELS,
  installSkillLinks,
  skillLinkStatus,
  uninstallSkillLinks,
  type SkillLinkLabel,
  type SkillLinkOptions,
} from "../shared/skill-links";

/** Where onboarding left the outside-agent skill, by harness label. `linked` links resolve to the
 * skill; `unresolved` were made or found but do not; `skipped` were left alone (no skills folder,
 * or a file, copy, or link oo did not make); `unsupported` harnesses have no skill folder oo links;
 * `excluded` harnesses were ignored in the harness review, and any link oo had made for one is
 * removed. */
export interface AgentSkillSetup {
  linked: string[];
  unresolved: string[];
  skipped: Array<{ harness: string; detail: string }>;
  unsupported: string[];
  excluded: string[];
}

const HARNESS_FOLDERS = SKILL_LINK_LABELS.filter((label) => label !== "agents");
const labelOf = (format: string): string =>
  AGENT_HARNESS_DESCRIPTORS.find(({ transcriptFormat }) => transcriptFormat === format)?.label ?? format;

/** Link the skill for every harness the owner kept in the harness review, and unlink oo's own
 * links for the harnesses they ignored. The shared root links only while some harness needs it. */
export function setupAgentSkill(options: SkillLinkOptions & { ooHome: string }): AgentSkillSetup {
  // A harness kept through explicit roots alone is still included, even with its standard roots off.
  const included = new Set<string>(loadTranscriptAccess(options.ooHome).selectedFormats);
  const linkFor = HARNESS_FOLDERS.filter((label) => included.has(label));
  const unlinkFor: SkillLinkLabel[] = [
    ...HARNESS_FOLDERS.filter((label) => !included.has(label)),
    ...(linkFor.length ? [] : ["agents" as const]),
  ];
  const changes = linkFor.length
    ? installSkillLinks({ ...options, labels: ["agents", ...linkFor], keepCopies: true })
    : [];
  uninstallSkillLinks({ ...options, labels: unlinkFor });
  const resolved = new Set(skillLinkStatus(options).filter(({ state }) => state === "linked").map(({ path }) => path));
  const result: AgentSkillSetup = { linked: [], unresolved: [], skipped: [], unsupported: [], excluded: [] };
  for (const change of changes) {
    const harness = change.label === "agents" ? "shared skills root" : labelOf(change.label);
    if (change.action === "skipped") result.skipped.push({ harness, detail: change.detail ?? "skipped" });
    else if (resolved.has(change.path)) result.linked.push(harness);
    else result.unresolved.push(harness);
  }
  result.excluded = HARNESS_FOLDERS.filter((label) => !included.has(label)).map(labelOf);
  result.unsupported = AGENT_HARNESS_DESCRIPTORS
    .filter(({ transcriptFormat }) => included.has(transcriptFormat) && !(HARNESS_FOLDERS as readonly string[]).includes(transcriptFormat))
    .map(({ label }) => label);
  return result;
}

export function describeAgentSkillSetup(result: AgentSkillSetup): string {
  const list = (values: string[]) => values.join(", ");
  return [
    "Owner Operator skill for outside agents:",
    result.linked.length ? `  linked: ${list(result.linked)}` : "  linked: none",
    ...(result.unresolved.length ? [`  not resolving: ${list(result.unresolved)} (run oo skill status)`] : []),
    ...result.skipped.map(({ harness, detail }) => `  skipped ${harness}: ${detail}`),
    ...(result.excluded.length ? [`  excluded in the harness review: ${list(result.excluded)}`] : []),
    ...(result.unsupported.length ? [`  unsupported (no skills folder oo links): ${list(result.unsupported)}`] : []),
  ].join("\n");
}
