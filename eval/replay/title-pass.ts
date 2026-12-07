// One pass of the title lifecycle probe: the daemon's own assessment, applied through State,
// counted only when the owner now sees the title that pass produced.
import type { EnrichmentCandidate, ThreadEnrichment } from "@owner-operator/core";
import type { State } from "../../src/state/state";

export type TitledEnrichment = ThreadEnrichment & { topic: string };

export function createTitlePass(
  state: Pick<State, "appendEnrichment" | "listSessionState">,
  assess: (candidate: EnrichmentCandidate) => Promise<ThreadEnrichment>,
): (candidate: EnrichmentCandidate, pass: string) => Promise<TitledEnrichment> {
  return async (candidate, pass) => {
    const details = await assess(candidate);
    if (!state.appendEnrichment(candidate.id, details, candidate.lastMessageAt!, candidate.children)) {
      throw new Error(`the ${pass} assessment was rejected by the store, so its title was never shown`);
    }
    // When a stopped thread's title call fails, the daemon still writes its Need You answer.
    // That write lands but carries no title, so the pass measured nothing.
    if (details.topic === undefined) {
      throw new Error(`the ${pass} title call failed; the store accepted only the lifecycle answer`);
    }
    const shown = state.listSessionState().find((row) => row.id === candidate.id)?.topic;
    if (shown !== details.topic) {
      throw new Error(`the ${pass} title ${JSON.stringify(details.topic)} is not the one shown (${JSON.stringify(shown)})`);
    }
    return { ...details, topic: details.topic };
  };
}
