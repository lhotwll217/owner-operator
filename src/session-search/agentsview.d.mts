// Hand-written declarations for the agentsview.mjs exports TypeScript callers use. Keep in
// lockstep with agentsview.mjs.

export declare function agentsviewBinary(env?: NodeJS.ProcessEnv, home?: string): string | null;
export declare function detectAgentsview(): { url: string } | { unavailable: string };
export declare function transcriptMessages(
  file: string,
  type: "claude" | "codex" | "pi",
  options: { includeTools: boolean },
): Array<{
  index: number;
  role: string;
  timestamp: string | undefined;
  text: string | null;
  fullText: string;
  toolEntry: boolean;
  skillBody?: true;
  time: number;
}>;
