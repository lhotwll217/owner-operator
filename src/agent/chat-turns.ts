// The daemon's widget chat turns: at most one running turn per chat, held in memory so a client
// can disconnect, reattach, and stop it. The transcript keeps each turn after the daemon forgets it.
// Pi loads on the first turn, not when the daemon starts.
import { randomUUID } from "node:crypto";
import type { ChatTurnEvent, ChatTurnFeed, GatewayChats } from "../gateway/server";
import type { WidgetSessionOpener } from "./agent";

interface Turn {
  turnId: string;
  prompt: string;
  sendId?: string;
  events: ChatTurnEvent[];
  listeners: Set<() => void>;
  stop: AbortController;
  settled: Promise<void>;
}

export interface ChatTurns extends GatewayChats {
  /** Interrupts every running turn and waits for each to record how it ended. */
  close(): Promise<void>;
}

const isRunning = (turn: Turn): boolean => turn.events.at(-1)?.type !== "end";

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

export function createChatTurns(options: { openSession?: WidgetSessionOpener } = {}): ChatTurns {
  const latest = new Map<string, Turn>();

  return {
    send(chatId, prompt, sendId) {
      const current = latest.get(chatId);
      if (current && sendId !== undefined && current.sendId === sendId) return { status: "repeated", turnId: current.turnId };
      if (current && isRunning(current)) return { status: "busy", turnId: current.turnId };
      const turn: Turn = {
        turnId: randomUUID(),
        prompt,
        sendId,
        events: [],
        listeners: new Set(),
        stop: new AbortController(),
        settled: Promise.resolve(),
      };
      const emit = (event: ChatTurnEvent): void => {
        turn.events.push(event);
        for (const listener of turn.listeners) listener();
      };
      latest.set(chatId, turn);
      turn.settled = import("./agent")
        .then(({ runWidgetChatTurn }) => runWidgetChatTurn({
          chatId,
          turnId: turn.turnId,
          sendId,
          prompt,
          signal: turn.stop.signal,
          onText: (message, delta) => emit({ type: "text", message, delta }),
        }, options.openSession))
        .catch((error: unknown) => ({
          state: "error" as const,
          text: "",
          error: error instanceof Error ? error.message : String(error),
        }))
        .then((outcome) => emit({ type: "end", ...outcome }));
      return { status: "started", turnId: turn.turnId };
    },

    async chat(chatId) {
      const recorded = (await import("./agent")).recordedWidgetChat(chatId);
      const live = latest.get(chatId);
      const running = live && isRunning(live) ? live : undefined;
      if (!recorded && !running) return undefined;
      const turns: NonNullable<Awaited<ReturnType<GatewayChats["chat"]>>>["turns"] = recorded ?? [];
      if (running) {
        // A new chat's transcript reaches disk only with its first message, so the turn may not be there yet.
        const saved = turns.find((turn) => turn.turnId === running.turnId);
        if (saved) saved.state = "running";
        else turns.push({ turnId: running.turnId, question: running.prompt, answer: "", state: "running" });
      }
      return { chatId, activeTurnId: running?.turnId ?? null, turns };
    },

    async turn(chatId, turnId) {
      const live = latest.get(chatId);
      if (live?.turnId === turnId) return feedOf(live.events, live.listeners);
      const recorded = (await import("./agent")).recordedWidgetChat(chatId)?.find((turn) => turn.turnId === turnId);
      return recorded && feedOf([{
        type: "end",
        state: recorded.state,
        text: recorded.answer,
        ...(recorded.error ? { error: recorded.error } : {}),
      }]);
    },

    stop(chatId, turnId) {
      const live = latest.get(chatId);
      if (live?.turnId !== turnId || !isRunning(live)) return false;
      live.stop.abort("stopped");
      return true;
    },

    async close() {
      const running = [...latest.values()].filter(isRunning);
      for (const turn of running) turn.stop.abort("interrupted");
      await Promise.all(running.map((turn) => turn.settled));
    },
  };
}
