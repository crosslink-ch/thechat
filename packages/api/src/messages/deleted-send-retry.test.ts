import { expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { queueJobs } from "../async/job-schema";
import { db } from "../db";
import { conversationParticipants, conversations, messages, users } from "../db/schema";
import { deleteMessage } from "../services/message-deletion";
import { sendMessage } from "../services/messages";

test("a late retry cannot recreate a deleted send, but another sender can use the key", async () => {
  const conversationId = crypto.randomUUID();
  const author = crypto.randomUUID();
  const peer = crypto.randomUUID();
  const key = crypto.randomUUID();
  const send = (senderId = author, clientMessageId: string = key, content = "hello") =>
    sendMessage(conversationId, senderId, "Sender", content, { clientMessageId });
  const events = () => db.select({ id: queueJobs.id }).from(queueJobs)
    .where(eq(queueJobs.partitionKey, conversationId));

  try {
    await db.transaction(async (tx) => {
      await tx.insert(users).values([{ id: author, name: "Author" }, { id: peer, name: "Peer" }]);
      await tx.insert(conversations).values({ id: conversationId, type: "direct" });
      await tx.insert(conversationParticipants).values([author, peer].map((userId) => ({ conversationId, userId })));
    });
    const sent = await send(author, ` ${key} `);
    expect((await send()).id).toBe(sent.id); // same normalized key, still live
    const originalEvents = await events();
    expect(originalEvents).toHaveLength(1);

    await deleteMessage(conversationId, sent.id, author);
    await expect(send()).rejects.toMatchObject({ status: 409 });
    await expect(send(author, key, "different content")).rejects.toMatchObject({ status: 409 });
    expect(await db.select({ id: messages.id }).from(messages).where(eq(messages.conversationId, conversationId))).toEqual([]);
    expect(await events()).toEqual(originalEvents);

    expect((await send(peer)).senderId).toBe(peer);
    expect((await send(author, crypto.randomUUID())).senderId).toBe(author);
  } finally {
    await db.delete(queueJobs).where(eq(queueJobs.partitionKey, conversationId));
    await db.delete(conversations).where(eq(conversations.id, conversationId));
    await db.delete(users).where(inArray(users.id, [author, peer]));
  }
});
