import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { botInvocations, bots, conversationParticipants, conversations, messages, users } from "../db/schema";
import { queueJobs } from "../async/job-schema";
import { queueJobId } from "../async/pg-boss";
import { setWebPushConfigForTests } from "../push/config";
import {
  createChatMessageSentV1,
  MAX_BOT_AUTOMATION_DEPTH,
} from "./envelope";
import { createChatMessageSentHandler } from "./message-handler";
import { PermanentDomainEventError } from "./registry";

const ids = {
  message: crypto.randomUUID(),
  conversation: crypto.randomUUID(),
  sender: crypto.randomUUID(),
  bot: crypto.randomUUID(),
  botUser: crypto.randomUUID(),
};

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(users).values([
      { id: ids.sender, name: "Sender", type: "bot" },
      { id: ids.botUser, name: "Target", type: "bot" },
    ]);
    await tx.insert(bots).values({
      id: ids.bot, userId: ids.botUser, ownerId: ids.sender, webhookSecret: "unused", kind: "hermes",
    });
    await tx.insert(conversations).values({ id: ids.conversation, type: "direct" });
    await tx.insert(conversationParticipants).values({ conversationId: ids.conversation, userId: ids.botUser });
    await tx.insert(messages).values({ id: ids.message, conversationId: ids.conversation, senderId: ids.sender, content: "live" });
  });
  setWebPushConfigForTests(null);
});

afterAll(async () => {
  setWebPushConfigForTests(undefined);
  await db.delete(conversations).where(eq(conversations.id, ids.conversation));
  await db.delete(users).where(inArray(users.id, [ids.sender, ids.botUser]));
});

describe("chat.message.sent automation guards", () => {
  test("suppresses bot-authored events at the configured causal-depth limit", async () => {
    const event = createChatMessageSentV1({
      messageId: ids.message,
      conversationId: ids.conversation,
      targetBotIds: [ids.bot],
      messageKind: "bot_response",
      automationDepth: MAX_BOT_AUTOMATION_DEPTH,
      senderId: ids.sender,
      senderType: "bot",
    });

    await expect(createChatMessageSentHandler().handle(event)).resolves.toBeUndefined();
    expect(await db.select({ id: botInvocations.id }).from(botInvocations)
      .where(eq(botInvocations.triggerMessageId, ids.message))).toEqual([]);
  });

  test("redelivery after hard deletion completes without scheduling another push", async () => {
    const [row] = await db.insert(messages).values({
      conversationId: ids.conversation, senderId: ids.sender, content: "delete me",
    }).returning({ id: messages.id });
    const event = createChatMessageSentV1({
      messageId: row.id,
      conversationId: ids.conversation,
      targetBotIds: [],
      messageKind: "bot_response",
      automationDepth: 1,
      senderId: ids.sender,
      senderType: "bot",
    });
    const job = eq(queueJobs.id, queueJobId(`push-fanout:message:${row.id}`));
    const handler = createChatMessageSentHandler();
    // Enable real pg-boss scheduling; no subscriptions or push transport.
    setWebPushConfigForTests({ publicKey: "test", privateKey: "test", subject: "mailto:test@example.org", delayMs: 0, ttlSeconds: 60 });
    try {
      await handler.handle(event);
      expect(await db.delete(queueJobs).where(job).returning({ id: queueJobs.id })).toHaveLength(1);
      await db.delete(messages).where(eq(messages.id, row.id));
      await expect(handler.handle(event)).resolves.toBeUndefined();
      expect(await db.select({ id: queueJobs.id }).from(queueJobs).where(job)).toEqual([]);
    } finally {
      setWebPushConfigForTests(null);
      await db.delete(queueJobs).where(job);
    }
  });

  test("a live message in a different conversation is still a permanent error", async () => {
    const event = createChatMessageSentV1({
      messageId: ids.message,
      conversationId: crypto.randomUUID(),
      targetBotIds: [],
      messageKind: "bot_response",
      automationDepth: 1,
      senderId: ids.sender,
      senderType: "bot",
    });
    await expect(createChatMessageSentHandler().handle(event)).rejects.toBeInstanceOf(PermanentDomainEventError);
  });

  test("never turns a system failure message into another bot invocation", async () => {
    const event = createChatMessageSentV1({
      messageId: ids.message,
      conversationId: ids.conversation,
      targetBotIds: [],
      messageKind: "system_failure",
      automationDepth: 1,
      senderId: ids.sender,
      senderType: "bot",
    });

    await expect(createChatMessageSentHandler().handle(event)).resolves.toBeUndefined();
  });
});
