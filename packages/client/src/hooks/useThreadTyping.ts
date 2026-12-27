import { useEffect, useMemo, useState } from "react";
import { wsEvents, type WsEvents } from "../lib/ws-events";

const TYPING_TIMEOUT_MS = 3000;

/**
 * Names of who is typing in one reply thread. The conversation's timeline
 * ignores these events. A name goes 3 s after its last event, or as soon as
 * that person's reply arrives.
 */
export function useThreadTyping(conversationId: string, rootMessageId: string): string[] {
  const [typingUsers, setTypingUsers] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const clear = (userId: string) => {
      clearTimeout(timers.get(userId));
      timers.delete(userId);
      setTypingUsers((prev) => {
        if (!prev.has(userId)) return prev;
        const next = new Map(prev);
        next.delete(userId);
        return next;
      });
    };
    const onTyping = (event: WsEvents["ws:typing"]) => {
      if (event.conversationId !== conversationId || event.parentMessageId !== rootMessageId) return;
      const { userId, userName } = event;
      setTypingUsers((prev) => new Map(prev).set(userId, userName));
      clearTimeout(timers.get(userId));
      timers.set(userId, setTimeout(() => clear(userId), TYPING_TIMEOUT_MS));
    };
    const onMessage = ({ message }: WsEvents["ws:new_message"]) => {
      if (message.parentMessageId === rootMessageId) clear(message.senderId);
    };
    wsEvents.on("ws:typing", onTyping);
    wsEvents.on("ws:new_message", onMessage);
    return () => {
      wsEvents.off("ws:typing", onTyping);
      wsEvents.off("ws:new_message", onMessage);
      timers.forEach((timer) => clearTimeout(timer));
      setTypingUsers(new Map());
    };
  }, [conversationId, rootMessageId]);

  return useMemo(() => [...typingUsers.values()].filter(Boolean), [typingUsers]);
}
