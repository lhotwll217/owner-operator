import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parentSessionId } from "../../shared/caller-session";
import { ownerOperatorHome } from "../../shared/paths";
import { emit, UsageError, type Noun } from "./operation";

const categories = ["bug", "friction", "feature", "docs", "praise", "other"] as const;
const categoryList = categories.join(", ");
const noteLimit = 1000;

export const feedback: Noun = {
  summary: "local feedback from agents",
  useWhen: "recording a failure, friction point, or other useful feedback for maintainers",
  verbs: {
    log: {
      args: "<category> <note>",
      minPositionals: 2,
      summary: "append one record to the shared local feedback log",
      guide: `Categories: ${categoryList}.
Give one short, quoted note (up to ${noteLimit} characters). Describe the experience. Include a proposed fix only if the person giving feedback proposed it. Omit progress updates, secrets, and transcript dumps.
Records go to feedback.jsonl under OO_HOME (default ~/.owner-operator).`,
      examples: ['oo feedback log docs "The setup example omitted the required --cwd flag."'],
      async run({ positionals, json }) {
        const category = categories.find((value) => value === positionals[0]);
        if (!category) throw new UsageError(`category must be one of: ${categoryList}`);
        const note = positionals[1]?.trim();
        if (!note || note.length > noteLimit) {
          throw new UsageError(`note must be 1 to ${noteLimit} characters`);
        }

        const path = join(ownerOperatorHome(), "feedback.jsonl");
        const record = { timestamp: new Date().toISOString(), category, note, sessionId: parentSessionId() };
        const line = Buffer.from(`${JSON.stringify(record)}\n`);
        const fd = openSync(path, "a", 0o600);
        try {
          if (writeSync(fd, line) !== line.length) throw new Error(`Incomplete append to ${path}`);
        } finally {
          closeSync(fd);
        }
        await emit(json, { path }, () => `Feedback logged to ${path}`);
        return 0;
      },
    },
  },
};
