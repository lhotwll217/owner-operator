// The daemon's widget chat turns: at most one running turn per chat, held in memory so a client
// can disconnect, reattach, and stop it. A finished turn is released; its transcript serves it after.
// Pi loads on the first send, not when the daemon starts.
import { randomUUID } from "node:crypto";
import type { ChatTurnEvent, ChatTurnFeed, GatewayChats } from "../gateway/server";
import type { WidgetCwdResolver, WidgetSessionOpener } from "./agent";

interface Turn {
  turnId: string;
  sendId?: string;
  events: ChatTurnEvent[];
  listeners: Set<() => void>;
  stop: AbortController;
  settled: Promise<void>;
}

export interface ChatTurns extends GatewayChats {
  hasActiveTurn(chatId: string): boolean;
  /** Interrupts every running turn and waits for each to record how it ended. */
  close(): Promise<void>;
}

function feedOf(events: readonly ChatTurnEvent[], listeners?: Set<() => void>): ChatTurnFeed {
  return {
    since(after) {
      const rest = events.slice(after).map((event, index) => ({ seq: after + index + 1, event }));
      const last = events.at(-1);
      return rest.length || last?.type !== "end" ? rest : [{ seq: events.length, event: last }];
    },
    subscribe(listener) {
      listeners?.add(listener);
      return () => { listeners?.delete(listener); };
    },
  };
}

export function createChatTurns(
  options: { openSession?: WidgetSessionOpener; resolveCwd?: WidgetCwdResolver } = {},
): ChatTurns {
  const running = new Map<string, Turn>();

  return {
    hasActiveTurn: (chatId) => running.has(chatId),

    async send(chatId, prompt, sendId) {
      const agent = await import("./agent");
      const saved = agent.readWidgetChat(chatId);
      if (saved === "foreign") return { status: "foreign" };
      const current = running.get(chatId);
      if (current && sendId !== undefined && current.sendId === sendId) return { status: "repeated", turnId: current.turnId };
      const prior = sendId === undefined ? undefined : saved?.turns.find((turn) => turn.sendId === sendId);
      if (prior?.turnId) return { status: "repeated", turnId: prior.turnId };
      if (current) return { status: "busy", turnId: current.turnId };

      const turnId = randomUUID();
      const sessionManager = agent.beginWidgetChatTurn(chatId, saved?.path, { turnId, sendId, question: prompt });
      const turn: Turn = {
        turnId,
        sendId,
        events: [],
        listeners: new Set(),
        stop: new AbortController(),
        settled: Promise.resolve(),
      };
      const emit = (event: ChatTurnEvent): void => {
        turn.events.push(event);
        if (event.type === "end") running.delete(chatId);
        for (const listener of turn.listeners) listener();
      };
      running.set(chatId, turn);
      turn.settled = agent.runWidgetChatTurn(sessionManager, {
        chatId,
        turnId,
        sendId,
        prompt,
        signal: turn.stop.signal,
        onText: (message, delta) => emit({ type: "text", message, delta }),
      }, options)
        .catch((error: unknown) => ({
          state: "error" as const,
          text: "",
          error: error instanceof Error ? error.message : String(error),
        }))
        .then((outcome) => emit({ type: "end", ...outcome }));
      return { status: "started", turnId };
    },

    async chat(chatId) {
      const saved = (await import("./agent")).readWidgetChat(chatId);
      if (!saved || saved === "foreign") return undefined;
      const active = running.get(chatId);
      return {
        chatId,
        activeTurnId: active?.turnId ?? null,
        turns: saved.history.map((turn) => turn.turnId !== null && turn.turnId === active?.turnId
          ? { ...turn, replyAt: undefined, state: "running" as const }
          : turn),
      };
    },

    async turn(chatId, turnId) {
      const live = running.get(chatId);
      if (live?.turnId === turnId) return feedOf(live.events, live.listeners);
      const saved = (await import("./agent")).readWidgetChat(chatId);
      const recorded = saved && saved !== "foreign" ? saved.turns.find((turn) => turn.turnId === turnId) : undefined;
      return recorded && feedOf([{
        type: "end",
        state: recorded.state,
        text: recorded.answer,
        ...(recorded.replyAt ? { replyAt: recorded.replyAt } : {}),
        ...(recorded.error ? { error: recorded.error } : {}),
      }]);
    },

    stop(chatId, turnId) {
      const live = running.get(chatId);
      if (live?.turnId !== turnId) return false;
      live.stop.abort("stopped");
      return true;
    },

    async close() {
      const turns = [...running.values()];
      for (const turn of turns) turn.stop.abort("interrupted");
      await Promise.all(turns.map((turn) => turn.settled));
    },
  };
}
