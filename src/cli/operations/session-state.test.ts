// `oo session-state list` row numbers are main-widget positions, whatever the filter.
import assert from "node:assert";
import type { SessionStateRow } from "@owner-operator/core";
import { numberRows } from "./session-state";

const row = (id: string): SessionStateRow => ({ id } as SessionStateRow);
const main = [row("external-pi"), row("terminal-chat")];

assert.deepEqual(
  numberRows([row("terminal-chat")], main).map(({ row: { id }, position }) => [id, position]),
  [["terminal-chat", "2"]],
  "a surface filter keeps the main-widget position",
);
assert.deepEqual(
  numberRows([row("chat-a"), row("chat-b")], main).map(({ position }) => position),
  ["w1", "w2"],
  "rows outside the main widget are numbered in their own w scope",
);
assert.deepEqual(numberRows(main, main).map(({ position }) => position), ["1", "2"], "the main list numbers from 1");

process.stdout.write("ok — session-state list keeps main-widget row numbers\n");
