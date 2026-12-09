import { channelDisplayName, type MessageForward } from "@thechat/shared";
import { and, eq } from "drizzle-orm";
import type { Transaction } from "../async/queue";
import { conversationParticipants, conversations, messages, users } from "../db/schema";
import { ServiceError } from "./errors";

export type ForwardSource = { conversationId: string; messageId: string };

// A plain-text projection for bot delivery or forwarding a forward. Never
// expand a live quote or reinterpret a mention in the copied text.
export function forwardSuffix(forwarded: MessageForward | null, comment: string) {
  if (!forwarded) return "";
  const heading = `Forwarded from ${forwarded.senderName}:`;
  const block = forwarded.text ? `${heading}\n${forwarded.text}` : heading;
  return comment ? `\n\n${block}` : block;
}

// The destination write check holds the workspace lock and requires current
// membership. Match the source in that workspace and require participation,
// including for DMs. A readable archived channel may still be a source.
export async function captureForward(tx: Transaction, userId: string, workspaceId: string | null,
  source: ForwardSource): Promise<MessageForward> {
  if (!workspaceId) throw new ServiceError("Choose a destination in the same workspace", 400);
  const [row] = await tx.select({
    senderId: messages.senderId, senderName: users.name, text: messages.content, forwarded: messages.forwarded,
    createdAt: messages.createdAt, type: conversations.type, isPrivate: conversations.isPrivate,
    name: conversations.name, title: conversations.title,
  }).from(messages)
    .innerJoin(users, eq(users.id, messages.senderId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(conversationParticipants, and(eq(conversationParticipants.conversationId, conversations.id),
      eq(conversationParticipants.userId, userId)))
    .where(and(eq(messages.id, source.messageId), eq(messages.conversationId, source.conversationId),
      eq(conversations.workspaceId, workspaceId)))
    .for("share", { of: messages });
  if (!row) throw new ServiceError("Forward source unavailable in this workspace", 404);
  const sourceKind = row.type === "direct" ? "dm" : row.isPrivate ? "private_channel" : "public_channel";
  return { ...source, sourceKind, conversationName: sourceKind === "public_channel" ? channelDisplayName(row) : null,
    senderId: row.senderId, senderName: row.senderName, createdAt: row.createdAt.toISOString(), text: row.text + forwardSuffix(row.forwarded, row.text) };
}
