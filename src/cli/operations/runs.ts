import { isAbsolute, resolve } from "node:path";
import {
  AGENT_RUN_EFFORTS,
  AGENT_RUN_MAX_CONCURRENT,
  AGENT_RUN_MAX_DEPTH,
  AgentRunHarness,
  AgentRunMissingBaseline,
  AgentRunStatus,
  DEFAULT_AGENT_RUN_TIMEOUT_SECONDS,
  DEFAULT_ALLOWED_RUN_ORIGINS,
  isAgentRunEffort,
  isAgentRunResultRecord,
  MAX_AGENT_RUN_TIMEOUT_SECONDS,
  type AgentRun,
  type AgentRunLogRecord,
} from "@owner-operator/core";
import { parentSessionId } from "../../shared/caller-session";
import { agentCaller } from "../../shared/agent-caller";
import { configuredRoles } from "../../agent-runs/roles";
import { AgentConnectError, emit, gateway, UsageError, writeOut, type Noun, type Verb } from "./operation";

const HARNESSES = Object.values(AgentRunHarness) as string[];

/** `delegate`'s role surface, read from the workspace on each help render and parse: with no role
 * configured there is no --role flag at all. */
function delegateRoles(): { names: string[]; guide: string; option: NonNullable<Verb["options"]>; examples: string[] } {
  const names = configuredRoles();
  const plain = "Without --role the child receives the task alone.";
  if (!names.length) {
    return {
      names,
      guide: `${plain} No role is configured: a role is $OO_HOME/workspace/roles/<name>/prompt.md.`,
      option: {},
      examples: [],
    };
  }
  return {
    names,
    guide: `${plain} --role <name> adds that role's prompt from $OO_HOME/workspace/roles/<name>/prompt.md.`,
    option: { role: { type: "string", help: `${names.join(", ")}; omitted: a plain run whose prompt is the task alone` } },
    examples: [`oo runs delegate --harness claude-code --role ${names[0]} "Add a test for the parser edge case and report the diff"`],
  };
}
const RECONNECT_MS = 1_000; // the Gateway client's own SSE reconnect delay (src/gateway/client.ts)

/** A whole number of seconds in 1..max, or undefined when the flag is absent. */
function secondsFlag(name: string, value: unknown, max: number): number | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (typeof value !== "string" || !/^\d+$/.test(value) || seconds < 1 || seconds > max) {
    throw new UsageError(`--${name} must be a whole number of seconds in 1..${max}`);
  }
  return seconds;
}

const runLine = (run: AgentRun): string => {
  const identity = run.harnessIdentity.observed
    ? `${run.harnessIdentity.model ?? "?"}${run.harnessIdentity.effort ? `/${run.harnessIdentity.effort}` : ""}`
    : `${run.model ?? "harness default"}${run.effort ? `/${run.effort}` : ""}`;
  return `${run.id}  ${run.status.padEnd(11)} ${run.harness} ${identity}  ${run.task.split("\n", 1)[0]!.slice(0, 80)}`;
};

/** Text rendering: the child's non-thought text as it streams, and one line per tool call. */
function textRenderer(): (record: AgentRunLogRecord) => Promise<void> {
  const seenToolCalls = new Set<string>();
  let atLineStart = true;
  const write = async (text: string): Promise<void> => {
    if (!text) return;
    atLineStart = text.endsWith("\n");
    await writeOut(text);
  };
  return async (record) => {
    if (isAgentRunResultRecord(record)) {
      if (!atLineStart) await write("\n");
      process.stderr.write(`[run ${record.runId} ${record.status}${record.error ? `: ${record.error.message}` : ""}]\n`);
      return;
    }
    if (record.type === "text_delta" && record.stream !== "thought" && typeof record.text === "string") {
      await write(record.text);
    } else if (record.type === "tool_call") {
      const id = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
      if (id && seenToolCalls.has(id)) return;
      if (id) seenToolCalls.add(id);
      const title = typeof record.title === "string" && record.title ? record.title : record.text;
      if (typeof title === "string" && title) await write(`${atLineStart ? "" : "\n"}→ ${title}\n`);
    }
  };
}

/** Stream a run's log to stdout until its terminal record, as `docker logs -f` does. The daemon
 * owns the child, so a dropped connection (or a killed CLI) never stops the run; reconnecting
 * resumes after the last sequence number seen. Returns the terminal status, or null when not
 * following and the run is still live. */
async function streamRunLog(id: string, json: boolean, follow: boolean): Promise<AgentRunStatus | null> {
  const render = json
    ? (record: AgentRunLogRecord) => writeOut(`${JSON.stringify(record)}\n`)
    : textRenderer();
  let after = 0;
  for (;;) {
    try {
      await gateway();
      const { connectGateway } = await import("../../gateway/client");
      const connection = await connectGateway();
      if (!connection) {
        const message = "Owner Operator daemon is not ready";
        throw process.env.OO_AGENT === "1" ? new AgentConnectError(message) : new Error(message);
      }
      try {
        for await (const { seq, record } of connection.agentRunLog(id, { after, follow })) {
          await render(record);
          if (seq !== null) after = seq;
          if (isAgentRunResultRecord(record)) return record.status;
        }
      } finally {
        connection.close();
      }
      if (!follow) return null;
    } catch (error) {
      if ((error as { status?: number }).status !== undefined || error instanceof AgentConnectError) throw error;
      if (!follow) throw error;
    }
    await new Promise((done) => setTimeout(done, RECONNECT_MS));
  }
}

const exitFor = (status: AgentRunStatus | null): number => status === AgentRunStatus.Completed ? 0 : 1;

const rowVerb = (summary: string, examples: string[], act: (id: string) => Promise<AgentRun>) => ({
  args: "<id>",
  summary,
  minPositionals: 1,
  examples,
  async run({ positionals: [id], json }: { positionals: string[]; json: boolean }) {
    const run = await act(id!);
    await emit(json, run, () => runLine(run));
    return 0;
  },
});

export const runs: Noun = {
  summary: "delegated runs: daemon-owned child agents (/agent-runs)",
  useWhen: "handing a task to a child coding agent, or checking, following, cancelling, retrying, or continuing a delegated run",
  guide: "The daemon owns every child, so interrupting `delegate` or `logs --follow` detaches without\n"
    + "stopping the run, and `logs --follow` replays from the start when you reattach. Runtime contract:\n"
    + "https://github.com/lhotwll217/owner-operator/blob/main/docs/delegated-runs.md\n"
    + "From the Operator, `delegate` returns the pending row and completion arrives automatically;\n"
    + "an ACP parent continues automatically in its saved conversation after nested children finish.\n"
    + "Any other session learns a run's end by waiting on `delegate`, or on `logs --follow <id>` after\n"
    + "`--no-wait`. See `oo runs delegate --help` to request a run-finished schedule wake.",
  verbs: {
    delegate: {
      args: "<task>",
      summary: "launch a child agent; it exits when the run finishes, except for the Operator and ACP children",
      get guide() {
        return "Write <task> with the lotwell:agent-handoff skill (lotwell-agent-handoff in the Operator's workspace)\n"
        + "and lint that exact text first. Run the lint by its path, without cd, so `delegate` keeps this cwd:\n"
        + "`python3 <skill-folder>/scripts/handoff-lint.py <handoff.md> --request <requester-words.md> --json`.\n"
        + "Outside the Operator and ACP children, the command streams the child's output and exits 0 only\n"
        + "when the run completed. A coding session the owner drives is not told when a run ends, so it runs\n"
        + "`delegate` as a background shell command and reads the result when that command exits.\n"
        + `At most ${AGENT_RUN_MAX_CONCURRENT} runs execute daemon-wide; later runs remain queued. `
        + `Delegation can nest to depth ${AGENT_RUN_MAX_DEPTH}. Children should pass their own saved\n`
        + "session id with --from-session so depth and parent lineage are recorded. An ACP child\n"
        + "can report a pending run id; its conversation continues automatically after the children finish.\n"
        + "A caller outside this Mac (such as grok-bot) always passes --origin <name>; the run then shows\n"
        + "as its own row with that caller's mark. Without --origin, a parent session that matches no\n"
        + "session on this Mac is rejected.\n"
        + `--origin accepts only the owner's allowed origins, by default ${DEFAULT_ALLOWED_RUN_ORIGINS.join(" and ")}.\n`
        + "The owner replaces that list with an allowedRunOrigins array in $OO_HOME/settings.json\n"
        + "(default ~/.owner-operator/settings.json); a refused origin's error names the allowed ones.\n"
        + "\nIf you need a schedule to notify you when this run ends, pass --wake-schedule <id> on launch.\n"
        + "Run `oo schedules list --json` and find your enabled schedule by its name and payload.\n"
        + "Check that `trigger.kind` is `run-finished` and copy its `id`.\n"
        + "If you need a schedule, save this example as wake.json and set the name, cwd, and command.\n"
        + "The command receives the run result context as JSON on stdin.\n"
        + '  {"name":"My wake","enabled":true,"trigger":{"kind":"run-finished"},\n'
        + '   "payload":{"kind":"command","argv":["/absolute/path/to/notify"]},\n'
        + '   "cwd":"/absolute/path/to/work","timeoutSeconds":60}\n'
        + "Run `oo schedules create --from wake.json --json` and copy the returned `id`.\n"
        + "Use --no-wait to return the run ID immediately and let the schedule notify you.\n"
        + "Omit --wake-schedule to send no schedule wake. --origin identifies an outside caller.\n"
        + "The schedule ID alone controls wake delivery.\n\n"
        + delegateRoles().guide;
      },
      minPositionals: 1,
      get options(): NonNullable<Verb["options"]> {
        return {
        harness: { type: "string", help: `child harness (required): ${HARNESSES.join(", ")}` },
        model: { type: "string", help: "exact model id; omitted: the approved delegated baseline, else the harness's own choice (the Operator's bash refuses instead, so the owner is asked). Cursor runs only Grok: an advertised id or its name, such as grok-4.7" },
        effort: { type: "string", help: `reasoning effort (${AGENT_RUN_EFFORTS.join(", ")}), or none to override the approved one; omitted: resolved like --model` },
        cwd: { type: "string", help: "child working directory (default: the parent session's selected worktree, else the current directory)" },
        timeout: { type: "string", help: `seconds before the run is stopped (1..${MAX_AGENT_RUN_TIMEOUT_SECONDS}; default ${DEFAULT_AGENT_RUN_TIMEOUT_SECONDS})` },
        "from-session": { type: "string", help: "the run's parent session (default: the Operator session running this bash, else the calling session)" },
        origin: { type: "string", help: `required for a caller outside this Mac: its name, one of the owner's allowedRunOrigins (default: ${DEFAULT_ALLOWED_RUN_ORIGINS.join(", ")}); the run shows as its own row with that caller's mark` },
        "wake-schedule": { type: "string", help: "ID of the enabled run-finished schedule to wake. Find it with oo schedules list --json" },
        ...delegateRoles().option,
        "no-wait": { type: "boolean", help: "print the pending row and return; `logs --follow <id>` waits for the end (default for the Operator and ACP children, which the daemon wakes)" },
        };
      },
      get examples() {
        return [
          'oo runs delegate --harness codex "Fix the failing lint in src/cli and report what changed"',
          'oo runs delegate --harness claude-code --effort high --cwd ../other-repo --json "Review the open diff against the repo standards"',
          ...delegateRoles().examples,
          'oo runs delegate --harness codex --origin grok-bot --wake-schedule <id> --no-wait "Triage the new issue and report back"',
        ];
      },
      async run({ values, positionals: [task], json }) {
        const harness = values.harness;
        if (typeof harness !== "string" || !HARNESSES.includes(harness)) {
          throw new UsageError(`--harness is required: ${HARNESSES.join(", ")}`);
        }
        const effort = values.effort === "none" ? null : values.effort;
        if (effort !== undefined && effort !== null && !isAgentRunEffort(effort)) {
          throw new UsageError(`--effort must be one of ${AGENT_RUN_EFFORTS.join(", ")}, or none`);
        }
        if (values.role !== undefined && !delegateRoles().names.includes(values.role as string)) {
          throw new UsageError(`--role must be a configured role: ${delegateRoles().names.join(", ")}`);
        }
        const timeoutSeconds = secondsFlag("timeout", values.timeout, MAX_AGENT_RUN_TIMEOUT_SECONDS);
        const parentThreadId = parentSessionId(typeof values["from-session"] === "string" ? values["from-session"] : undefined) ?? null;
        const api = await gateway();
        const cwd = typeof values.cwd === "string"
          ? (isAbsolute(values.cwd) ? values.cwd : resolve(values.cwd))
          : parentThreadId
            ? (await api.resolveWorktreeCwd({ threadId: parentThreadId, fallbackCwd: process.cwd() })).cwd
            : process.cwd();
        const run = await api.delegateAgent({
          harness: harness as AgentRunHarness,
          task: task!,
          cwd,
          parentThreadId,
          ...(typeof values.model === "string" ? { model: values.model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          ...(typeof values.origin === "string" ? { origin: values.origin } : {}),
          ...(typeof values["wake-schedule"] === "string" ? { wakeScheduleId: values["wake-schedule"] } : {}),
          ...(typeof values.role === "string" ? { role: values.role } : {}),
          onMissingBaseline: agentCaller() ? AgentRunMissingBaseline.Ask : AgentRunMissingBaseline.HarnessChoice,
        });
        if (values["no-wait"] || agentCaller()) {
          await emit(json, run, () => runLine(run));
          return 0;
        }
        process.stderr.write(`[run ${run.id} ${run.status}; the daemon owns it — Ctrl-C detaches, \`oo runs logs --follow ${run.id}\` reattaches]\n`);
        return exitFor(await streamRunLog(run.id, json, true));
      },
    },
    logs: {
      args: "<id>",
      summary: "print a run's event log; --follow streams it until the run finishes",
      minPositionals: 1,
      options: {
        follow: { type: "boolean", short: "f", help: "stay attached until the terminal record" },
      },
      examples: ["oo runs logs <id>", "oo runs logs --follow <id> --json"],
      async run({ values, positionals: [id], json }) {
        const status = await streamRunLog(id!, json, values.follow === true);
        return status === null ? 0 : exitFor(status);
      },
    },
    list: {
      summary: "every run, newest first",
      options: {
        parent: { type: "string", help: "only runs launched by this parent session" },
      },
      examples: ["oo runs list", "oo runs list --parent <session-id> --json"],
      async run({ values, json }) {
        const all = await (await gateway()).listAgentRuns(typeof values.parent === "string" ? values.parent : undefined);
        await emit(json, all, () => all.length ? all.map(runLine).join("\n") : "no runs");
        return 0;
      },
    },
    get: rowVerb("the durable run row", ["oo runs get <id>", "oo runs get <id> --json"], async (id) => (await gateway()).agentRun(id)),
    cancel: rowVerb("cancel a pending or running run", ["oo runs cancel <id>"], async (id) => (await gateway()).cancelAgentRun(id)),
    retry: {
      ...rowVerb("rerun the same task after failed, interrupted, or lost", ["oo runs retry <id>"],
        async (id) => (await gateway()).retryAgentRun(id)),
      guide: "Retry repeats the original task in a linked run. It reloads a saved child conversation\n"
        + "when one exists. If startup saved no child session or ACP record, this explicit retry\n"
        + "starts a fresh conversation. A present but invalid record fails instead of starting fresh.",
    },
    resume: {
      args: "<id> <task>",
      summary: "continue any terminal run's saved child conversation with new instructions in a linked run",
      guide: "Use the latest run id in the conversation. Failed, cancelled, interrupted, and lost\n"
        + "runs can continue when their saved child conversation can reload, even if prompt\n"
        + "submission was not acknowledged. A startup failure with no saved conversation cannot resume.\n"
        + "If reload fails, report that error. Starting fresh requires an explicit delegate or retry.",
      minPositionals: 2,
      examples: ['oo runs resume <id> "Continue where you stopped and finish the remaining tests"'],
      async run({ positionals: [id, task], json }) {
        const run = await (await gateway()).resumeAgentRun(id!, task!);
        await emit(json, run, () => runLine(run));
        return 0;
      },
    },
  },
};
