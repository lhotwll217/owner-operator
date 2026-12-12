import { readFileSync } from "node:fs";
import { AgentRunHarness, isAgentRunEffort } from "@owner-operator/core";
import { observeAcpHarness } from "../src/agent-runs/harness-details-acp-observer";

const selections: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(selections)) throw new Error("Expected an array of Codex selections");

for (const selection of selections) {
  const { model, effort } = selection ?? {};
  if (typeof model !== "string" || !model.trim() || !isAgentRunEffort(effort)) {
    throw new Error("Each required Codex selection needs a model and reasoning effort");
  }
  const { confirmation, error } = await observeAcpHarness({
    harness: AgentRunHarness.Codex,
    inspect: { model, effort },
  });
  if (error || confirmation?.model !== model || confirmation.effort !== effort) {
    throw new Error(`Install stopped before switching runtimes. Codex ${model} ${effort}: ${error ?? "selection mismatch"}`);
  }
  console.log(`Confirmed Codex ${model} ${effort}`);
}
