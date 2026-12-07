// The daemon's assessment of one enrichment candidate, shared by the session monitor and the
// replay probes so an eval measures the same calls the owner's rows get.
import type { EnrichmentCandidate, ThreadEnrichment } from "@owner-operator/core";
import { SessionMonitorLogEvent, type SessionMonitorOptions } from "../session-monitor/monitor";
import { sampleEnrichment, sampleTurns } from "../session-monitor/scan";
import type { State } from "../state/state";

type AssessmentState = Pick<State, "recentStatusSummaries" | "statusSummaryHistory" | "agentRunById">;
type Logger = NonNullable<SessionMonitorOptions["logger"]>;

/** The two model calls, replaceable so tests can drive the composition without a model. */
export interface CandidateAssessors {
  needsYou(candidate: EnrichmentCandidate, state: AssessmentState): Promise<{ needsYou: boolean; awaiting: boolean }>;
  account(candidate: EnrichmentCandidate, state: AssessmentState): Promise<Omit<ThreadEnrichment, "attention" | "awaiting">>;
}

export const productionAssessors: CandidateAssessors = {
  async needsYou(candidate, state) {
    const { classifyStoppedSession, SUMMARY_LIMIT } = await import("../agent/needs-you");
    const statusSummaries = state.recentStatusSummaries(candidate.id, SUMMARY_LIMIT);
    return classifyStoppedSession({ turns: await sampleTurns(candidate.id), statusSummaries });
  },
  async account(candidate, state) {
    const { sample, bookmark } = await sampleEnrichment(candidate, (runId) => state.agentRunById(runId));
    const { enrichThread, STATUS_SUMMARY_HISTORY_LIMIT } = await import("../agent/enrichment");
    const written = await enrichThread(sample, {
      currentTitle: candidate.generatedTopic,
      statusSummaries: state.statusSummaryHistory(candidate.id, STATUS_SUMMARY_HISTORY_LIMIT),
    });
    return { ...written, ...(bookmark ? { bookmark } : {}) };
  },
};

/**
 * Two calls with one job each. Need You decides the row's state and is only asked of a stopped
 * session; the title and status summary may fail without holding it back.
 */
export function createCandidateAssessment(
  state: AssessmentState,
  logger: Logger,
  assessors: CandidateAssessors = productionAssessors,
): (candidate: EnrichmentCandidate) => Promise<ThreadEnrichment> {
  return async (candidate) => {
    const working = candidate.state === "working";
    const [needsYou, account] = await Promise.allSettled([
      working ? undefined : assessors.needsYou(candidate, state),
      assessors.account(candidate, state),
    ]);
    if (needsYou.status === "rejected") throw needsYou.reason;
    if (account.status === "rejected") {
      if (working) throw account.reason;
      logger({
        event: SessionMonitorLogEvent.EnrichmentFailed,
        error: `${candidate.id}: title and status summary: ${account.reason instanceof Error ? account.reason.message : String(account.reason)}`,
      });
    }
    return {
      ...(needsYou.value === undefined ? {} : {
        attention: needsYou.value.needsYou ? "needs-you" as const : "idle" as const,
        awaiting: needsYou.value.awaiting,
      }),
      ...(account.status === "fulfilled" ? account.value : {}),
    };
  };
}
