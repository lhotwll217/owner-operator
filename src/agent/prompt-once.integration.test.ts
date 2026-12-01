// promptOnce against real Pi sessions on the faux provider: what a stop does at each point of a
// turn, as the installed runtime behaves, with no model calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { promptOnce, type OwnerOperatorSession } from "./agent";

const root = mkdtempSync(join(tmpdir(), "oo-prompt-once-"));
const faux = fauxProvider({ api: "prompt-once", provider: "prompt-once", tokensPerSecond: 0 });
const credentials = new InMemoryCredentialStore();
await credentials.modify("prompt-once", async () => ({ type: "api_key", key: "test-only" }));
const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

/** A real session whose input handler waits on `inputGate`, when given one. */
async function realSession(inputGate?: Promise<void>): Promise<OwnerOperatorSession["session"]> {
  const settingsManager = SettingsManager.create(root, root, { projectTrusted: false });
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => "test",
    appendSystemPromptOverride: () => [],
    extensionFactories: [{
      name: "prompt-once-faux",
      factory: (pi) => {
        const model = faux.getModel();
        pi.registerProvider("prompt-once", {
          baseUrl: model.baseUrl,
          apiKey: "test-only",
          api: faux.api as any,
          models: [{
            id: model.id, name: model.name, reasoning: model.reasoning, input: model.input,
            cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
          }],
          streamSimple: faux.provider.streamSimple.bind(faux.provider),
        });
        if (inputGate) pi.on("input", async () => { await inputGate; return { action: "continue" as const }; });
      },
    }],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: root, agentDir: root, modelRuntime, model: faux.getModel(), resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root), settingsManager, tools: [],
  });
  return session;
}

try {
  {
    faux.setResponses([fauxAssistantMessage("two rows need you")]);
    const result = await promptOnce(() => realSession(), "what needs me?", new AbortController().signal);
    assert.deepEqual(result, { text: "two rows need you", error: null }, "a turn answers with its final text");
  }

  {
    const stop = new AbortController();
    stop.abort();
    let opens = 0;
    await assert.rejects(promptOnce(async () => { opens += 1; return realSession(); }, "q", stop.signal));
    assert.equal(opens, 0, "an already-stopped turn never opens a session");
  }

  {
    const stop = new AbortController();
    const opening = gate();
    const before = faux.state.callCount;
    const run = promptOnce(async () => { await opening.opened; return realSession(); }, "q", stop.signal);
    stop.abort();
    opening.open();
    await assert.rejects(run, "a stop while the session opens rejects the turn");
    assert.equal(faux.state.callCount, before, "a stop while the session opens sends no model request");
  }

  {
    const stop = new AbortController();
    const input = gate();
    const before = faux.state.callCount;
    faux.setResponses([fauxAssistantMessage("should never be asked for")]);
    const session = await realSession(input.opened);
    const run = promptOnce(async () => session, "q", stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    stop.abort();
    input.open();
    await assert.rejects(run, "a stop during prompt preflight rejects the turn");
    assert.equal(faux.state.callCount, before, "a stop during prompt preflight sends no model request");
  }

  {
    const stop = new AbortController();
    faux.setResponses([async () => {
      stop.abort();
      return fauxAssistantMessage("partial narration");
    }]);
    await assert.rejects(
      promptOnce(() => realSession(), "q", stop.signal),
      "a stop during the model's reply rejects the turn instead of answering with partial text",
    );
  }

  process.stdout.write("ok — promptOnce on real Pi sessions: answers; a stop before, while opening, in preflight, or mid-reply rejects and sends no further request\n");
} finally {
  rmSync(root, { recursive: true, force: true });
}
