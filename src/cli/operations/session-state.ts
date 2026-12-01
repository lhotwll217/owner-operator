import {
  SESSION_SECTIONS,
  THREAD_SURFACES,
  type MarkThreadsDoneResult,
  type SessionSection,
  type SessionStateRow,
  type ThreadSurface,
} from "@owner-operator/core";
import { emit, gateway, UsageError, type Noun } from "./operation";

// Row numbers are widget positions, so a filtered list keeps the numbers the owner sees.
const rowLine = (row: SessionStateRow, position: string): string =>
  `${position.padStart(3)}. ${row.section.padEnd(9)} ${row.app} · ${row.repo} · ${row.topic}  ${row.id}`;

/** Each listed row with its main-widget position; a row the main widget leaves out, such as a
 * widget chat, is numbered `w1`, `w2`, … in list order instead. */
export function numberRows(
  listed: readonly SessionStateRow[],
  main: readonly SessionStateRow[],
): Array<{ row: SessionStateRow; position: string }> {
  const positions = new Map(main.map((row, index) => [row.id, String(index + 1)]));
  let outside = 0;
  return listed.map((row) => ({ row, position: positions.get(row.id) ?? `w${++outside}` }));
}

export const sessionState: Noun = {
  summary: "the owner's current session rows, as the widget shows them",
  useWhen: "what is active right now, what needs the owner, or marking finished sessions done",
  guide: "Rows are an index over sessions, not the sessions themselves. The monitor appends a new\n"
    + "version on every semantic change, so a row can lag its transcript by one poll.\n"
    + "For \"what needs me / is waiting on me?\", run `oo session-state list --state needs-you` and\n"
    + "treat the result, including an empty one, as authoritative for current widget rows. Priority\n"
    + "ranks rows; approval or review wording does not promote an idle row; optional idle follow-ups\n"
    + "remain a separate category. An obligation that names an artifact (a pull request, issue,\n"
    + "file, or command) is current only if nothing since settled it: search that artifact across\n"
    + "sessions before reporting it (`oo db query` on `status_summary`, then transcripts), because the\n"
    + "session that settled it is usually a different one.",
  verbs: {
    list: {
      summary: "current rows (GET /session-state); state is authoritative, even when empty. Rows "
        + "index sessions: take an id to `oo search` for what changed, why, or proof",
      options: {
        state: { type: "string", help: `only rows in this widget section: ${SESSION_SECTIONS.join(", ")}` },
        surface: {
          type: "string",
          help: `only rows that began on this surface: ${THREAD_SURFACES.join(", ")}. Without it, widget chats are left out. `
            + "Rows keep their widget numbers; rows outside the main widget are numbered w1, w2, …",
        },
      },
      examples: [
        "oo session-state list",
        "oo session-state list --state needs-you",
        "oo session-state list --surface widget",
        "oo session-state list --json",
      ],
      async run({ values, json }) {
        const state = values.state as string | undefined;
        if (state !== undefined && !SESSION_SECTIONS.includes(state as SessionSection)) {
          throw new UsageError(`--state must be one of ${SESSION_SECTIONS.join(", ")}`);
        }
        const surface = values.surface as string | undefined;
        if (surface !== undefined && !THREAD_SURFACES.includes(surface as ThreadSurface)) {
          throw new UsageError(`--surface must be one of ${THREAD_SURFACES.join(", ")}`);
        }
        const client = await gateway();
        const main = await client.sessionState();
        const listed = surface ? await client.sessionState(surface as ThreadSurface) : main;
        const rows = numberRows(listed, main)
          // Attention is the widget section: a snoozed row keeps its state but needs nobody yet.
          .filter(({ row }) => !state || row.section === state);
        await emit(json, rows.map(({ row }) => row), () => rows.length
          ? rows.map(({ row, position }) => rowLine(row, position)).join("\n")
          : state ? `no sessions in state ${state}` : "no sessions");
        return 0;
      },
    },
    done: {
      args: "<id...>",
      summary: "mark sessions done by exact id (POST /done); ids come from `list`",
      guide: "Reconcile terminal work before reporting it. When bounded evidence establishes no remaining\n"
        + "independent work or owner action, MUST run `oo session-state done <id>`. Example: a child\n"
        + "reports the requested deliverable complete, validation passed, and no blockers, questions,\n"
        + "remaining child work, or owner action: mark that child done, then report the outcome. Keep a\n"
        + "session visible when evidence is ambiguous, blocked, incomplete, or awaiting a decision; age\n"
        + "or a completed agent turn alone is not proof that the work is done.",
      minPositionals: 1,
      variadic: true,
      examples: ["oo session-state done <id>", "oo session-state done <id> <id> --json"],
      async run({ positionals, json }) {
        const result: MarkThreadsDoneResult = await (await gateway()).markDone(positionals);
        await emit(json, result, () => [
          ...result.marked.map((row) => `done     ${row.id}`),
          ...result.alreadyDoneIds.map((id) => `already  ${id}`),
          ...result.missingIds.map((id) => `missing  ${id}`),
        ].join("\n"));
        return result.missingIds.length ? 1 : 0;
      },
    },
  },
};
