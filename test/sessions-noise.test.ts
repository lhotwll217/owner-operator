import assert from "node:assert/strict";
import { classifyMessageNoise, stripInlineToolBlocks } from "../src/session-search/noise.mjs";

const { test } = await import(process.env.VITEST ? "vitest" : "node:test");

const skillBodies = [
  ["Base directory for this skill: /tmp/skills/poteto-mode/\nSkill instructions", "poteto-mode"],
  ["<skill>\n<name> poteto-mode </name>\nSkill instructions</skill>", "poteto-mode"],
];

for (const [text, name] of skillBodies) {
  test(`skill body becomes invocation evidence: ${text}`, () => {
    assert.deepEqual(classifyMessageNoise(text), {
      category: "skill_body", replacement: `[skill body omitted: ${name}]`,
    });
    assert.equal(classifyMessageNoise(text, { includeSkillBodies: true }), null);
    assert.equal(classifyMessageNoise(text, { includeTools: true })?.category, "skill_body");
  });
}

const noise = [
  ["claude_hook_log", "Hook name: on-start\n\nHook event: SessionStart\nlog"],
  ["heartbeat", "<heartbeat>\n<automation_id>demo</automation_id>"],
  ["task_notification", "<task-notification>completed</task-notification>"],
  ["antigravity_internal", "agent_misalignment_response internal text"],
  ["antigravity_internal", "agent_misalignment_response_generation internal text"],
  ["compaction_boilerplate", "This session is being continued from a previous conversation that ran out of context."],
  ["eval_grader", '[{"role":"system","content":"You are grading an answer"}]'],
  ["eval_grader", "This is a fresh, private, closed-packet evaluation. Follow instructions."],
  ["interrupted_stub", "[Request interrupted by user]"],
  ["interrupted_stub", "[Request interrupted by user for tool use]"],
];

for (const [category, text] of noise) {
  test(`classifies ${category}: ${text}`, () => {
    assert.deepEqual(classifyMessageNoise(` \n${text}\n `), { category });
    assert.deepEqual(classifyMessageNoise(text, { includeTools: true, includeSkillBodies: true }), { category });
  });
}

const tools = [
  ...["Path", "CommandLine", "Query", "SearchPath", "Target", "DirectoryPath", "Url"].map(key => `{"${key}":"value"}`),
  ...["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Tool", "WebFetch", "Agent", "Skill", "Exec", "Shell", "TodoWrite", "Task"].flatMap(name => [`[${name}: arguments]`, `[${name}]\n$ echo evidence`]),
];
for (const text of tools) {
  test(`tool calls respect includeTools: ${text}`, () => {
    assert.deepEqual(classifyMessageNoise(` \n${text}`), { category: "tool_call" });
    assert.equal(classifyMessageNoise(text, { includeTools: true }), null);
    assert.equal(classifyMessageNoise(text, { includeSkillBodies: true })?.category, "tool_call");
  });
}

for (const text of [
  "Use the poteto-mode skill",
  "I used the poteto-mode skill to implement the change.",
  "poteto-mode",
  "Please explain Base directory for this skill: /tmp/skills/demo",
  "The log says Hook name: on-start\nHook event: SessionStart",
  "Explain <skill><name>poteto-mode</name></skill>",
  "[Request interrupted by user] followed by a real message",
  "agent_misalignment_response_extra",
  "Hook name: on-start without an event",
  '{"ordinary":"data"}',
  "",
]) {
  test(`normal text survives: ${text}`, () => {
    assert.equal(classifyMessageNoise(text), null);
  });
}

for (const name of ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "Tool", "WebFetch", "Agent", "Skill", "Exec", "Shell", "TodoWrite", "Task"]) {
  test(`strips trailing ${name} blocks while preserving readable text`, () => {
    for (const prefix of ["Useful prose", "[Thinking]\nuseful note\n[/Thinking]"]) {
      for (const header of [`[${name}]`, `[${name}: arguments]`]) {
        assert.equal(stripInlineToolBlocks(`  ${prefix}\n${header}\n$ echo evidence`), prefix);
      }
    }
  });
}

for (const text of [
  "  Useful prose\nwith whitespace  ",
  "[Thinking]\nuseful note\n[/Thinking]\n",
  "Prose mentions [Bash] inline",
  "Prose\n[Bashful]\nreadable text",
  "Prose\n[Unknown: arguments]\nreadable text",
  "[Bash]\n$ echo evidence",
  "",
]) {
  test(`text without an inline tool block is unchanged: ${text}`, () => {
    assert.equal(stripInlineToolBlocks(text), text);
  });
}

test("preserves prose after inline tool blocks", () => {
  assert.equal(
    stripInlineToolBlocks("Let me check.\n[Bash: ls]\n[Read: a.md]\nThe answer is 42.", { role: "assistant" }),
    "Let me check.\nThe answer is 42.",
  );
  assert.equal(
    stripInlineToolBlocks("[Thinking]\nPlan\n[/Thinking]\n[Bash]\n$ echo hi\nDone.", { role: "assistant" }),
    "[Thinking]\nPlan\n[/Thinking]\nDone.",
  );
});

test("user messages starting with tool brackets are never dropped", () => {
  assert.equal(classifyMessageNoise("[Task] finish the report", { role: "user" }), null);
  assert.equal(classifyMessageNoise("[Read] docs/sessions.md", { role: "user" }), null);
  assert.equal(stripInlineToolBlocks("Please run\n[Bash: ls]\nnow", { role: "user" }), "Please run\n[Bash: ls]\nnow");
});

test("Antigravity tool output requires both the provider and the matching role", () => {
  const output = "Created At: 2026-12-19T13:00:00Z\nCompleted At: 2026-12-19T13:00:01Z\nShowing lines 1-3 of 3";
  const options = { harness: "antigravity", role: "assistant" };
  assert.deepEqual(classifyMessageNoise(output, options), { category: "tool_call" });
  assert.equal(classifyMessageNoise(output, { ...options, role: "user" }), null);
  assert.equal(classifyMessageNoise(output, { ...options, harness: "codex" }), null);
  assert.equal(classifyMessageNoise(output, { ...options, includeTools: true }), null);
  assert.equal(classifyMessageNoise("Created At: 2026-12-19T13:00:00Z\nMy decision", options), null);
});
