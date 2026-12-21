// Hand-written declarations for agentsview.mjs.

/** One transcript record as `transcriptMessages` numbers it. */
export interface TranscriptMessage {
  index: number;
  role: string;
  timestamp: string | undefined;
  text: string | null;
  fullText: string;
  toolEntry: boolean;
  skillBody?: true;
  time: number;
}

/** The fields of an agentsview content-search hit that Owner Operator reads. */
export interface AgentsviewHit {
  session_id: string;
  agent: string;
  ordinal: number;
  timestamp: string;
  location?: string;
  snippet?: string;
  score?: number;
}

/** A message from agentsview's session messages API. */
export interface AgentsviewMessage {
  ordinal: number;
  role: string;
  timestamp: string;
  content: string;
}

export declare function agentsviewBinary(env?: NodeJS.ProcessEnv, home?: string): string | null;
export declare function detectAgentsview(): { url: string } | { unavailable: string };
export declare function searchAgentsview(
  url: string,
  options: {
    query: string;
    mode: string;
    limit: number;
    agent: string;
    includeTools?: boolean;
    activeSince?: string | null;
    activeUntil?: string | null;
    sessionId?: string;
    cursor?: number;
  },
): Promise<{ matches: AgentsviewHit[]; nextCursor: number }>;
export declare function agentsviewMessages(
  url: string,
  sessionId: string,
  options: { around: number; before: number; after: number; revision?: string },
): Promise<AgentsviewMessage[]>;
export declare function stableIdOf(agentsviewSessionId: string): string;
export declare function transcriptMessages(
  file: string,
  type: "claude" | "codex" | "pi",
  options: { includeTools: boolean },
): TranscriptMessage[];
export declare function messageForHit(
  messages: readonly TranscriptMessage[],
  hit: Pick<AgentsviewHit, "timestamp" | "location">,
  contains: (text: string) => boolean,
): { message: TranscriptMessage } | { hidden: true } | null;
export declare function hitMatcher(options: { mode: string; query: string }): (
  hit: Pick<AgentsviewHit, "snippet">,
) => (text: string) => boolean;
